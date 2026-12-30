import type { ExtensionDialogRespond } from "../extension-dialog";
import { MCP_EXPOSURES, type McpConfigListResult, type McpMutationResult, type McpUpsertInput } from "../mcp";
import type {
	CatalogPackageType,
	CatalogSearchResult,
	ConfiguredPackageInfo,
	PackageUpdateInfo,
} from "../packages";
import { input } from "../request-validation";
import type { UiPluginInfo, UiPluginManifest, UiPluginsConfig } from "../ui-plugins";
import { ch } from "./channel";

/** 社区包域：pi.dev 目录搜索 + 安装/卸载 + 已配置清单 */
export const PACKAGES_CHANNELS = {
	/** 搜索 pi.dev 社区包目录（服务端模糊匹配，50 条/页） */
	searchCatalog: ch(
		"packages:searchCatalog",
		"environment",
		"read",
	)<{ query: string; type?: CatalogPackageType | ""; page?: number }, CatalogSearchResult>({
		query: input.text,
		type: input.optional(input.oneOf("extension", "skill", "prompt", "theme", "")),
		page: input.optional(input.number),
	}),
	/** 安装社区包（npm:<name>，用户级）；成功后热重载非流式活跃会话 */
	installPackage: ch(
		"packages:install",
		"environment",
		"mutation",
	)<{ name: string }, void>({ name: input.text }),
	/** 卸载已配置的包（按 source + scope 移除并持久化）；成功后热重载非流式活跃会话 */
	removePackage: ch(
		"packages:remove",
		"environment",
		"mutation",
	)<{ source: string; scope: "user" | "project"; sessionId?: string }, void>({
		source: input.text,
		scope: input.oneOf("user", "project"),
		sessionId: input.optional(input.id),
	}),
	/** 列出 settings.json 已配置的包（「已安装」态匹配用） */
	listConfiguredPackages: ch(
		"packages:listConfigured",
		"environment",
		"read",
	)<{ sessionId?: string }, ConfiguredPackageInfo[]>({ sessionId: input.optional(input.id) }),
	/** 只查 npm 最新版本，不重复读取本地安装清单。 */
	checkPackageUpdates: ch(
		"packages:checkUpdates",
		"environment",
		"read",
	)<{ names: string[] }, PackageUpdateInfo[]>({ names: input.array(input.text) }),
} as const;

/** MCP 域：配置只落盘，重启后生效；重连委托官方命令，状态走 mcp.servers:changed。 */
export const MCP_CHANNELS = {
	mcpLogin: ch(
		"mcp:login",
		"environment",
		"mutation",
	)<{ instanceId: string; name: string }, void>({
		instanceId: input.id,
		name: input.id,
	}),
	/** 读全局 + 项目级 mcp.json（项目级只在受信项目读，与官方 trust-manager 同款） */
	mcpConfigList: ch(
		"mcp:configList",
		"environment",
		"read",
	)<{ cwd?: string; instanceId?: string }, McpConfigListResult>({
		cwd: input.optional(input.id),
		instanceId: input.optional(input.id),
	}),
	/** 新增/编辑一个 server（新建默认写 exposure: "deferred"；新建文件时顶层写 autoEnableCodemode: false） */
	mcpConfigUpsert: ch(
		"mcp:configUpsert",
		"environment",
		"mutation",
	)<McpUpsertInput, McpMutationResult>({
		scope: input.oneOf("user", "project"),
		cwd: input.optional(input.id),
		name: input.id,
		command: input.optional(input.text),
		args: input.optional(input.array(input.text)),
		url: input.optional(input.text),
		description: input.optional(input.text),
		enabled: input.optional(input.boolean),
		exposure: input.optional(input.oneOf(...MCP_EXPOSURES)),
	}),
	mcpConfigImport: ch(
		"mcp:configImport",
		"environment",
		"mutation",
	)<{ json: string; cwd?: string }, McpMutationResult>({
		json: input.text,
		cwd: input.optional(input.id),
	}),
	/** 只重连所选运行实例中的服务器，不重读配置或重载会话。 */
	mcpReconnect: ch(
		"mcp:reconnect",
		"environment",
		"mutation",
	)<{ instanceId: string; name: string }, void>({
		instanceId: input.id,
		name: input.id,
	}),
	/** 删除一个 server（按 name + scope）；运行中的会话跳过重连并回报 */
	mcpConfigRemove: ch(
		"mcp:configRemove",
		"environment",
		"mutation",
	)<{ scope: "user" | "project"; cwd?: string; name: string }, McpMutationResult>({
		scope: input.oneOf("user", "project"),
		cwd: input.optional(input.id),
		name: input.text,
	}),
} as const;

/** 扩展对话框域：renderer 应答（请求/结算/通知为 main→renderer 单向事件，在 index.ts 转发） */
export const EXTENSION_DIALOG_CHANNELS = {
	/** 应答扩展对话框（宿主按 requestId 归属路由，未知 id 静默忽略） */
	respondExtensionDialog: ch(
		"extension-dialog:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: ExtensionDialogRespond }, void>({
		requestId: input.id,
		answer: input.union<ExtensionDialogRespond>(
			input.object({ value: input.text }),
			input.object({ confirmed: input.boolean }),
			input.object({ cancelled: input.oneOf(true) }),
		),
	}),
} as const;

/** UI 插件域：配置读写 / 列表 / 构建 / 代码读取 / 目录打开（参数校验在 handler 内） */
export const UI_PLUGINS_CHANNELS = {
	/** 读 UI 插件全局配置（总开关/启用信任表/槽位指派） */
	uiPluginsGetConfig: ch("uiPlugins:getConfig", "desktop")<void, UiPluginsConfig>(),
	/** 设 UI 插件全局总开关 */
	uiPluginsSetEnabled: ch("uiPlugins:setEnabled", "desktop")<{ enabled: boolean }, void>(),
	/** 列 UI 插件（含 enabled/trusted/buildError/invalidReason） */
	uiPluginsList: ch("uiPlugins:list", "desktop")<void, UiPluginInfo[]>(),
	/** 读插件构建产物（name 必须是扫描到的合法插件名，禁路径） */
	uiPluginsReadCode: ch("uiPlugins:readCode", "desktop")<
		{ name: string },
		{ manifest: UiPluginManifest; code: string } | { error: string }
	>(),
	/** 启用/停用单个插件（启用=信任，同步落盘） */
	uiPluginsSetPluginEnabled: ch("uiPlugins:setPluginEnabled", "desktop")<
		{ name: string; enabled: boolean },
		void
	>(),
	/** 槽位指派（pluginName=null 取消指派） */
	uiPluginsAssignSlot: ch("uiPlugins:assignSlot", "desktop")<
		{ slot: string; pluginName: string | null },
		void
	>(),
	/** 重新构建插件（构建失败返回错误信息，旧产物保留） */
	uiPluginsRebuild: ch("uiPlugins:rebuild", "desktop")<
		{ name: string },
		{ ok: true } | { ok: false; error: string }
	>(),
	/** 打开插件目录（不传 name 开根目录；shell.openPath） */
	uiPluginsOpenDir: ch("uiPlugins:openDir", "desktop")<{ name?: string }, void>(),
} as const;
