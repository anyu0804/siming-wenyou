import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImageInput, SessionMessage, SessionMeta } from "@percho/shared";
import {
	type ComposerDocument,
	composerDocumentText,
	extractTodos,
	formatSkillCommand,
	parseExpandedSkillInvocation,
	readComposerDocument,
	TODO_TOOL_NAME,
	type TodoItem,
} from "@percho/shared";
import { createLogger } from "../log";
import type { PermissionModeRef } from "../permissions/extension";
import { RUNTIME_MESSAGE_BYTES } from "../runtime/frames";
import { readSessionHeaderId, type SessionArchiveService } from "../session/archive";
import { composerQueueText, projectComposerMessage } from "../session/composer-input";
import type { SessionFileOperations } from "../session/file-operations";
import type { SelectedHistory, SessionHistoryPager } from "../session/history-pager";
import type { SessionHydrationGate } from "../session/hydration-gate";
import { LiveTranscript } from "../session/live-transcript";
import { displayImageEntryIds, inlineSessionAssets } from "../session/media-entries";
import { prepareMediaFork } from "../session/media-fork";
import type { SessionMediaStore } from "../session/media-store";
import {
	blockImages,
	blockText,
	type RawMessage,
	readSessionMessagesFromContent,
	resolveForkEntryId,
	resolveRecallEntryId,
	toBranchSessionMessages,
} from "../session/messages";
import { ReadOnlySessionView } from "../session/read-only-view";
import type { RegisteredSession, SessionRegistry, WritableRegisteredSession } from "../session/registry";
import type { SessionSourceSnapshots } from "../session/source-snapshot";
import { measureSessionSwitch, recordSessionSwitchPayload } from "../session/switch-diagnostics";
import { privateDirectory } from "../storage/private-directory";
import type { ChannelBackendHost } from "../tools/channels/backend-host";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import type { PiBackendOptions } from "./options";

const log = createLogger("backend");

export const RECALLED_MARKER_TYPE = "message-recalled";

interface SessionHistoryDeps {
	readonly liveTranscripts: Map<string, LiveTranscript>;
	readonly historyPager: SessionHistoryPager;
	readonly sourceSnapshots: SessionSourceSnapshots;
	readonly registry: SessionRegistry;
	readonly historyGate: SessionHydrationGate;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly media: SessionMediaStore;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly fileOperations: SessionFileOperations;
	readonly options: PiBackendOptions;
	readonly archiveFrozen: WeakSet<RegisteredSession>;
	requireSession(id: string): RegisteredSession;
	historyToken(modeRef: PermissionModeRef): string;
	catalogMeta(meta: SessionMeta): SessionMeta;
	sourceOwner(entry: RegisteredSession): object;
	getSessionMessages(id: string): Promise<SessionMessage[]>;
	findUnloadedSessionFile(id: string, cwd?: string): Promise<string | undefined>;
	archives(): Promise<SessionArchiveService>;
	requireWritable(id: string): WritableRegisteredSession;
	isStopping(): boolean;
	getChannelHost(): ChannelBackendHost;
	openSession(path: string): Promise<SessionMeta>;
}

export class SessionHistory {
	constructor(private readonly deps: SessionHistoryDeps) {}

