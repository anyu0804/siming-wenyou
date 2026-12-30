import type { SessionEvent } from "@percho/shared";
import type { Emitter } from "../emitter";
import { createLogger } from "../log";
import type { SessionCatalog } from "../session/catalog";
import { composerQueueText, projectComposerMessage } from "../session/composer-input";
import { slimBulkyEvent, slimMessageUpdate } from "../session/event-slim";
import { LiveTranscript } from "../session/live-transcript";
import type { EventRateTracker } from "../session/rates";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { SessionSourceSnapshots } from "../session/source-snapshot";
import type { StreamGuard } from "../session/stream-guard";
import type { SessionTraces } from "../session/traces";
import type { SubagentRunHandle } from "../tools/subagent/runner";

const log = createLogger("backend");

interface SessionEventsDeps {
	readonly registry: SessionRegistry;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly sourceSnapshots: SessionSourceSnapshots;
	readonly liveTranscripts: Map<string, LiveTranscript>;
	readonly eventEmitter: Emitter<{ sessionId: string; event: SessionEvent; sequence: number }>;
	readonly eventRates: EventRateTracker;
	readonly streamGuard: StreamGuard;
	readonly traces: SessionTraces;
	emitEvent: SessionEvents["emitEvent"];
	sourceOwner(entry: RegisteredSession): object;
	currentCatalog(): SessionCatalog | undefined;
	abort(sessionId: string): Promise<void>;
}

export class SessionEvents {
	constructor(private readonly deps: SessionEventsDeps) {}

	private viewedSubagentId: string | undefined;

	setViewedSubagent(sessionId?: string): void {
		this.viewedSubagentId = sessionId;
	}

