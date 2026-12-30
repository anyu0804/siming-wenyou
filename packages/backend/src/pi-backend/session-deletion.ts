import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import { readSessionHeaderId, type SessionArchiveService } from "../session/archive";
import type { SessionCatalog } from "../session/catalog";
import type { SessionFileOperations } from "../session/file-operations";
import type { SessionMediaStore } from "../session/media-store";
import type { SessionProjectDeletion } from "../session/project-deletion";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { SessionSourceSnapshots } from "../session/source-snapshot";
import type { SessionTraces } from "../session/traces";
import type { ChannelBackendHost } from "../tools/channels/backend-host";
import type { ChannelService } from "../tools/channels/service";
import { isSubagentSessionPath } from "../tools/subagent";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import type { PiBackendOptions } from "./options";

const log = createLogger("backend");

interface SessionDeletionDeps {
	readonly registry: SessionRegistry;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly archiveFrozen: WeakSet<RegisteredSession>;
	readonly options: PiBackendOptions;
	readonly deletingSessions: Set<string>;
	readonly fileOperations: SessionFileOperations;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly sourceSnapshots: SessionSourceSnapshots;
	readonly media: SessionMediaStore;
	readonly traces: SessionTraces;
	readonly channelSubs: ChannelSubscriptionRegistry;
	archives(): Promise<SessionArchiveService>;
	getSessionCatalog(): SessionCatalog;
	deleteSessionUnlocked: SessionDeletion["deleteSessionUnlocked"];
	currentCatalog(): SessionCatalog | undefined;
	currentProjectDeletion(): SessionProjectDeletion | undefined;
	getChannelHost(): ChannelBackendHost;
	channelServiceForFile(file: string, fallbackCwd?: string, sessionId?: string): Promise<ChannelService>;
	disposeSession(entry: RegisteredSession): Promise<void>;
}

export class SessionDeletion {
	constructor(private readonly deps: SessionDeletionDeps) {}