	getSessionBaseline(
		sessionId: string,
		options: { imageMode?: "references"; historyTurns?: number } = {},
	): import("@percho/shared").SessionBaseline {
		const entry = this.deps.requireSession(sessionId);
		const source =
			options.imageMode === "references" || options.historyTurns !== undefined
				? this.sourceSnapshot(entry)
				: undefined;
		let window: SelectedHistory | undefined;
		const live = this.deps.liveTranscripts.get(sessionId) ?? new LiveTranscript();
		const endProjection = measureSessionSwitch("historyProjection");
		const transcript = live.snapshot(
			source?.branch ?? this.sessionBranch(entry),
			{
				ownerSessionId: entry.session.sessionId,
				streaming: entry.session.isStreaming,
				compacting: entry.session.isCompacting,
			},
			source
				? (branch) => {
						if (options.historyTurns !== undefined) {
							window = this.deps.historyPager.tail(
								source,
								branch,
								{
									turns: options.historyTurns,
									hydrationToken: this.deps.historyToken(entry.modeRef),
									references: options.imageMode === "references",
								},
								(history, references) =>
									references
										? this.deps.sourceSnapshots.project(source, true, history)
										: toBranchSessionMessages(history, entry.session.sessionId),
							);
							return window.messages;
						}
						return this.deps.sourceSnapshots.project(source, true, branch);
					}
				: undefined,
			source && options.imageMode === "references"
				? (sourceId, kind, images, details) =>
						this.deps.sourceSnapshots.projectTransient(source, sourceId, kind, images, details)
				: undefined,
		);
		endProjection();
		if (window) transcript.history = window.history;
		const baseline: import("@percho/shared").SessionBaseline = {
			hydrationToken: this.deps.historyToken(entry.modeRef),
			meta: this.deps.catalogMeta(this.deps.registry.toMeta(entry)),
			sequence: live.sequence,
			transcript: {
				...transcript,
				compactionPause: entry.session.compactionPause ?? null,
				followUpQueue: entry.session.getFollowUpMessages().map(composerQueueText),
				todos: this.readTodos(entry),
			},
			permissionMode: entry.modeRef.current,
		};
		if (window && Buffer.byteLength(JSON.stringify(baseline)) > RUNTIME_MESSAGE_BYTES - 4096)
			throw new Error(
				"HISTORY_PAGE_TOO_LARGE: complete history and active output exceed the logical message budget; nothing was truncated",
			);
		recordSessionSwitchPayload(baseline);
		return baseline;
	}
	getSessionNavigation(sessionId: string): import("@percho/shared").SessionNavigation {
		const entry = this.deps.requireSession(sessionId),
			source = this.sourceSnapshot(entry),
			live = this.deps.liveTranscripts.get(sessionId) ?? new LiveTranscript(),
			prefix = live.persistentPrefix(source.branch);
		return this.deps.historyPager.navigation(source, prefix);
	}
	getSessionHistoryPage(sessionId: string, cursor: string): import("@percho/shared").SessionHistoryPage {
		const entry = this.deps.requireSession(sessionId),
			source = this.sourceSnapshot(entry);
		const live = this.deps.liveTranscripts.get(sessionId) ?? new LiveTranscript();
		const prefix = live.persistentPrefix(source.branch);
		const selected = this.deps.historyPager.older(
			source,
			prefix,
			cursor,
			{ hydrationToken: this.deps.historyToken(entry.modeRef) },
			(history, references) =>
				references
					? this.deps.sourceSnapshots.project(source, true, history)
					: toBranchSessionMessages(history, entry.session.sessionId),
		);
		return { messages: selected.uiMessages, history: selected.history };
	}

	/** renderer 已落下首份完整历史；放行启动期频道 watcher + 离线对账。 */
	markSessionHistoryReady(sessionId: string, hydrationToken?: string): void {
		const entry = this.deps.registry.get(sessionId);
		if (entry && hydrationToken === this.deps.historyToken(entry.modeRef))
			this.deps.historyGate.ack(sessionId, hydrationToken);
	}

	/** 读取会话树当前分支的完整历史（compaction 只裁模型上下文，不裁 UI 历史） */
	async getSessionMessages(
		sessionId: string,
		options: { imageMode?: "references" } = {},
	): Promise<SessionMessage[]> {
		const entry = this.deps.requireSession(sessionId);
		const endProjection = measureSessionSwitch("historyProjection");
		const result =
			options.imageMode === "references"
				? this.deps.sourceSnapshots.project(this.sourceSnapshot(entry))
				: toBranchSessionMessages(this.sessionBranch(entry), entry.session.sessionId);
		endProjection();
		recordSessionSwitchPayload(result);
		return result;
	}

