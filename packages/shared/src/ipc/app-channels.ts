import type { EnvironmentUiState } from "../environment-ui-state";
import { input } from "../request-validation";
import type { AppInfo, GitBranches, UiState } from "../session";
import type { SessionSwitchFixture, SessionSwitchProbe } from "../session-switch-diagnostics";
import type { StorageStartupAction, StorageStartupState } from "../storage-startup";
import type { UpdateDiagnosticsInfo } from "../update-diagnostics";
import { ch } from "./channel";

/** 应用域：窗口级功能（对话框/背景/更新/tabs/ui-state/git/外链等，多为非透传 handler） */
export const APP_CHANNELS = {
	getSessionSwitchFixtures: ch("app:sessionSwitchFixtures", "desktop", "read")<
		void,
		SessionSwitchFixture[]
	>(),
	beginSessionSwitchProbe: ch("app:beginSessionSwitchProbe", "desktop", "mutation")<void, void>(),
	finishSessionSwitchProbe: ch("app:finishSessionSwitchProbe", "desktop", "read")<void, SessionSwitchProbe>(),
	setTaskNotificationNavigationReady: ch("notifications:navigationReady", "desktop")<
		{ ready: boolean },
		void
	>(),
	setNotificationLanguage: ch("notifications:language", "desktop")<{ language: "zh" | "en" }, void>(),
	testTaskNotification: ch("notifications:test", "desktop")<
		void,
		import("../task-notifications").NotificationSendResult
	>(),
	showComposerEditMenu: ch("composer:editMenu", "desktop")<{ token: string; x: number; y: number }, void>(),
	cancelComposerEditMenu: ch("composer:cancelEditMenu", "desktop")<{ token: string }, void>(),
	validateProjectDirectory: ch(
		"project:validateDirectory",
		"environment",
		"read",
	)<{ path: string }, string>({ path: input.text }),
	/** 弹保存对话框并写文件；用户取消返回 null，成功返回写入路径 */
	saveFileDialog: ch("file:saveDialog", "desktop")<{ defaultName: string; content: string }, string | null>(),
	/** 目录选择对话框（取消返回 null） */
	pickDirectory: ch("project:pickDirectory", "desktop")<void, string | null>(),
	getGitBranch: ch(
		"project:getGitBranch",
		"environment",
		"read",
	)<{ cwd: string }, string | null>({ cwd: input.id }),
	listGitBranches: ch(
		"project:listGitBranches",
		"environment",
		"read",
	)<{ cwd: string }, GitBranches>({ cwd: input.id }),
	/** 切换分支；返回切换后的当前分支（失败抛错） */
	checkoutBranch: ch(
		"project:checkoutBranch",
		"environment",
		"mutation",
	)<{ cwd: string; branch: string }, string>({ cwd: input.id, branch: input.text }),
	/** 用系统浏览器打开链接（仅 http(s)，防 file:// 协议滥用） */
	openExternal: ch("app:openExternal", "desktop")<{ url: string }, void>(),
	/** 解析文件路径为绝对路径（相对/`~`/`file://`/带 `:行:列` 锚点均可；不存在抛错） */
	resolvePath: ch(
		"app:resolvePath",
		"environment",
		"read",
	)<{ target: string; cwd: string | null }, string>({ target: input.text, cwd: input.nullable(input.id) }),
	/** 用系统默认应用打开文件（路径解析同上；打开失败把系统报错抛给渲染端） */
	openPath: ch("app:openPath", "desktop")<
		{ target: string; cwd: string | null; source?: "chat" | "user" },
		void
	>(),
	/** 在系统文件管理器中显示该文件（macOS = 访达；路径解析同上） */
	revealPath: ch("app:revealPath", "desktop")<{ target: string; cwd: string | null }, void>(),
	/** 应用信息（版本/运行时版本/仓库地址，设置关于页用） */
	getAppInfo: ch("app:getInfo", "desktop")<void, AppInfo>(),
	/** 日常空间工作台目录（懒创建后返回；日常会话的固定 cwd） */
	getDailyDir: ch("app:getDailyDir", "environment", "read")<void, string>(),
	/** 读取持久化 UI 状态（上次使用的模型/思考级别/主题/背景；无数据返回 null） */
	loadEnvironmentUiState: ch("environmentUi:load", "desktop")<void, EnvironmentUiState | null>(),
	saveEnvironmentUiState: ch("environmentUi:save", "desktop")<{ state: EnvironmentUiState }, void>(),
	loadUiState: ch("uiState:load", "desktop")<void, UiState | null>(),
	/** 持久化 UI 状态（主进程合并写入 userData/ui-state.json，传补丁即可） */
	saveUiState: ch("uiState:save", "desktop")<{ state: Partial<UiState> }, void>(),
	/** 弹图选框选背景图并拷贝进 userData/backgrounds/；取消返回 null */
	pickBackgroundImage: ch("background:pick", "desktop")<void, string | null>(),
	/** 检查更新（纯检查：发现新版只提示不下载） */
	checkForUpdates: ch("update:check", "desktop")<void, void>(),
	/** 下载更新（已发现新版→下载；未发现→先检查）；仅用户显式点击触发 */
	downloadUpdate: ch("update:download", "desktop")<void, void>(),
	/** 重启并安装已下载的更新 */
	installUpdate: ch("update:install", "desktop")<void, void>(),
	/** 上一次安装交接是否已观察到目标版本启动（不推断安装器退出结果） */
	getUpdateDiagnostics: ch("update:diagnostics", "desktop")<void, UpdateDiagnosticsInfo>(),
	/** 用户选择路径后导出专用更新诊断；取消返回 null，不含会话/认证文件 */
	exportUpdateDiagnostics: ch("update:exportDiagnostics", "desktop")<void, string | null>(),
	/** 渲染端声明「退出确认由我接管」（App 挂载时置位）——未接管时 main 关窗直接放行 */
	setQuitGuard: ch("app:setQuitGuard", "desktop")<{ enabled: boolean }, void>(),
	/** 渲染端回执「退出确认窗已上屏」→ main 撤掉兑底计时（超时 = 渲染进程卡死，直接放行退出） */
	quitDialogShown: ch("app:quitDialogShown", "desktop")<void, void>(),
	/** 用户在退出确认弹窗点了「退出」→ main 置 quitting 后真退 */
	confirmQuit: ch("app:confirmQuit", "desktop")<void, void>(),
} as const;

/** 桌面存储启动与迁移 */
export const STORAGE_STARTUP_CHANNELS = {
	storageStartupGet: ch("storageStartup:get", "desktop")<void, StorageStartupState>(),
	storageStartupAct: ch(
		"storageStartup:act",
		"desktop",
	)<{ action: StorageStartupAction }, void>({
		action: input.oneOf("scan", "back", "copy", "empty", "adopt", "retry", "cancel", "exit"),
	}),
} as const;
