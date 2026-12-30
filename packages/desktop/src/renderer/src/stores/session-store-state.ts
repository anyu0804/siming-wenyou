import {
	type AvailableModel,
	type EnvironmentRef,
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	type PermissionMode,
	type SessionCloseIntent,
	type SessionMeta,
} from "@percho/shared";

/**
 * 新会话 draft（renderer 全局唯一编辑态，spec §5.1）：**不进 `sessions`、不落盘、不触后端**。
 * 整个 renderer 最多一份，`activeSessionId === null` 时它就是当前页面；首条消息 promotion 时
 * 用这份快照建真实会话（快照优先于全局「最近使用」值）。
 */
export interface NewSessionDraftConfig {
	/** Captured execution owner; optional only for legacy local fixtures during migration. */
	environment?: EnvironmentRef;
	/** 目标项目目录；null = 还没选（可进入新会话页，但发不出去） */
	cwd: string | null;
	/** 起步模型；null = 还没定（等模型列表加载或用户选择补上） */
	model: { provider: string; modelId: string } | null;
	thinkingLevel: string;
	permissionMode: PermissionMode;
	/** 模型是否已定（会话快照或用户选择）：false 时 loadModels 才用默认值补 */
	modelResolved: boolean;
	/** 思考档位是否已定。**与 modelResolved 分开**：只改过档位不得阻止模型补齐（反之亦然） */
	thinkingResolved: boolean;
	/**
	 * 内部代次（不给 UI 用）：同一份 draft 的每次字段编辑共享它，新建一份就是新代次。
	 * promotion 的 single-flight 按它隔离 —— D1 已消费、还在等权限 IPC 时用户又建了 D2，
	 * D2 必须另发一次 createSession，不能复用 D1 的 Promise（否则 D2 的消息会发进 D1 的会话）。
	 */
	generation: number;
}

/**
 * `openFromHistory` 的结果：`ok:false` = 请求失败（已 toast）或被关闭forget作废（静默）；`latest:false` = 会话确实开了，
 * 但用户在等待期间又导航了 —— 调用方只能落数据，不得抢焦点/`activeFile`。
 *
 * `token` = 本次导航领的激活序号：调用方在**提交副作用前**可以再核对一次「还是不是最新意图」
 * （spec D4：关系提交不能只看 activeSessionId —— 同一个子会话被再点一次也是更新的意图）。
 */
export type OpenFromHistoryResult =
	| { ok: false }
	| { ok: true; latest: boolean; meta: SessionMeta; token: number };