	async getSessionImage(
		sessionId: string,
		imageId: string,
		revision: string,
	): Promise<ImageInput & { byteLength: number }> {
		const entry = this.deps.requireSession(sessionId);
		if (this.deps.sessionDisposals.has(entry)) throw new Error("Image owner is closing");
		if (imageId.startsWith("asset:")) return this.deps.media.read(sessionId, imageId, revision);
		return this.deps.sourceSnapshots.resolve(this.deps.sourceOwner(entry), sessionId, imageId, revision);
	}

	private sourceSnapshot(entry: RegisteredSession) {
		if (entry.session instanceof ReadOnlySessionView) return entry.session.snapshot;
		const running = this.deps.runningSubagents.get(entry.session.sessionId);
		const manager = running ?? entry.session.sessionManager;
		const file = entry.session.sessionFile;
		return this.deps.sourceSnapshots.capture(entry, {
			sessionId: entry.session.sessionId,
			file: file && existsSync(file) ? file : undefined,
			branch: () => manager.getBranch(),
			entries: () => (running ? running.getBranch() : entry.session.sessionManager.getEntries()),
			readOnly: !!entry.readOnly && !running,
			loadedFrom: entry.session.sessionManager,
		});
	}

	/** 检视副本不会随运行实例更新；结束后的只读源按指纹复用一次纯解析。 */
	private sessionBranch(entry: RegisteredSession): Readonly<ReturnType<SessionManager["getBranch"]>> {
		if (!entry.readOnly || !entry.session.sessionFile) return entry.session.sessionManager.getBranch();
		return this.sourceSnapshot(entry).branch;
	}

	/**
	 * LAN 历史会话只读透视：活跃会话走 registry（同 getSessionMessages）；
	 * 未打开的会话纯解析文件（不开 SessionManager，零副作用零写盘）。不存在返回 null。
	 */
	async peekSessionMessages(sessionId: string, cwd?: string): Promise<SessionMessage[] | null> {
		if (this.deps.registry.get(sessionId)) return this.deps.getSessionMessages(sessionId);
		const file = await this.deps.findUnloadedSessionFile(sessionId, cwd);
		if (!file) return null;
		try {
			const content = await readFile(file, "utf8");
			return readSessionMessagesFromContent(content);
		} catch {
			return null;
		}
	}

	/**
	 * 读取会话当前 todo 列表：扫**会话分支**（`getBranch()` = 权威历史，含被压缩掉的部分）
	 * 找最后一条 todo 工具结果的 details。没有返回 []。
	 * 1.0.4 起**不能**再扫 `session.messages`：那是 `agent.state.messages` = 压缩后的请求投影，
	 * 压缩一发生 todo 工具结果就没了（旧实现靠 todo-reminder 注入的 custom message 兜底，
	 * 但那条只在 wire 上、不落 entry；现在 reminder 只服务模型上下文）。
	 */
	async getTodos(sessionId: string): Promise<TodoItem[]> {
		const entry = this.deps.requireSession(sessionId);
		return this.readTodos(entry);
	}
	private readTodos(entry: RegisteredSession): TodoItem[] {
		const branch = this.sessionBranch(entry);
		for (let i = branch.length - 1; i >= 0; i--) {
			const item = branch[i];
			if (item?.type !== "message") continue;
			const m = item.message as RawMessage;
			if (m.role === "toolResult" && m.toolName === TODO_TOOL_NAME && !m.isError) {
				const todos = extractTodos(m.details);
				if (todos) return todos;
			}
		}
		return [];
	}

