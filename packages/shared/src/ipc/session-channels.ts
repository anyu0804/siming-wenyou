import type { ChannelSubscriptionsSnapshot } from "../channel-subscriptions";
import type { ComposerDocument } from "../composer-document";
import { input } from "../request-validation";
import type {
	AvailableModel,
	ContextUsageInfo,
	CreateSessionOptions,
	ImageInput,
	LoadedResources,
	LoadedSessionSummary,
	PendingInteractions,
	QueuedMessages,
	QuotaInfo,
	SessionBaseline,
	SessionCloseIntent,
	SessionHistoryPage,
	SessionMessage,
	SessionMeta,
	SessionNavigation,
	SessionStats,
	SlashCommandInfo,
} from "../session";
import type { SessionMediaJob, SessionMediaTransaction } from "../session-media-maintenance";
import type { TodoItem } from "../todo";
import { ch } from "./channel";

/** 会话域：生命周期/提示/导出/fork/撤回 + 模型列表 */
export const SESSION_CHANNELS = {
	/** 建会话（cwd 必选；模型/思考级别可选，缺省用全局默认） */
	createSession: ch(
		"session:create",
		"environment",
		"mutation",
	)<{ options: CreateSessionOptions }, SessionMeta>({
		options: input.object({
			cwd: input.id,
			provider: input.optional(input.id),
			modelId: input.optional(input.id),
			thinkingLevel: input.optional(input.text),
		}),
	}),
	/** 列当前目录历史会话（排除活跃） */
	listSessions: ch(
		"session:list",
		"environment",
		"read",
	)<{ cwd?: string }, SessionMeta[]>({ cwd: input.optional(input.id) }),
	/** opencode-go 套餐额度（全局；无 key/无订阅 null） */
	getQuota: ch("session:getQuota", "environment", "read")<void, QuotaInfo | null>(),
	/** 设置当前会话模型（同步 SDK；失败 renderer 回滚） */
	setModel: ch(
		"session:setModel",
		"environment",
		"mutation",
	)<{ sessionId: string; provider: string; modelId: string }, void>({
		sessionId: input.id,
		provider: input.id,
		modelId: input.id,
	}),
	/** 跨全部项目目录枚举历史会话（项目管理页用，含活跃） */
	listAllSessions: ch("session:listAll", "environment", "read")<void, SessionMeta[]>(),
	previewSessionProjectDeletion: ch(
		"session:projectDeletePreview",
		"environment",
		"read",
	)<{ cwd: string }, import("../session-catalog").SessionProjectDeletionPreview>({ cwd: input.id }),
	deleteSessionProject: ch(
		"session:projectDelete",
		"environment",
		"mutation",
	)<{ cwd: string; token: string }, import("../session-catalog").SessionProjectDeletionResult>({
		cwd: input.id,
		token: input.id,
	}),
	querySessionProjects: ch("session:catalogProjects", "environment", "read")<
		void,
		import("../session-catalog").SessionCatalogProjects
	>(),
	querySessionCatalog: ch(
		"session:catalogQuery",
		"environment",
		"read",
	)<
		{ query: import("../session-catalog").SessionCatalogQuery },
		import("../session-catalog").SessionCatalogPage
	>({
		query: input.object({
			cwd: input.optional(input.id),
			search: input.optional(input.text),
			archived: input.optional(input.boolean),
			sort: input.optional(input.oneOf("archived", "modified", "created", "name")),
			limit: input.optional(input.number),
			cursor: input.optional(input.id),
			refresh: input.optional(input.boolean),
		}),
	}),
	verifySessionCatalog: ch(
		"session:catalogVerify",
		"environment",
		"read",
	)<
		{ references: import("../session-catalog").SessionCatalogReference[] },
		import("../session-catalog").SessionCatalogVerification[]
	>({
		references: input.array(
			input.object({ sessionId: input.optional(input.id), sessionFile: input.optional(input.id) }),
		),
	}),
	archiveSession: ch(
		"session:archive",
		"environment",
		"mutation",
	)<import("../session-catalog").SessionArchiveInput, import("../session-catalog").SessionArchiveResult>({
		sessionId: input.id,
		sessionFile: input.id,
		expectedRevision: input.nonNegativeInt,
	}),
	unarchiveSession: ch(
		"session:unarchive",
		"environment",
		"mutation",
	)<import("../session-catalog").SessionArchiveInput, import("../session-catalog").SessionArchiveResult>({
		sessionId: input.id,
		sessionFile: input.id,
		expectedRevision: input.nonNegativeInt,
	}),
	openSession: ch(
		"session:open",
		"environment",
		"mutation",
	)<{ filePath: string }, SessionMeta>({ filePath: input.id }),
	// closed=false = 后端拒绝（agent 正在跑/等审批，见 PiBackend.closeSession 的 isStreaming 守卫；
	// intent:"gc" 且有频道订阅时也拒绝，见 channel-watch retention）；
	// 没有该会话（已关/从未打开）也算 closed=true（幂等「它就是没在跑」）
	closeSession: ch(
		"session:close",
		"environment",
		"mutation",
	)<{ sessionId: string; intent?: SessionCloseIntent }, { closed: boolean }>({
		sessionId: input.id,
		intent: input.optional(input.oneOf("user", "gc")),
	}),
	/** 删除会话（含磁盘 jsonl 文件，不可恢复） */
	deleteSession: ch(
		"session:delete",
		"environment",
		"mutation",
	)<{ sessionId: string; sessionFile?: string }, void>({
		sessionId: input.id,
		sessionFile: input.optional(input.text),
	}),
	/** 发送消息；images 为随消息附带的图片（base64） */
	prompt: ch(
		"session:prompt",
		"environment",
		"mutation",
	)<{ sessionId: string; text: string; images?: ImageInput[]; document?: ComposerDocument }, void>({
		sessionId: input.id,
		text: input.text,
		images: input.optional(input.array(input.object({ data: input.text, mimeType: input.text }))),
		document: input.optional(input.jsonObject<ComposerDocument>()),
	}),
	/** 仅重试当前末端模型失败，不新增用户消息；受理即返回，执行结果走事件流。 */
	retryLastFailedTurn: ch(
		"session:retryLastFailedTurn",
		"environment",
		"mutation",
	)<{ sessionId: string; ref: { timestamp: number; entryId: string } }, void>({
		sessionId: input.id,
		ref: input.object({ timestamp: input.number, entryId: input.text }),
	}),
	abort: ch("session:abort", "environment", "mutation")<{ sessionId: string }, void>({ sessionId: input.id }),
	setThinkingLevel: ch(
		"session:setThinkingLevel",
		"environment",
		"mutation",
	)<{ sessionId: string; level: string }, void>({ sessionId: input.id, level: input.text }),
	/** 读取会话历史消息（打开历史会话时回放） */
	getPendingInteractions: ch("session:getPendingInteractions", "environment", "read")<
		void,
		PendingInteractions
	>(),
	getLoadedSessions: ch("session:getLoaded", "environment", "read")<void, LoadedSessionSummary[]>(),
	/** 仅当前检视的子代理转发详细事件；省略 ID 停止观察，不停止运行。 */
	setViewedSubagent: ch(
		"session:setViewedSubagent",
		"environment",
		"mutation",
	)<{ sessionId?: string }, void>({ sessionId: input.optional(input.id) }),
	getSessionBaseline: ch(
		"session:getBaseline",
		"environment",
		"read",
	)<{ sessionId: string; imageMode?: "references"; historyTurns?: number }, SessionBaseline>({
		sessionId: input.id,
		imageMode: input.optional(input.oneOf("references")),
		historyTurns: input.optional(input.number),
	}),

	getSessionMessages: ch(
		"session:getMessages",
		"environment",
		"read",
	)<{ sessionId: string; imageMode?: "references" }, SessionMessage[]>({
		sessionId: input.id,
		imageMode: input.optional(input.oneOf("references")),
	}),
	getSessionHistoryPage: ch(
		"session:historyPage",
		"environment",
		"read",
	)<{ sessionId: string; cursor: string }, SessionHistoryPage>({ sessionId: input.id, cursor: input.id }),
	getSessionNavigation: ch(
		"session:navigation",
		"environment",
		"read",
	)<{ sessionId: string }, SessionNavigation>({ sessionId: input.id }),
	startSessionMediaCompaction: ch(
		"session:mediaCompact",
		"environment",
		"mutation",
	)<{ sessionFile: string; requestId: string; expectedHash: string; confirmed: boolean }, SessionMediaJob>({
		sessionFile: input.text,
		requestId: input.id,
		expectedHash: input.id,
		confirmed: input.boolean,
	}),
	startSessionMediaRestore: ch(
		"session:mediaRestore",
		"environment",
		"mutation",
	)<{ requestId: string; compactionRequestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		compactionRequestId: input.id,
		confirmed: input.boolean,
	}),
	resumeSessionMediaJob: ch(
		"session:mediaResume",
		"environment",
		"mutation",
	)<{ requestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		confirmed: input.boolean,
	}),
	abandonSessionMediaJob: ch(
		"session:mediaAbandon",
		"environment",
		"mutation",
	)<{ requestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		confirmed: input.boolean,
	}),
	getSessionMediaTransaction: ch(
		"session:mediaTransaction",
		"environment",
		"read",
	)<{ requestId: string }, SessionMediaTransaction | null>({ requestId: input.id }),
	getSessionMediaMaintenance: ch(
		"session:mediaMaintenance",
		"environment",
		"read",
	)<{ sessionFile: string }, SessionMediaTransaction | null>({ sessionFile: input.text }),
	startSessionMediaPreview: ch(
		"session:mediaPreview",
		"environment",
		"read",
	)<{ sessionFile: string }, SessionMediaJob>({ sessionFile: input.text }),
	getSessionMediaJob: ch(
		"session:mediaJob",
		"environment",
		"read",
	)<{ jobId: string }, SessionMediaJob>({ jobId: input.id }),
	cancelSessionMediaJob: ch(
		"session:mediaJobCancel",
		"environment",
		"mutation",
	)<{ jobId: string }, SessionMediaJob>({ jobId: input.id }),
	getSessionImage: ch(
		"session:getImage",
		"environment",
		"read",
	)<{ sessionId: string; imageId: string; revision: string }, ImageInput & { byteLength: number }>({
		sessionId: input.id,
		imageId: input.id,
		revision: input.id,
	}),
	/** 首份完整历史已落到 renderer；解除启动期频道唤醒屏障 */
	markSessionHistoryReady: ch(
		"session:historyReady",
		"environment",
		"mutation",
	)<{ sessionId: string; hydrationToken: string }, void>({ sessionId: input.id, hydrationToken: input.id }),
	/** 读取会话当前 todo 列表（无则空数组） */
	getTodos: ch(
		"session:getTodos",
		"environment",
		"read",
	)<{ sessionId: string }, TodoItem[]>({ sessionId: input.id }),
	compact: ch(
		"session:compact",
		"environment",
		"mutation",
	)<{ sessionId: string; customInstructions?: string }, void>({
		sessionId: input.id,
		customInstructions: input.optional(input.text),
	}),
	getStats: ch(
		"session:stats",
		"environment",
		"read",
	)<{ sessionId: string }, SessionStats>({ sessionId: input.id }),
	/** 当前模型上下文使用（无会话或未知时返回 null） */
	getContextUsage: ch(
		"session:getContextUsage",
		"environment",
		"read",
	)<{ sessionId: string }, ContextUsageInfo | null>({ sessionId: input.id }),
	/** 清空运行中排队的消息，返回被清内容（还原草稿用） */
	clearQueue: ch(
		"session:clearQueue",
		"environment",
		"mutation",
	)<{ sessionId: string }, QueuedMessages>({ sessionId: input.id }),
	getFollowUpMessages: ch(
		"session:getFollowUpMessages",
		"environment",
		"read",
	)<{ sessionId: string }, string[]>({ sessionId: input.id }),
	listSlashCommands: ch(
		"session:listSlashCommands",
		"environment",
		"read",
	)<{ sessionId: string }, SlashCommandInfo[]>({ sessionId: input.id }),
	/** 无会话斜杠命令列表（draft 新会话按 cwd 拉取；信任未决不弹窗，只含用户级资源） */
	listSlashCommandsForCwd: ch(
		"session:listSlashCommandsForCwd",
		"environment",
		"read",
	)<{ cwd?: string }, SlashCommandInfo[]>({ cwd: input.optional(input.id) }),
	/** 改会话名；历史会话走离线写会话文件，`cwd` 用于精确定位文件（见 PiBackend.setSessionName） */
	setSessionName: ch(
		"session:setName",
		"environment",
		"mutation",
	)<{ sessionId: string; name: string; cwd?: string }, void>({
		sessionId: input.id,
		name: input.text,
		cwd: input.optional(input.id),
	}),
	exportSession: ch(
		"session:export",
		"environment",
		"read",
	)<{ sessionId: string; format: "html" | "jsonl" }, string>({
		sessionId: input.id,
		format: input.oneOf("html", "jsonl"),
	}),
	/** fork：以 ref 定位分支点新建会话 */
	forkSession: ch(
		"session:fork",
		"environment",
		"mutation",
	)<{ sessionId: string; ref: { entryId?: string; text?: string } }, SessionMeta>({
		sessionId: input.id,
		ref: input.object({ entryId: input.optional(input.text), text: input.optional(input.text) }),
	}),
	/** 撤回用户消息（回退到该消息之前，内容放回输入框） */
	recallMessage: ch(
		"session:recall",
		"environment",
		"mutation",
	)<
		{ sessionId: string; ref: { entryId?: string; text?: string; timestamp?: number } },
		{ text: string; images: ImageInput[]; document?: ComposerDocument }
	>({
		sessionId: input.id,
		ref: input.object({
			entryId: input.optional(input.text),
			text: input.optional(input.text),
			timestamp: input.optional(input.number),
		}),
	}),
	/** 读取会话已加载的资源（skills/扩展；设置页展示用） */
	getLoadedResources: ch(
		"session:getLoadedResources",
		"environment",
		"read",
	)<{ sessionId: string }, LoadedResources>({ sessionId: input.id }),
	/**
	 * 有有效频道订阅的**已加载**会话 ID（renderer 内存策略保护用；顺序不构成契约）。
	 * 会话被卸载/关闭后不再返回（backend 快照同步清理）。
	 */
	getChannelSubscriptionSessionIds: ch("session:getChannelSubscriptionSessionIds", "environment", "read")<
		void,
		string[]
	>(),
	/**
	 * 单会话的频道订阅快照（spec D1）。与上面的 GC 查询**语义不同**：这里不按 registry 过滤 ——
	 * 扩展可能早于 registry.add 上报，过滤会让「刚打开就有订阅」的会话查到空集（胶囊闪一下才出现）。
	 */
	getChannelSubscriptions: ch(
		"session:getChannelSubscriptions",
		"environment",
		"read",
	)<{ sessionId: string }, ChannelSubscriptionsSnapshot>({ sessionId: input.id }),
	/** 可用模型列表（providers × models，含 authed/thinkingLevels/imageInput 元数据） */
	listModels: ch("models:list", "environment", "read")<void, AvailableModel[]>(),
	/** @ 补全数据源：项目文件相对路径列表（目录带尾 /） */
	listProjectFiles: ch(
		"project:listFiles",
		"environment",
		"read",
	)<{ cwd?: string }, string[]>({ cwd: input.optional(input.id) }),
	/** 项目信任前置决策（添加项目/切换 draft cwd 时调用，未决则弹窗） */
	ensureProjectTrust: ch(
		"project:ensureTrust",
		"environment",
		"mutation",
	)<{ cwd: string }, boolean>({ cwd: input.id }),
} as const;
