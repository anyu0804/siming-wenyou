import type { AgentSession, ExtensionError } from "@earendil-works/pi-coding-agent";
import type { SessionCloseIntent } from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import type { McpRuntimeStore } from "../mcp/runtime-store";
import type { PermissionModeRef } from "../permissions/extension";
import type { SessionArchiveService } from "../session/archive";
import type { SessionFileOperations } from "../session/file-operations";
import type { SessionHydrationGate } from "../session/hydration-gate";
import type { LiveTranscript } from "../session/live-transcript";
import type { SessionMediaStore } from "../session/media-store";
import type { EventRateTracker } from "../session/rates";
import { ReadOnlySessionView } from "../session/read-only-view";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import { emitSessionShutdown } from "../session/shutdown";
import type { SessionSourceSnapshots } from "../session/source-snapshot";
import type { StreamGuard } from "../session/stream-guard";
import type { SessionTraces } from "../session/traces";
import type { SubagentRunHandle } from "../tools/subagent/runner";

const log = createLogger("backend");

interface SessionDisposalDeps {
	readonly registry: SessionRegistry;
	readonly archiveFrozen: WeakSet<RegisteredSession>;
	readonly fileOperations: SessionFileOperations;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly mcpOwners: WeakMap<PermissionModeRef, ReturnType<McpRuntimeStore["owner"]>>;
	readonly sourceSnapshots: SessionSourceSnapshots;
	readonly media: SessionMediaStore;
	readonly channelWatchCleanups: WeakMap<PermissionModeRef, () => void>;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly liveTranscripts: Map<string, LiveTranscript>;
	readonly channelSubs: ChannelSubscriptionRegistry;
	readonly streamGuard: StreamGuard;
	readonly eventRates: EventRateTracker;
	readonly shutdownErrors: WeakMap<AgentSession, ExtensionError[]>;
	readonly historyGate: SessionHydrationGate;
	readonly traces: SessionTraces;
	currentArchive(): SessionArchiveService | undefined;
	disposeSession(entry: RegisteredSession): Promise<void>;
	sourceOwner(entry: RegisteredSession): object;
	historyToken(modeRef: PermissionModeRef): string;
	isStopping(): boolean;
}

export class SessionDisposal {
	constructor(private readonly deps: SessionDisposalDeps) {}

	private readonly archiveShutdown = new WeakSet<RegisteredSession>();
	private readonly archiveSdkDisposed = new WeakSet<RegisteredSession>();

	/**
	 * 关会话（默认**用户主动关**）：agent 还在跑（含等审批）时拒绝——run 中途把后端会话 dispose 会直接掐断本轮，
	 * 内存策略（自动卸载）靠这道兵底兼固（策略层已保护，这里是最后一道门）。
	 * 自动卸载走同一个方法（renderer 侧 `unloadSession`，intent="gc"）；频道订阅不阻止卸载。
	 */
	async closeSession(sessionId: string, intent: SessionCloseIntent = "user"): Promise<{ closed: boolean }> {
		const entry = this.deps.registry.get(sessionId);
		if (entry && this.deps.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		// 没有该会话 = 它本来就没在跑（幂等成功）：调用方该照常清掉自己的会话条目
		if (!entry) return { closed: true };
		const sourceFile = entry.session.sessionManager.getSessionFile();
		if (sourceFile && this.deps.currentArchive()?.peek(sessionId, sourceFile)?.blocked)
			return { closed: false };
		if (sourceFile && this.deps.fileOperations.has(sourceFile) && !this.deps.sessionDisposals.has(entry))
			return { closed: false };
		if (entry.readOnly) {
			await this.deps.disposeSession(entry);
			return { closed: true };
		}
		if (intent === "gc" && entry.session.pendingMessageCount > 0) {
			return { closed: false };
		}
		if (entry.session.isStreaming) {
			// 等审批也在此列（实测 isStreaming 两态都为 true）：用户切走/自动卸载都不能把这一轮掐掉
			log.warn("closeSession ignored: streaming", sessionId);
			return { closed: false };
		}
		if (intent === "gc") {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) return { closed: false };
			try {
				await this.deps.disposeSession(entry);
			} finally {
				lease.release();
			}
		} else {
			await this.deps.disposeSession(entry);
		}
		return { closed: true };
	}

	/** Registered-session-only auxiliary groups; conflict cleanup must not touch holder ids. */
	beforeSessionShutdown(entry: RegisteredSession, strict = false): void {
		this.deps.mcpOwners.get(entry.modeRef)?.close();
		this.deps.sourceSnapshots.release(this.deps.sourceOwner(entry));
		if (!entry.readOnly) this.deps.media.closeOwner(entry.session.sessionId, entry.modeRef);
		const failures: unknown[] = [];
		try {
			this.deps.channelWatchCleanups.get(entry.modeRef)?.();
		} catch (error) {
			failures.push(error);
		} finally {
			if (!strict || failures.length === 0) this.deps.channelWatchCleanups.delete(entry.modeRef);
		}
		if (failures.length) throw failures[0];
	}