	/** 导出会话内容（HTML/JSONL）；返回文件内容，由调用方保存 */
	async exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		const file = this.deps.requireSession(sessionId).session.sessionFile;
		return this.deps.fileOperations.run(file ? [file] : [], "export", () =>
			this.exportSessionUnlocked(sessionId, format),
		);
	}
	private async exportSessionUnlocked(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		const entry = this.deps.requireSession(sessionId),
			manager = entry.session.sessionManager;
		if (entry.session.sessionFile) await (await this.deps.archives()).assertOpen(entry.session.sessionFile);
		if (format === "jsonl") {
			const branch = await inlineSessionAssets(
				manager.getBranch(),
				manager.getSessionId(),
				this.deps.media,
				RUNTIME_MESSAGE_BYTES - 4096,
			);
			return this.checkedExport(
				`${[manager.getHeader(), ...branch].map((node) => JSON.stringify(node)).join("\n")}\n`,
			);
		}
		const directory = await mkdtemp(
			join(entry.readOnly ? dirname(entry.session.sessionFile) : manager.getSessionDir(), ".percho-export-"),
		);
		try {
			await privateDirectory(directory, true);
			const path = await entry.session.exportToHtml(join(directory, "session.html"));
			const html = await readFile(path, "utf8");
			const embedded =
				/(<script id="session-data" type="application\/json">)([A-Za-z0-9+/=]+)(<\/script>)/.exec(html);
			if (!embedded) throw new Error("Unsupported SDK HTML export format");
			const data = JSON.parse(Buffer.from(embedded[2] ?? "", "base64").toString("utf8"));
			if (!Array.isArray(data.entries)) throw new Error("SDK HTML session entries are unavailable");
			const entries = await inlineSessionAssets(
				data.entries as unknown[],
				manager.getSessionId(),
				this.deps.media,
				Math.floor(RUNTIME_MESSAGE_BYTES * 0.7),
			);
			data.perchoImageEntries = displayImageEntryIds(entries);
			data.entries = entries.map((item) => {
				const node = item as { type?: string; message?: unknown };
				if (node.type !== "message") return item;
				const projected = projectComposerMessage(node.message) as Record<string, unknown>;
				const { perchoInput: _input, ...message } = projected;
				return { ...node, message };
			});
			// 先await回填，再替换；绝不能向String.replace传async回调。
			const body = `${embedded[1]}${Buffer.from(JSON.stringify(data)).toString("base64")}${embedded[3]}`;
			const result = html.slice(0, embedded.index) + body + html.slice(embedded.index + embedded[0].length);
			return this.checkedExport(result);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
	private checkedExport(content: string): string {
		if (Buffer.byteLength(JSON.stringify(content), "utf8") + 4096 > RUNTIME_MESSAGE_BYTES)
			throw new Error(
				"Self-contained export exceeds the 64MiB transport budget; back up the full agent directory instead",
			);
		return content;
	}

	/**
	 * 在指定 assistant 消息处分叉：新会话文件以其为结尾（原文件与原会话都保留），
	 * 打开新会话并返回其 meta（调用方决定新开会话标签还是原位切换）。
	 * ref.entryId 精确定位；缺省时按 ref.text 从分支尾部向前匹配最近一条同文 assistant 消息
	 * （刚完成的流式消息还没有 entryId，走文本兜底）。
	 */
	async forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta> {
		const entry = this.deps.requireWritable(sessionId);
		if (entry.session.isStreaming || entry.session.isCompacting) {
			throw new Error("Cannot fork while the agent is running or context is compacting");
		}
		const sourceManager = entry.session.sessionManager;
		const targetId = resolveForkEntryId(sourceManager, ref);
		const file = sourceManager.getSessionFile();
		if (!file || !existsSync(file)) {
			throw new Error("This session has not been saved yet. Send a message first.");
		}
		const approved = this.deps.options.localSessionPaths?.resolveFile(file) ?? file;
		return this.deps.fileOperations.run([approved], "fork", async () => {
			await (await this.deps.archives()).assertOpen(approved);
			if (this.deps.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
			const newPath = await prepareMediaFork(
				sourceManager,
				approved,
				targetId,
				this.deps.media,
				join(dirname(this.deps.media.rootDirectory), "session-media-forks"),
				() => !this.deps.isStopping(),
			);
			const binding = await this.deps.getChannelHost().binding(sessionId);
			if (binding) {
				const forkId = await readSessionHeaderId(newPath);
				await this.deps.getChannelHost().bind(forkId, binding.root, binding.cwd);
			}
			log.info("fork session", sessionId, { targetId, newPath });
			return this.deps.openSession(newPath);
		});
	}

	/**
	 * 撤回一条用户消息：navigateTree 把会话 leaf 回退到该消息之前（被撤回内容在文件中
	 * 保留为侧枝，不删除），同时重建内存 LLM 上下文；随后追加 message-recalled custom entry
	 * （不进上下文、不进消息列表）把 leaf 移动持久化，避免重启后旧分支回来。
	 * 文本与图片从目标 entry 提取后返回，调用方放回输入框继续编辑。
	 *
	 * ❗ 纪律（1.0.4）：**任何直接改 SessionManager leaf 的路径**（branch/resetLeaf/navigateTree 之外的
	 * 手写回退）都必须在改完 leaf 后自己调 `session.refreshContext()`——navigateTree 内部末尾会刷，
	 * 绕过它就没别人刷，`session.messages`（= agent.state.messages，UI messageCount 与 compaction 判定都读它）
	 * 会停在旧值 = 幽灵消息。本文件只有下面的「悬挂用户消息」分支属于这类，新增请照此办理。
	 */
	async recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{ text: string; images: ImageInput[]; document?: ComposerDocument }> {
		const entry = this.deps.requireWritable(sessionId);
		if (entry.session.isStreaming || entry.session.isCompacting) {
			throw new Error("Cannot recall while the agent is running or context is compacting");
		}
		const sm = entry.session.sessionManager;
		const targetId = resolveRecallEntryId(sm, ref);
		const target = sm.getEntry(targetId) as Extract<SessionEntry, { type: "message" }>;
		const message = target.message as RawMessage;
		// 文本/图片从目标 entry 提取（navigateTree 只返回 editorText，图片会丢）
		const sourceText = blockText(message.content);
		const document = readComposerDocument(message);
		const invocation = parseExpandedSkillInvocation(sourceText);
		const text = document
			? composerDocumentText(document)
			: invocation
				? formatSkillCommand(invocation)
				: sourceText;
		const images = blockImages(message.content);
		if (sm.getLeafId() === targetId) {
			// 悬挂的用户消息（发出后无任何回复，entry 即当前 leaf）：navigateTree 视为 no-op，
			// 手动回退 leaf。
			// 1.0.4 起不要再手写 `agent.state.messages = sm.buildSessionContext().messages`：
			// 请求上下文由 SessionManager 投影在 prepareRequest 里逐次重建（SDK 内部 _refreshFinalizedContext 收尾）。
			if (target.parentId) sm.branch(target.parentId);
			else sm.resetLeaf();
			// 但这条分支绕过了 navigateTree 的收尾（navigateTree 末尾会 _refreshFinalizedContext），
			// 不刷新会让 session.messages（= agent.state.messages）停在撤回前：下一轮 prompt 的
			// compaction 判定（_findLastAssistantMessage）与 UI 的 messageCount 会读到幽灵消息。
			// 用官方公开原语刷新（与 navigateTree 内部同一件事）。
			entry.session.refreshContext();
		} else {
			const result = await entry.session.navigateTree(targetId);
			if (result.cancelled) throw new Error("Recall was cancelled by an extension");
		}
		// 持久化回退点：custom entry 不参与 LLM 上下文，只把 leaf 移动写进文件
		// （否则撤回只存在内存，重启后旧分支回来）
		sm.appendCustomEntry(RECALLED_MARKER_TYPE, { recalledEntryId: targetId });
		log.info("recall message", sessionId, { targetId });
		return { text, images, ...(document ? { document } : {}) };
	}
}
