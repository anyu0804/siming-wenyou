import { CACHE_WARMING_MODES, type CacheWarmingInfo, type CacheWarmingMode } from "../cache-warming";
import { input } from "../request-validation";
import type {
	ChannelWatchConfigInfo,
	PermissionAnswer,
	PermissionConfigInfo,
	PermissionMode,
	TrustAnswer,
} from "../session";
import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	ListProvidersOptions,
	LoginResult,
	ModelPrefs,
	ProviderInfo,
	ProviderTestResult,
	SubagentInfo,
	UpstreamModelsInput,
	UpstreamModelsResult,
} from "../settings";
import { ch } from "./channel";

/** 设置域：provider 设置 + 模型偏好 + 登录流程 + 权限/上下文/频道开关 + 信任应答 */
export const SETTINGS_CHANNELS = {
	/** 列出 provider（默认只走内置目录+本地缓存；forceNetwork 时联网拉最新模型目录，触发点 = 手动刷新 / 进入模型分类自动刷新） */
	listProviders: ch(
		"settings:listProviders",
		"environment",
		"read",
	)<{ options?: ListProvidersOptions }, ProviderInfo[]>({
		options: input.optional(input.object({ forceNetwork: input.optional(input.boolean) })),
	}),
	saveApiKey: ch(
		"settings:saveApiKey",
		"environment",
		"mutation",
	)<{ providerId: string; key: string }, void>({ providerId: input.id, key: input.text }),
	removeCredential: ch(
		"settings:removeCredential",
		"environment",
		"mutation",
	)<{ providerId: string }, void>({ providerId: input.id }),
	addCustomProvider: ch(
		"settings:addCustomProvider",
		"environment",
		"mutation",
	)<{ input: CustomProviderInput }, void>({ input: input.jsonObject<CustomProviderInput>() }),
	/** 更新自定义 provider（ID 不可改；apiKey 留空保持不变） */
	updateCustomProvider: ch(
		"settings:updateCustomProvider",
		"environment",
		"mutation",
	)<{ input: CustomProviderUpdateInput }, void>({ input: input.jsonObject<CustomProviderUpdateInput>() }),
	/** 从指定上游获取模型；凭证仅在所属执行环境解析和使用。 */
	listUpstreamModels: ch(
		"settings:listUpstreamModels",
		"environment",
		"read",
	)<UpstreamModelsInput, UpstreamModelsResult>({
		providerId: input.optional(input.id),
		baseUrl: input.text,
		api: input.text,
		apiKey: input.optional(input.text),
	}),
	removeCustomProvider: ch(
		"settings:removeCustomProvider",
		"environment",
		"mutation",
	)<{ providerId: string }, void>({ providerId: input.id }),
	/** 内置 provider 的可选 baseUrl 覆写（不写 models，共享官方模型列表）；baseUrl 空串 = 清除覆写回官方 */
	setProviderBaseUrl: ch(
		"settings:setProviderBaseUrl",
		"environment",
		"mutation",
	)<{ providerId: string; baseUrl: string; apiKey?: string }, void>({
		providerId: input.id,
		baseUrl: input.text,
		apiKey: input.optional(input.text),
	}),
	testProvider: ch(
		"settings:testProvider",
		"environment",
		"mutation",
	)<{ providerId: string; modelId?: string }, ProviderTestResult>({
		providerId: input.id,
		modelId: input.optional(input.id),
	}),
	/** 用户级模型偏好：隐藏模型 + 子代理模型/思考深度覆盖 + 执行器偏好 */
	getModelPrefs: ch("settings:getModelPrefs", "environment", "read")<void, ModelPrefs>(),
	/** 设置模型在选择器中的可见性；隐藏不影响已经选中的会话运行 */
	setModelHidden: ch(
		"settings:setModelHidden",
		"environment",
		"mutation",
	)<{ provider: string; modelId: string; hidden: boolean }, ModelPrefs>({
		provider: input.id,
		modelId: input.id,
		hidden: input.boolean,
	}),
	/** 批量设置指定 IDs 的可见性，不改变 provider 默认策略；一次写盘 */
	setModelsHidden: ch(
		"settings:setModelsHidden",
		"environment",
		"mutation",
	)<{ provider: string; modelIds: string[]; hidden: boolean }, ModelPrefs>({
		provider: input.id,
		modelIds: input.array(input.text),
		hidden: input.boolean,
	}),
	/** 设置全源默认可见性，清空该源具体 ID 隐藏/显示名单 */
	setProviderModelsHidden: ch(
		"settings:setProviderModelsHidden",
		"environment",
		"mutation",
	)<{ provider: string; hidden: boolean }, ModelPrefs>({ provider: input.id, hidden: input.boolean }),
	/** 为子代理指定 provider/model；null = 继承父会话模型 */
	setSubagentModel: ch(
		"settings:setSubagentModel",
		"environment",
		"mutation",
	)<{ agent: string; modelRef: string | null }, ModelPrefs>({
		agent: input.id,
		modelRef: input.nullable(input.text),
	}),
	/** 为子代理指定思考深度；null = 跟随 agent 定义（无定义时走 SDK 默认链） */
	setSubagentThinking: ch(
		"settings:setSubagentThinking",
		"environment",
		"mutation",
	)<{ agent: string; level: string | null }, ModelPrefs>({
		agent: input.id,
		level: input.nullable(input.text),
	}),
	/** 内置 subagent 执行器优先；新会话/恢复会话生效 */
	setSubagentPreferBuiltin: ch(
		"settings:setSubagentPreferBuiltin",
		"environment",
		"mutation",
	)<{ enabled: boolean }, ModelPrefs>({ enabled: input.boolean }),
	/** 文游战役默认运行档位："light"（默认，轻量省流） | "heavy"（重量全开） */
	setWenyouWeightMode: ch(
		"settings:setWenyouWeightMode",
		"environment",
		"mutation",
	)<{ mode: "light" | "heavy" }, ModelPrefs>({
		mode: input.oneOf("light", "heavy"),
	}),
	/** 只列内置与用户级 subagent（设置是全局配置，不绑定项目） */
	listSubagents: ch("settings:listSubagents", "environment", "read")<void, SubagentInfo[]>(),
	/** 启动 provider 交互登录（事件经 onProviderLoginEvent 推送，流程结束 resolve，取消不算错误） */
	startProviderLogin: ch(
		"settings:loginStart",
		"environment",
		"mutation",
	)<{ loginId: string; providerId: string }, LoginResult>({ loginId: input.id, providerId: input.id }),
	/** 取消进行中的登录流程（未知 loginId 静默忽略） */
	cancelProviderLogin: ch(
		"settings:loginCancel",
		"environment",
		"mutation",
	)<{ loginId: string }, void>({ loginId: input.id }),
	/** 应答登录过程中的输入/选择提示（promptId 已被外部取消时静默忽略） */
	respondProviderLogin: ch(
		"settings:loginRespond",
		"environment",
		"mutation",
	)<{ loginId: string; promptId: string; value: string }, void>({
		loginId: input.id,
		promptId: input.id,
		value: input.text,
	}),
	/** 权限请求应答（requestId 全局唯一，gate 遍历幂等） */
	respondPermission: ch(
		"permission:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: PermissionAnswer }, void>({
		requestId: input.id,
		answer: input.oneOf("allow", "deny", "allowAlways", "allowDir"),
	}),
	/** 读取权限门控配置（enabled=false = 手改 permissions.json 的隐藏逃生舱态，chip 禁用提示用） */
	getPermissionConfig: ch("permission:getConfig", "environment", "read")<void, PermissionConfigInfo>(),
	/** 读取会话权限模式（default 缺省；关 tab 重开后端已归零，renderer 对齐真值用） */
	getPermissionMode: ch(
		"permission:getMode",
		"environment",
		"read",
	)<{ sessionId: string }, PermissionMode>({ sessionId: input.id }),
	/** 设置会话权限模式（内存态即时生效、不落盘、重启归零） */
	setPermissionMode: ch(
		"permission:setMode",
		"environment",
		"mutation",
	)<{ sessionId: string; mode: PermissionMode }, void>({
		sessionId: input.id,
		mode: input.oneOf("default", "fullAccess"),
	}),
	/** channel-watch 跨会话频道唤醒开关 */
	getChannelWatchConfig: ch("channelWatch:getConfig", "environment", "read")<void, ChannelWatchConfigInfo>(),
	getCodemodeConfig: ch("codemode:getConfig", "environment", "read")<
		void,
		{ enabled: boolean; only: boolean }
	>(),
	setCodemodeOnly: ch(
		"codemode:setOnly",
		"environment",
		"mutation",
	)<{ only: boolean }, void>({ only: input.boolean }),
	getCacheWarming: ch("cacheWarming:get", "environment", "read")<void, CacheWarmingInfo>(),
	setCacheWarming: ch(
		"cacheWarming:set",
		"environment",
		"mutation",
	)<{ mode: CacheWarmingMode }, CacheWarmingInfo>({ mode: input.oneOf(...CACHE_WARMING_MODES) }),
	setCodemodeEnabled: ch(
		"codemode:setEnabled",
		"environment",
		"mutation",
	)<{ enabled: boolean }, void>({
		enabled: input.boolean,
	}),
	setChannelWatchEnabled: ch(
		"channelWatch:setEnabled",
		"environment",
		"mutation",
	)<{ enabled: boolean }, void>({ enabled: input.boolean }),
	/** 项目信任请求应答（选项下标） */
	respondTrust: ch(
		"trust:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: TrustAnswer }, void>({ requestId: input.id, answer: input.number }),
} as const;
