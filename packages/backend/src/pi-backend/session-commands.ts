import type { ContextUsageInfo, ImageInput, SessionStats } from "@percho/shared";
import {
	type ComposerDocument,
	composerDocumentFromText,
	parseComposerDocument,
	type QueuedMessages,
} from "@percho/shared";
import { createLogger } from "../log";
import { validateProjectDirectory, validateProjectReference } from "../project/directory";
import { composerInputBridge, composerQueueDocument, composerQueueText } from "../session/composer-input";
import { blockImages, blockText, type RawMessage } from "../session/messages";
import type { RegisteredSession, SessionRegistry, WritableRegisteredSession } from "../session/registry";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import type { PiBackendOptions } from "./options";

const log = createLogger("backend");

interface SessionCommandsDeps {
	readonly options: PiBackendOptions;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly registry: SessionRegistry;
	requireWritable(id: string): WritableRegisteredSession;
	assertRunning(): void;
	requireSession(id: string): RegisteredSession;
}

export class SessionCommands {
	constructor(private readonly deps: SessionCommandsDeps) {}

	async prompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		document?: ComposerDocument,
	): Promise<void> {
		const entry = this.deps.requireWritable(sessionId);
		this.deps.options.localSessionPaths?.assertCwd(entry.cwd);
		if (this.deps.options.validateWorkspace) {
			await validateProjectDirectory(entry.cwd);
			if (document)
				for (const part of parseComposerDocument(document).parts)
					if (part.type === "file") await validateProjectReference(part.path, entry.cwd);
			if (this.deps.requireWritable(sessionId) !== entry)
				throw new Error("Session changed while validating the project");
		}
		const selected = entry.session.model;
		if (
			selected && !entry.session.isStreaming &&
			(selected.provider === "siming-codex-cli" || selected.provider === "siming-gemini-cli")
		) {
			const model = entry.session.modelRuntime.getModel(selected.provider, selected.id);
			if (!model) throw new Error("当前订阅已停用或模型不可用，请重新选择模型。");
			if (model.contextWindow !== selected.contextWindow) await entry.session.setModel(model);
		}
		log.info("prompt", sessionId, { text: text.slice(0, 120), images: images?.length ?? 0 });
		// session.prompt() 非流式路径会 await 整个 run（直到 agent_settled）；渲染端只需要
		// “已受理/已入队”回执——用 preflightResult 提前返回，否则 IPC 挂一整轮，渲染端
		// sending 状态被占住，运行中的 followUp 排队发送被防重发守卫静默拦截。
		// preflight 前抛错（无模型/无 key/compaction 中）照常 reject 传给渲染端；
		// ack 之后 run 期错误不再回传（走事件流呈现），then 的 reject 在已 resolve 后为 no-op。
		// 1.0.4 契约：disposition ∈ "handled" | "queued" | "started"，三者都是「已受理」→ 全部 resolve；
		// **被拒时 SDK 不再回调**（0.84.3 的 preflightResult(false) 已删），真实错误只经下面的 reject 回传。
		// 三种 disposition 不往 IPC 传：渲染端的「已排队」区分靠 queue_update 事件，传个无人消费的值只是死契约。
		const dispatch = (acceptedText = text) =>
			new Promise<void>((resolve, reject) => {
				this.deps.assertRunning();
				entry.session
					.prompt(acceptedText, {
						source: document ? "rpc" : undefined,
						expandPromptTemplates: document ? false : undefined,
						// 运行中发送走 followUp 排队（agent 完成后自动投递；steer 打断暂不支持）
						// SDK 要求 streaming 时必传 streamingBehavior，否则抛错
						streamingBehavior: "followUp",
						images: images?.map((image) => ({
							type: "image" as const,
							data: image.data,
							mimeType: image.mimeType,
						})),
						preflightResult: (disposition) => {
							switch (disposition) {
								case "handled": // 扩展命令已就地处理，本轮不会再有模型响应
								case "queued": // steer/followUp 已入队
								case "started": // 正常开跑
									resolve();
							}
						},
					})
					.then(
						() => resolve(),
						(err) => reject(err),
					);
			});
		const bridge = entry.session.resourceLoader && composerInputBridge(entry.session.resourceLoader);
		if (document && !bridge) throw new Error("Composer input adapter unavailable");
		if (bridge) await bridge.accept(entry.session.resourceLoader, document, dispatch);
		else await dispatch();
	}

	/** SDK 补丁公开入口：目标核验/同步占位/持久化排除失败响应均由会话层完成。 */
	async retryLastFailedTurn(sessionId: string, ref: { timestamp: number; entryId: string }): Promise<void> {
		const entry = this.deps.requireWritable(sessionId);
		this.deps.options.localSessionPaths?.assertCwd(entry.cwd);
		if (this.deps.options.validateWorkspace) {
			await validateProjectDirectory(entry.cwd);
			if (this.deps.requireWritable(sessionId) !== entry)
				throw new Error("Session changed while validating the project");
		}
		log.info("retry failed turn", sessionId, ref);
		// 与 prompt 一样只等待受理；不把一整轮执行挂在 IPC 上，也不吞掉 preflight 拒绝。
		await new Promise<void>((resolve, reject) => {
			entry.session.retryLastFailedTurn(ref, { preflightResult: () => resolve() }).then(resolve, reject);
		});
	}

	async abort(sessionId: string): Promise<void> {
		const child = this.deps.runningSubagents.get(sessionId);
		if (child) {
			await child.abort();
			return;
		}
		const entry = this.deps.registry.get(sessionId);
		if (!entry) return;
		log.info("abort", sessionId);
		entry.gate.cancelPending();
		entry.dialogs.cancelPending();
		await entry.session.abort();
	}

	/** LAN 远程写端点前置检查（registry 直查，无磁盘 IO）。 */
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only" {
		const entry = this.deps.registry.get(sessionId);
		if (!entry) return "not_found";
		if (entry.readOnly) return "read_only";
		return "ok";
	}

	/** 清空运行中排队消息（steer+followUp 都清），返回被清内容；无会话返回空 */
	async clearQueue(sessionId: string): Promise<QueuedMessages> {
		const entry = this.deps.registry.get(sessionId);
		if (!entry) return { steering: [], followUp: [] };
		if (entry.readOnly) throw new Error("Cannot clear the queue of a read-only view");
		log.info("clearQueue", sessionId);
		// Public previews honor drain modes and prefer steering. During this synchronous clear-all,
		// preview all steering, clear that queue, then preview all follow-ups. No second queue is kept.
		const agent = entry.session.agent;
		const steeringMode = agent.steeringMode,
			followUpMode = agent.followUpMode;
		let steering: readonly unknown[] = [],
			followUp: readonly unknown[] = [];
		try {
			agent.steeringMode = "all";
			agent.followUpMode = "all";
			if (entry.session.getSteeringMessages().length) {
				steering = agent.peekQueuedMessages();
				agent.clearSteeringQueue();
			}
			followUp = agent.peekQueuedMessages();
		} finally {
			agent.steeringMode = steeringMode;
			agent.followUpMode = followUpMode;
		}
		const inputs = (messages: readonly unknown[]) =>
			messages
				.filter((m) => (m as RawMessage).role === "user")
				.map((m) => {
					const raw = m as RawMessage;
					const text = blockText(raw.content);
					return {
						document: composerQueueDocument(text) ?? composerDocumentFromText(text),
						images: blockImages(raw.content),
					};
				});
		const cleared = entry.session.clearQueue();
		return {
			steering: cleared.steering.map(composerQueueText),
			followUp: cleared.followUp.map(composerQueueText),
			steeringInputs: inputs(steering),
			followUpInputs: inputs(followUp),
		};
	}

	/** 当前排队的 followUp 消息文本；无会话返回空 */
	async getFollowUpMessages(sessionId: string): Promise<string[]> {
		const entry = this.deps.registry.get(sessionId);
		if (!entry) return [];
		return entry.session.getFollowUpMessages().map(composerQueueText);
	}

	async compact(sessionId: string, customInstructions?: string): Promise<void> {
		const entry = this.deps.requireWritable(sessionId);
		log.info("compact", sessionId);
		await entry.session.compact(customInstructions);
	}

	async getStats(sessionId: string): Promise<SessionStats> {
		const entry = this.deps.requireSession(sessionId);
		const stats = entry.session.getSessionStats();
		return {
			inputTokens: stats.tokens.input,
			outputTokens: stats.tokens.output,
			cost: stats.cost,
		};
	}

	/** 全部活跃会话的运行态快照（只读观察者用）。 */
	listActiveSessionRuntime(): { sessionId: string; streaming: boolean; compacting: boolean }[] {
		return this.deps.registry.list().map(({ session }) => ({
			sessionId: session.sessionId,
			streaming: session.isStreaming,
			compacting: session.isCompacting,
		}));
	}

	/** 当前模型上下文使用情况；刚压缩后 tokens 未知（null），会话无模型时 percent 为 null */
	async getContextUsage(sessionId: string): Promise<ContextUsageInfo | null> {
		const entry = this.deps.requireSession(sessionId);
		const usage = entry.session.getContextUsage();
		if (!usage) return null;
		return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
	}
}
