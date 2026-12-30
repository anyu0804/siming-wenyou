import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SessionMediaStore } from "../session/media-store";
import type { LocalSessionPaths } from "../storage/session-paths";

export interface PiBackendOptions {
	/** 可注入隔离媒体仓库，不改变SDK agentDir或正式用户配置。 */
	sessionMediaStore?: SessionMediaStore;
	/** Desktop-only imported session path compatibility, installed before any session opens. */
	localSessionPaths?: LocalSessionPaths;
	/** 远端仅为显式媒体维护批准agent会话根，不重定向普通open路径。 */
	maintenanceSessionRoot?: string;
	/** 默认工作目录（createSession 未指定时使用） */
	defaultCwd?: string;
	/** Independent remote host validates literal directories before new execution. */
	validateWorkspace?: boolean;
	/** 每会话工具白名单；缺省用 pi 默认（read/bash/edit/write） */
	tools?: string[];
	/** 额外自定义工具 */
	customTools?: ToolDefinition[];
	/** 是否启用权限确认门控（false 时 confirm 直接通过） */
	permissionGates?: boolean;
	/** 是否注册内置权限门控扩展（false 时逐工具规则不生效；用户换用自己的权限扩展时关闭）。permissionGates=false 时强制不注册 */
	permissionExtension?: boolean;
	/** 是否启用项目信任门控（false 时所有项目自动信任，项目资源直接加载；供无人值守场景用） */
	projectTrust?: boolean;
	/** 是否内置 webfetch 工具（默认 true）；传对象可配置 CIDR 放行 */
	webFetch?: boolean | { allowRanges?: string[] };
	/** 内置 subagent 优先于第三方 subagent 扩展（默认 true） */
	subagentPreferBuiltin?: boolean;
	/**
	 * 桌面端集成（Electron 专用；纯 CLI 环境不传）：
	 * appendSystemPrompt = 追加进每次会话系统提示词的段落（如「你运行在 Percho 桌面端，界面可被 UI 插件定制」）；
	 * additionalSkillPaths = 通用额外技能目录（所有项目均注入）；
	 * wenyouSkillPaths = 仅在文游战役工作区注入的随包技能目录（非文游工程目录不加载）。
	 */
	desktopIntegration?: {
		appendSystemPrompt: string[];
		additionalSkillPaths: string[];
		wenyouSkillPaths?: string[];
	};
	/**
	 * 打开外部链接（官方内置扩展用；桌面端传 `shell.openExternal`）：
	 * 目前是 MCP 的 OAuth 授权页（spec §4.2）。缺省 → 官方内置扩展自行回落到平台默认浏览器。
	 */
	openExternal?: (url: string) => void | Promise<void>;
}