	afterSessionDispose(entry: RegisteredSession): void {
		if (!entry.readOnly || !this.deps.runningSubagents.has(entry.session.sessionId))
			this.deps.liveTranscripts.delete(entry.session.sessionId);
		const id = entry.session.sessionId;
		const failures: unknown[] = [];
		try {
			if (!entry.readOnly) this.deps.channelSubs.dispose(id);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.deps.streamGuard.cleanup(id);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.deps.eventRates.delete(id);
		} catch (error) {
			failures.push(error);
		}
		if (failures.length) throw failures[0];
	}

	/** Archive keeps ownership after failure; the service retries the same entry. */
	async disposeSessionStrict(entry: RegisteredSession): Promise<void> {
		this.deps.archiveFrozen.add(entry);
		const pending = this.deps.sessionDisposals.get(entry);
		if (pending) await pending;
		if (this.deps.registry.get(entry.session.sessionId) !== entry)
			throw new Error("Archive session owner changed");
		const disposal = (async () => {
			this.beforeSessionShutdown(entry, true);
			if (!this.archiveShutdown.has(entry)) {
				const errors: ExtensionError[] = [];
				if (!(entry.session instanceof ReadOnlySessionView))
					this.deps.shutdownErrors.set(entry.session, errors);
				try {
					await emitSessionShutdown(entry.session);
				} finally {
					if (!(entry.session instanceof ReadOnlySessionView)) this.deps.shutdownErrors.delete(entry.session);
				}
				if (errors.length) throw new Error(`session_shutdown failed: ${errors[0]?.error}`);
				this.archiveShutdown.add(entry);
			}
			if (!this.archiveSdkDisposed.has(entry)) {
				entry.session.dispose();
				this.archiveSdkDisposed.add(entry);
			}
			this.deps.historyGate.cancel(entry.session.sessionId, this.deps.historyToken(entry.modeRef));
			this.afterSessionDispose(entry);
			if (!entry.readOnly) await this.deps.traces.stop(entry.session.sessionId, entry.session);
			this.deps.registry.deleteStrict(entry.session.sessionId);
		})();
		this.deps.sessionDisposals.set(entry, disposal);
		try {
			await disposal;
		} finally {
			this.deps.sessionDisposals.delete(entry);
		}
	}

	/** 真正的处置：dispose + registry/全局键控子系统清理（closeSession 与 deleteSession 共用） */
	disposeSession(entry: RegisteredSession): Promise<void> {
		const pending = this.deps.sessionDisposals.get(entry);
		if (pending) return pending;
		// Publish the identity-keyed Promise before running cleanup, including reentrant callers.
		const disposal = Promise.resolve().then(() => this.disposeRegisteredSession(entry));
		this.deps.sessionDisposals.set(entry, disposal);
		void disposal.catch(() => {
			if (this.deps.sessionDisposals.get(entry) === disposal) this.deps.sessionDisposals.delete(entry);
		});
		return disposal;
	}

	private async disposeRegisteredSession(entry: RegisteredSession): Promise<void> {
		const sessionId = entry.session.sessionId;
		if (this.deps.registry.get(sessionId) !== entry) return;
		const failures: unknown[] = [];
		try {
			this.beforeSessionShutdown(entry);
		} catch (error) {
			failures.push(error);
		}
		// 先把 session_shutdown 送给扩展，再 dispose（详见 emitSessionShutdown 注释）：
		// SDK 的 dispose() 不发这个事件，而官方 mcp 扩展只在它里面关 MCP stdio 子进程 ——
		// 顺序反了就漏子进程，也会让扩展拿到的 ctx 已失效。
		// 派发失败只记日志、不阻断处置（否则下面的 registry/gate/traces 清理全会漏掉）。
		await emitSessionShutdown(entry.session).catch((error: unknown) => {
			if (this.deps.isStopping()) failures.push(error);
			log.warn("session_shutdown 派发失败，继续处置会话", {
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		});
		// Synchronous quit may have disposed this entry (or a new incarnation now owns the id).
		if (this.deps.registry.get(sessionId) !== entry) {
			if (failures.length) throw failures[0];
			return;
		}
		try {
			entry.session.dispose();
		} catch (error) {
			failures.push(error);
		}
		// Normal close keeps history cancellation after SDK dispose and before entry release.
		try {
			this.deps.historyGate.cancel(sessionId, this.deps.historyToken(entry.modeRef));
		} catch (error) {
			failures.push(error);
		}
		// entry 级清理：unsubscribe + gate/dialogs dispose（pending 对话框按 sessionClosed 结算，
		// 广播 resolved 让 renderer 撤卡；扩展 Promise 落取消值）
		try {
			this.deps.registry.delete(sessionId);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.afterSessionDispose(entry);
		} catch (error) {
			failures.push(error);
		}
		try {
			if (!entry.readOnly) await this.deps.traces.stop(sessionId, entry.session);
		} catch (error) {
			failures.push(error);
		}
		if (failures.length) throw failures[0];
		log.info("session closed", sessionId);
	}
}