	emitSubagentEvent(sessionId: string, event: SessionEvent, abort: () => Promise<void>): void {
		this.deps.emitEvent(sessionId, event, {
			forward: this.viewedSubagentId === sessionId && this.deps.registry.has(sessionId),
			recordTrace: false,
			abort,
		});
	}
	private publishEvent(
		sessionId: string,
		event: SessionEvent,
		forward = true,
		rawUser?: object,
		rawToolResult?: object,
	): void {
		if (["entry_appended", "message_end", "session_info_changed", "agent_settled"].includes(event.type)) {
			const owner = this.deps.registry.get(sessionId);
			const source = this.deps.runningSubagents.get(sessionId)?.getSource?.();
			const manager =
				source?.sessionManager ?? (owner && !owner.readOnly ? owner.session.sessionManager : undefined);
			// 逐追加事件同步认证；无论有无检视，都不能将连续追加合并成不可认证的增量。
			if (manager) {
				const viewOwner = owner && this.deps.sourceOwner(owner);
				const hasView = !!viewOwner && this.deps.sourceSnapshots.has(viewOwner);
				if (event.type === "entry_appended" && viewOwner && hasView)
					this.deps.sourceSnapshots.noteAppend(
						viewOwner,
						event.entry,
						manager.getEntryCount(),
						manager.getSessionFile(),
						manager,
					);
				this.deps.sourceSnapshots.notePersisted(
					manager,
					manager.getSessionFile(),
					event.type === "entry_appended" && !hasView ? event.entry : undefined,
				);
			}
			queueMicrotask(() => {
				const delayedManager =
					manager ?? this.deps.runningSubagents.get(sessionId)?.getSource?.()?.sessionManager;
				if (!delayedManager) return;
				if (!manager)
					this.deps.sourceSnapshots.notePersisted(delayedManager, delayedManager.getSessionFile());
				if (
					!owner ||
					this.deps.registry.get(sessionId) !== owner ||
					!this.deps.sourceSnapshots.has(this.deps.sourceOwner(owner))
				)
					return;
				this.deps.sourceSnapshots.noteAppend(
					this.deps.sourceOwner(owner),
					delayedManager.getEntry(delayedManager.getLeafId() ?? ""),
					delayedManager.getEntryCount(),
					delayedManager.getSessionFile(),
					delayedManager,
				);
			});
		}
		let live = this.deps.liveTranscripts.get(sessionId);
		if (!live) {
			live = new LiveTranscript();
			this.deps.liveTranscripts.set(sessionId, live);
		}
		// Capturing the branch on every delta would copy long history repeatedly. Only turn_start needs it.
		live.apply(
			event,
			event.type === "turn_start"
				? (this.deps.runningSubagents.get(sessionId)?.getBranch() ??
						this.deps.registry.get(sessionId)?.session.sessionManager.getBranch() ??
						[])
				: [],
			rawUser,
			rawToolResult,
		);
		const catalog = this.deps.currentCatalog();
		if (catalog && (event.type === "agent_settled" || event.type === "session_info_changed")) {
			const file = this.deps.registry.get(sessionId)?.session.sessionManager.getSessionFile();
			if (file) void catalog.invalidate(file).catch((error) => log.warn("catalog update failed", error));
		}
		if (forward) this.deps.eventEmitter.emit({ sessionId, event, sequence: live.sequence });
	}
	emitEvent(
		sessionId: string,
		event: SessionEvent,
		options: { forward?: boolean; recordTrace?: boolean; abort?: () => Promise<void>; owner?: object } = {},
	): void {
		const rawUser =
			event.type === "message_start" && event.message.role === "user" ? event.message : undefined;
		const rawToolResult =
			event.type === "message_end" && event.message.role === "toolResult" ? event.message : undefined;
		if (event.type === "message_start" || event.type === "message_end")
			event = { ...event, message: projectComposerMessage(event.message) };
		if (event.type === "agent_end")
			event = { ...event, messages: event.messages.map(projectComposerMessage) };
		if (event.type === "queue_update")
			event = {
				...event,
				steering: event.steering.map(composerQueueText),
				followUp: event.followUp.map(composerQueueText),
			};
		this.deps.eventRates.tick(sessionId);
		if (
			event.type === "turn_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason === "error"
		) {
			// message_end 已持久化；只给转发副本加定位，不改 SDK 消息或磁盘内容。
			const terminal = this.deps.registry
				.get(sessionId)
				?.session.sessionManager.getBranch()
				.findLast((entry) => entry.type === "message");
			if (
				terminal?.type === "message" &&
				terminal.message.role === "assistant" &&
				terminal.message.timestamp === event.message.timestamp
			)
				event = { ...event, retryEntryId: terminal.id };
		}
		// 会话标题全量落一行日志（决策 7：不截断）：用户拿 UI 里看到的标题（含自动命名的 …）
		// 能直接 grep 主日志定位会话，不再只靠 prompt 行的 120 字符截断
		if (event.type === "session_info_changed") log.info("session renamed", sessionId, { name: event.name });
		// message_update 携带全量快照（partial + message），平方放大事故源头，先瘦身再分发
		if (event.type === "message_update") event = slimMessageUpdate(event);
		// toolResult 大结果四份快照重复携带（0.5.2 白屏事故降压层）：image base64 剥除 + 超长 text 截断
		event = slimBulkyEvent(event);
		// 流式熔断：病态输出（空白洪流/超量）trip 后 abort 会话，并丢弃后续增量（trace 与转发同步止血）
		const verdict = this.deps.streamGuard.inspect(sessionId, event);
		if (verdict !== "pass") {
			if (verdict !== "suppress") {
				log.error("stream guard tripped, aborting session", sessionId, { verdict });
				void (options.abort ? options.abort() : this.deps.abort(sessionId)).catch(() => {});
				// 熔断显形：合成 stream_guard_tripped UI 事件（subagent_mutex 同款：union + IPC 转发 +
				// 不进 trace），reducer 产 warning 条——否则「回复戛然而止」零 UI 信号。
				// 合成事件直接 emit，不喂回 streamGuard.inspect（防线不能自触发）。
				this.publishEvent(sessionId, { type: "stream_guard_tripped", verdict }, options.forward);
			}
			return;
		}
		if (
			options.recordTrace !== false &&
			event.type !== "subagent_mutex" &&
			event.type !== "stream_guard_tripped"
		)
			this.deps.traces.record(sessionId, event, options.owner);
		this.publishEvent(sessionId, event, options.forward, rawUser, rawToolResult);
	}
	getSessionEventSequence(sessionId: string): number {
		return this.deps.liveTranscripts.get(sessionId)?.sequence ?? 0;
	}

	/** 每会话事件速率快照（心跳/临终快照数据源）：最近 60s 每秒事件数 + 最近事件时刻。
	 * 顺带回收已结束会话（subagent 子会话不走 closeSession）的残留条目。 */
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }> {
		this.deps.eventRates.prune((id) => this.deps.registry.has(id));
		return this.deps.eventRates.snapshot();
	}

	onEvent(handler: (sessionId: string, event: SessionEvent, sequence?: number) => void): () => void {
		return this.deps.eventEmitter.subscribe(({ sessionId, event, sequence }) =>
			handler(sessionId, event, sequence),
		);
	}
}