/** 会话列表/导航/当前会话状态（**v10 起不再持久化「打开列表」**：重启只由工作区恢复链按需加载 activeFile 一条） */
export interface SessionsStore {
	sessions: SessionMeta[];
	activeSessionId: string | null;
	cwd: string | null;
	models: AvailableModel[];
	modelsByEnvironment: Record<string, AvailableModel[]>;
	/** 全局唯一的新会话 draft；null = 当前已有真实会话（或还没初始化） */
	newSessionDraft: NewSessionDraftConfig | null;
	/** 上次使用的模型/思考深度（新会话与 draft 起步跟随；持久化 ui-state.json，语义 = 跟随最近选择，非独立默认设置） */
	lastUsedModel: { provider: string; modelId: string } | null;
	lastUsedThinkingLevel: string;
	/** 项目信任决策完成计数：ensureProjectTrust 应答后 +1，驱动 draft 斜杠菜单按新决策重拉 */
	trustVersion: number;
	/** 按会话权限模式（缺 key = default）；draft 的档位在 `newSessionDraft.permissionMode` 里，不占本表 */
	permissionModes: Record<string, PermissionMode>;
	/**
	 * 最近使用时刻（毫秒，内存策略 LRU 打点）：打开/新建/切走时更新，卸载/关闭时删表项。
	 * 只活在本次进程（不落盘）：重启后一个会话都没打开，本来也没有 LRU 可言。
	 */
	lastUsedAt: Record<string, number>;
	/**
	 * promotion：把当前 draft 变成真实会话（首条消息/斜杠命令触发）。返回新会话 id；
	 * 没 draft / draft 无 cwd → null（调用方据此中止发送）；失败也返回 null 但**保留 draft**（可重试）。
	 * **调用方必须用返回值定位新会话**，不能读 `activeSessionId`：创建是异步的，
	 * 期间用户可能已切走（latest-wins 下新会话可能不抢焦点），读 active 会拿到别人的 id。
	 */
	createSession: () => Promise<string | null>;
	/**
	 * 激活新会话页（顶栏「＋」/ 启动初始化）。当前有真实会话时以它的项目/模型/思考/权限为起点；
	 * 已经在 draft 页时只激活、不覆盖用户选过的配置（`cwd` 参数只给未选项目的启动 draft 补起点）。
	 */
	activateNewSessionDraft: (cwd?: string) => void;
	/**
	 * 从项目行进入新会话：仍复用全局唯一 draft，但明确把它改投到指定 cwd。
	 * 与无参数入口不同，这里 cwd 是用户显式选择，必须覆盖已有 draft 的项目。
	 */
	activateNewSessionDraftForCwd: (cwd: string, environment?: EnvironmentRef) => void;
	/** 设置新会话的目标项目目录（项目选择器）；draft 没有就一直只记全局默认 */
	setDraftCwd: (cwd: string, environment?: EnvironmentRef) => void;
	/** draft 的权限档位（纯 renderer，promotion 时才应用到后端会话） */
	setDraftPermissionMode: (mode: PermissionMode) => void;
	switchSession: (sessionId: string) => void;
	closeSession: (sessionId: string, intent?: SessionCloseIntent) => Promise<{ closed: boolean }>;
	forgetArchivedSession: (sessionId: string, navigate: boolean) => void;
	/** 自动卸载（内存策略专用，见实现处注释）；传 intent="gc" 让后端区分自动 GC 与用户意图 */
	unloadSession: (sessionId: string) => Promise<{ closed: boolean }>;
	openFromHistory: (
		filePath: string,
		canActivate?: (meta: SessionMeta) => boolean,
	) => Promise<OpenFromHistoryResult>;
	/** 子代理检视打开（spec D4）：捕获父目标 + 只在最新导航意图下建立返回关系 */
	openSubagentSession: (filePath: string) => Promise<OpenFromHistoryResult>;
	/** 从子代理检视页回到父会话（父仍加载则切，已卸载则按文件重开） */
	returnToParent: (childSessionId: string) => Promise<boolean>;
	/** 在指定 assistant 消息处分叉：新会话以新 tab 打开并切换过去（原会话保留原样）；成功返回新 sessionId */
	forkSession: (ref: { entryId?: string; text?: string }) => Promise<string | undefined>;
	/** 撤回一条用户消息：会话回退到该消息之前，文本/图片放回输入框草稿继续编辑 */
	recallMessage: (ref: { entryId?: string; text?: string; timestamp?: number }) => Promise<void>;
	/** 自动命名等事件带来的标题变更 */
	updateSessionName: (sessionId: string, name: string | undefined) => void;
	pickDirectory: () => Promise<void>;
	loadModels: (environment?: EnvironmentRef) => Promise<void>;
	setCurrentModel: (provider: string, modelId: string) => Promise<void>;
	setThinkingLevel: (level: string) => Promise<void>;
	/** 切换会话权限模式（真实会话乐观更新 + 失败回滚 + toast；draft 走 setDraftPermissionMode） */
	setSessionPermissionMode: (sessionId: string, mode: PermissionMode) => Promise<void>;
}

/** Action slices always commit through the host so cwd follows the final active session or draft. */
export interface SessionActionContext {
	get: () => SessionsStore;
	set: (patch: Partial<SessionsStore> | ((state: SessionsStore) => Partial<SessionsStore>)) => void;
}

export function currentEnvironment(
	state: Pick<SessionsStore, "activeSessionId" | "newSessionDraft">,
): EnvironmentRef {
	return state.activeSessionId
		? environmentEntityRef(state.activeSessionId).environment
		: (state.newSessionDraft?.environment ?? LOCAL_ENVIRONMENT);
}

/**
 * 权限模式 map 变异 helper（D4）：default = 删 key 的「缺 key = default」语义单点化，
 * 应用/乐观写入/回滚/会话销毁四处共用。
 */
export function withPermissionMode(
	map: Record<string, PermissionMode>,
	sessionId: string,
	mode: PermissionMode,
): Record<string, PermissionMode> {
	const next = { ...map };
	if (mode === "default") delete next[sessionId];
	else next[sessionId] = mode;
	return next;
}