	/** 删除历史会话（pi 无删除 API，会话即磁盘 jsonl，直接删文件） */
	async deleteSession(sessionId: string, sessionFile?: string): Promise<void> {
		const cleanup = this.deps.registry.get(sessionId);
		// Capture a concurrent close's result before its failed promise is evicted from the owner cache.
		const closing = cleanup && this.deps.sessionDisposals.get(cleanup);
		if (closing) await closing;
		if (cleanup && this.deps.archiveFrozen.has(cleanup)) {
			const source = cleanup.session.sessionManager.getSessionFile();
			if (!source) throw new Error("Archive cleanup is pending");
			await (await this.deps.archives()).retryCleanup(sessionId, source);
		}
		let file = sessionFile
			? (this.deps.options.localSessionPaths?.resolveFile(sessionFile, true) ?? sessionFile)
			: this.deps.registry.get(sessionId)?.session.sessionFile;
		if (!file) {
			const catalog = this.deps.getSessionCatalog();
			await this.deps.archives();
			await catalog.refresh();
			const [verified] = await catalog.verify([{ sessionId }]);
			if (!verified?.meta?.sessionFile || (verified.status !== "present" && verified.status !== "archived"))
				throw new Error("Session identity is unavailable");
			file = verified.meta.sessionFile;
		}
		const archiveState = await (await this.deps.archives()).state(sessionId, file);
		if (archiveState.phase === "prepared" || archiveState.cleanupPending)
			throw new Error("Archive operation is unresolved");
		if (this.deps.deletingSessions.has(sessionId)) throw new Error("Session deletion is in progress");
		this.deps.deletingSessions.add(sessionId);
		try {
			const removedFile = await this.deps.fileOperations.run(file ? [file] : [], "delete", () =>
				this.deps.deleteSessionUnlocked(
					sessionId,
					file,
					cleanup && !this.deps.archiveFrozen.has(cleanup) ? cleanup : undefined,
					archiveState.operationId,
				),
			);
			// Archive records acquire their own file lease; never re-enter it while holding delete's lease.
			await (await this.deps.archives()).removeRecord(sessionId, removedFile);
			await this.deps
				.currentCatalog()
				?.remove(removedFile)
				.catch((error) => log.warn("catalog deletion update failed", error));
		} finally {
			this.deps.deletingSessions.delete(sessionId);
		}
	}
	async deleteSessionUnlocked(
		sessionId: string,
		sessionFile?: string,
		expectedEntry?: RegisteredSession,
		archiveOperationId?: string,
	): Promise<string> {
		const requested = sessionFile ?? this.deps.registry.get(sessionId)?.session.sessionFile;
		let controlledSource: string | undefined;
		for (const [id, handle] of this.deps.runningSubagents) {
			const file = handle.getSource?.()?.sessionFile;
			if (id !== sessionId && (!requested || !file || resolve(file) !== resolve(requested))) continue;
			if (id !== sessionId || (requested && file && resolve(requested) !== resolve(file)))
				throw new Error("Session owner does not match the running source");
			controlledSource = file ?? requested;
			if (!handle.completion)
				throw new Error("Cannot safely delete a running subagent without completion tracking");
			await handle.abort();
			await handle.completion;
			const current = this.deps.runningSubagents.get(id);
			if (current && current !== handle) throw new Error("Session runner changed during deletion");
		}
		const currentEntry = this.deps.registry.get(sessionId);
		if (expectedEntry && currentEntry && currentEntry !== expectedEntry)
			throw new Error("Session owner changed");
		const entry = currentEntry ?? expectedEntry;
		if (entry && this.deps.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		const disposal = entry && this.deps.sessionDisposals.get(entry);
		if (disposal) await disposal;
		const replacement = this.deps.registry.get(sessionId);
		if (entry && replacement && replacement !== entry) throw new Error("Session owner changed");
		const loadedFile = entry?.session.sessionManager.getSessionFile();
		if (
			loadedFile &&
			sessionFile &&
			this.deps.fileOperations.key(loadedFile) !== this.deps.fileOperations.key(sessionFile)
		)
			throw new Error("Session identity mismatch");
		if (loadedFile && existsSync(loadedFile) && (await readSessionHeaderId(loadedFile)) !== sessionId)
			throw new Error("Session file identity changed");
		if (entry && !entry.readOnly && loadedFile) {
			if (existsSync(loadedFile) && (await readSessionHeaderId(loadedFile)) !== sessionId)
				throw new Error("Session file identity changed");
			const catalog = this.deps.getSessionCatalog();
			// Bulk deletion already established a complete, frozen project scope.
			if (!this.deps.currentProjectDeletion()?.isDeleting(entry.cwd)) await catalog.refresh();
			const [verified] = await catalog.verify([{ sessionId }]);
			if (
				!verified ||
				(verified.status !== "missing" &&
					!(
						["present", "archived"].includes(verified.status) &&
						verified.meta?.sessionFile &&
						this.deps.fileOperations.key(verified.meta.sessionFile) ===
							this.deps.fileOperations.key(loadedFile)
					))
			)
				throw new Error("Session identity unavailable or ambiguous");
		}
		const childFile =
			controlledSource ?? (sessionFile && isSubagentSessionPath(sessionFile) ? sessionFile : undefined);
		if (!entry && childFile) {
			if (
				(!existsSync(childFile) && !controlledSource) ||
				(existsSync(childFile) && (await readSessionHeaderId(childFile)) !== sessionId)
			)
				throw new Error("Session owner does not match the source header");
			sessionFile = childFile;
		}
		if (!entry && !childFile) {
			await this.deps.archives();
			const catalog = this.deps.getSessionCatalog();
			let [checked] = await catalog.verify([{ sessionId, sessionFile }]);
			if (checked?.status === "unknown") {
				await catalog.refresh();
				[checked] = await catalog.verify([{ sessionId, sessionFile }]);
			}
			if (!checked || !["present", "archived", "missing"].includes(checked.status))
				throw new Error("Session identity unavailable or ambiguous");
			if (checked.meta?.sessionFile) {
				if (
					checked.meta.sessionId !== sessionId ||
					(sessionFile &&
						this.deps.fileOperations.key(sessionFile) !==
							this.deps.fileOperations.key(checked.meta.sessionFile))
				)
					throw new Error("Session source changed; confirm again");
				sessionFile = checked.meta.sessionFile;
			} else if (checked.status !== "missing" || !sessionFile)
				throw new Error("Session identity unavailable or ambiguous");
		}
		const requestedFile = sessionFile ?? loadedFile;
		const file = requestedFile
			? (this.deps.options.localSessionPaths?.resolveFile(requestedFile, true) ?? requestedFile)
			: undefined;
		if (!file) throw new Error(`Session file not found: ${sessionId}`);
		const existing = await this.deps.getChannelHost().find(sessionId, file);
		if (existsSync(file) && (await readSessionHeaderId(file)) !== sessionId)
			throw new Error("Session file identity changed");
		const channelService =
			existing?.service ?? (await this.deps.channelServiceForFile(file, entry?.cwd, sessionId));
		const operationId = existing?.fence.kind === "delete" ? existing.fence.opId : randomUUID();
		const fingerprint = async () => {
			try {
				const before = await stat(file);
				const id = await readSessionHeaderId(file);
				const after = await stat(file);
				if (
					id !== sessionId ||
					before.dev !== after.dev ||
					before.ino !== after.ino ||
					before.ctimeMs !== after.ctimeMs ||
					before.mtimeMs !== after.mtimeMs
				)
					throw new Error("Session file identity changed");
				return {
					dev: after.dev,
					ino: after.ino,
					ctimeMs: after.ctimeMs,
					mtimeMs: after.mtimeMs,
					id,
					archiveOperationId: archiveOperationId ?? null,
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		};
		const currentFingerprint = await fingerprint();
		const host = this.deps.getChannelHost();
		if (existing?.fence.kind === "delete") {
			const original = await host.deleteFingerprint(channelService.projectRoot, operationId);
			if (
				currentFingerprint &&
				(existing.fence.state === "deleted" ||
					!original ||
					JSON.stringify(original) !== JSON.stringify(currentFingerprint))
			)
				throw new Error("Session file identity changed; confirm a new deletion");
		} else {
			await host.recordDeleteFingerprint(channelService.projectRoot, operationId, currentFingerprint);
		}
		await channelService.prepareMaintenance(sessionId, operationId, "delete", file);
		// 显式删除是用户的明确意图（既有行为：即便正跑着也删），**绕开 closeSession 的 isStreaming 拒绝**，
		// 否则会变成「拒绝 dispose 但磁盘文件照删」的跛脚状态（阶段 0 实测确认这条路径不先 abort）
		if (entry) await this.deps.disposeSession(entry);
		if (!file) throw new Error(`Session file not found: ${sessionId}`);
		// 文件可能还不存在：0 消息会话（首条 prompt 没过 preflight）只有**计划路径**，SDK 要等
		// 追加第一条 entry 才落盘。这类会话在左栏有行（目录也记着它，见 renderer stores/projects.ts
		// 的写穿），删掉它应当照常成功——幂等：本来就没有文件 = 已经是「不存在」状态。
		const finalFingerprint = await fingerprint();
		if (
			finalFingerprint &&
			(!currentFingerprint || JSON.stringify(finalFingerprint) !== JSON.stringify(currentFingerprint))
		)
			throw new Error("Session file identity changed; delete can be retried");
		await unlink(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		this.deps.sourceSnapshots.invalidateOwner(sessionId);
		await this.deps.media.deleteOwner(sessionId);
		if (file) await this.deps.traces.remove(sessionId, file);
		await channelService.completeMaintenance(sessionId, operationId, "deleted");
		this.deps.channelSubs.delete(sessionId);
		log.info("session deleted", sessionId);
		return file;
	}
}
