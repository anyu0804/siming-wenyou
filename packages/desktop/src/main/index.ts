import "./pi-package-dir";
import "./dev-agent-dir";
import "./fix-path";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger, initLogging, localSessionPaths, PiBackend } from "@percho/backend";
import { WENYOU_ASSET_PROTOCOL, WENYOU_SANDBOX_PROTOCOL } from "@percho/shared";
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, protocol, screen, shell } from "electron";
import { releaseChannel } from "./app-identity";
import { backgroundsDir } from "./background";
import { registerIpc } from "./ipc";
import { DesktopLanService, loadLanIcon } from "./lan-service";
import { acquireSingleInstanceGuard, installMainProcessErrorGuard } from "./process-error-guard";
import { remoteConnectionManager } from "./remote-connection";
import { attachRendererWatchdog } from "./renderer-watchdog";
import { prepareLocalStorage } from "./storage-startup";
import { loadUiState } from "./ui-state";
import { initUpdater, scheduleAutoUpdateCheck } from "./updater";
import {
	registerWenyouAssetProtocolHandler,
	registerWenyouSandboxProtocolHandler,
	wenyouNtqqAssetsDir,
	wenyouSkillsDir,
} from "./wenyou-protocol";
import { applyChromeTheme, createWindow, markQuitting, resolveTheme, setInitialWindowZoom } from "./window";
import { sanitizeWindowBounds } from "./window-bounds";

const log = createLogger("main");
let backend: PiBackend | undefined;
let lanService: DesktopLanService | undefined;

// 启动第一时间安装全局异常与原生 ErrorBox 弹窗守卫，阻止主进程异常演变为模态弹窗风暴
installMainProcessErrorGuard({ dialog, process, log });

// 在 app.whenReady() 之前申请单实例锁：同 userData 二次拉起直接退出且不触碰窗口与存储目录
const hasSingleInstanceLock = acquireSingleInstanceGuard({
	app,
	getWindows: () => BrowserWindow.getAllWindows(),
	log,
	onBeforeExit: markQuitting,
});

/**
 * 追加进每次会话系统提示词的桌面端段落（纯静态文本，100% 命中 Prefix Cache）：
 * 精炼整合「司命」角色、右侧动态画布与文游核心工作准则，避免每轮动态重复注入。
 */
const WENYOU_DESKTOP_PROMPT: string[] = [
	"你是「司命」，运行在司命独立文游桌面端中的文游推演 Agent，右侧实时联动「文游动态画布」（局势书与 sourceId 原文核查 / 国策 .docx 书案 / 高清地图双屏比对与沙盘 / 设定与编年史 / 全局搜索）。",
	"文游核心准则：1) 汇报局势或整理档案前，先调 wenyou_pull_qq 与 wenyou_read_memory，严格区分 GM 裁定事实（gm_fact）、单方宣传（propaganda）、内阁未定案方案（[未定案草案]）与玩家场外水群（player_ooc），关键论断必附 [sourceId] 溯源，疑点用 wenyou_lookup_source 回查原话与上下文，定稿后调 wenyou_publish_briefing 落盘并推进游标；2) 起草正式国策或奏疏，调 wenyou_write_policy_docx 输出思源宋体自然段 .docx 与 Markdown 存档；3) 生成或维护世界观时，先调 wenyou_world_state 将纪年/多历法、公开时钟、各国与领袖硬数值及禁用概念约束沉淀至 world-state.json 单一真相源，所有财政/兵力/健康/影响力等四则与公式结算一律走 wenyou_world_state(settle) 避免心算，维护 01-设定与国力实册/ 与 04-编年史与条约/ 后调 wenyou_lint_world 跑一遍 0-Token 一致性体检；4) 凡涉及地理方位、城邦归属、海港、邻国接壤、里程或战报疆域变动，先调 wenyou_inspect_map 核对快照再下结论，需要直观展示地图或沙盘时调 wenyou_open_maps。",
];

/** renderer 加载自定义背景图的协议（pi-bg://background/<文件名>，只读 userData/backgrounds/） */
const BG_PROTOCOL = "pi-bg";

if (hasSingleInstanceLock) {
	protocol.registerSchemesAsPrivileged([
		{ scheme: BG_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
		{
			scheme: WENYOU_ASSET_PROTOCOL,
			privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
		},
		{
			scheme: WENYOU_SANDBOX_PROTOCOL,
			privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
		},
	]);

	// Windows/Linux 不显示默认应用菜单（File/Edit/...）；macOS 菜单在系统菜单栏且承担复制粘贴等快捷键，保留
	if (process.platform !== "darwin") Menu.setApplicationMenu(null);
	// 系统深浅色变化（或用户切换主题导致 themeSource 变更）→ 同步窗口底色与 Windows 窗口按钮覆盖层
	nativeTheme.on("updated", () => applyChromeTheme(nativeTheme.themeSource));

	app.whenReady().then(async () => {
		// 必须早于 prepareLocalStorage 创建窗口：先初始化文件日志并挂载渲染进程看护，
		// 避免主窗口 webContents 漏绑 console-message / render-process-gone 导致渲染错误从不落盘。
		initLogging(join(app.getPath("userData"), "logs"));
		attachRendererWatchdog(() => backend);

		// 必须早于 prepareLocalStorage：它会创建并加载首个文档，后补 handler 对该文档不生效。
		// 自定义背景图协议：pi-bg://background/<文件名> → userData/backgrounds/<文件名>（文件名白名单防路径穿越）
		protocol.handle(BG_PROTOCOL, (request) => {
			let name: string;
			try {
				name = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "");
			} catch {
				return new Response("invalid background url", { status: 400 });
			}
			if (!name || name === "." || name === ".." || !/^[\w.-]+$/.test(name)) {
				return new Response("invalid background name", { status: 400 });
			}
			return net.fetch(pathToFileURL(join(backgroundsDir(), name)).toString());
		});
		// 文游工作区高清地图/静态图集只读流式协议（realpath 沙箱校验，禁 private/ 与 .wenyou/）
		registerWenyouAssetProtocolHandler();
		// 文游内置 Pixi 互动沙盘特权静态协议（免双开直载 resources/pixi-sandbox）
		registerWenyouSandboxProtocolHandler();

		if (releaseChannel === "dev") app.dock?.setIcon(join(__dirname, "../../build/icon-dev.png"));
		const uiState = await loadUiState();
		setInitialWindowZoom(uiState?.windowZoomFactor ?? 1);
		nativeTheme.themeSource = uiState?.theme ?? "system";
		const initialBounds = sanitizeWindowBounds(
			uiState?.windowBounds ?? null,
			screen.getAllDisplays().map((display) => display.workArea),
		);
		const storage = await prepareLocalStorage(resolveTheme(uiState?.theme), initialBounds);
		try {
			log.info("app ready", { version: app.getVersion(), userData: app.getPath("userData") });
			if (!process.env.WENYOU_NTQQ_ASSETS_DIR) {
				process.env.WENYOU_NTQQ_ASSETS_DIR = wenyouNtqqAssetsDir();
			}

			backend = new PiBackend({
				localSessionPaths: localSessionPaths(storage.record, storage.selection.legacyRoots),
				// 桌面端集成：文游随包技能与系统提示词段落
				// MCP OAuth 授权页交给系统浏览器（官方内置 mcp 扩展用；缺省则扩展自行回落到平台默认浏览器）
				openExternal: (url) => shell.openExternal(url),
				desktopIntegration: {
					appendSystemPrompt: WENYOU_DESKTOP_PROMPT,
					additionalSkillPaths: [],
					wenyouSkillPaths: [wenyouSkillsDir()],
				},
			});
			await backend.init();

			// 跨设备互联：服务默认关闭（配置里 enabled 会被复位为 false），需用户在设置页手动开启
			lanService = new DesktopLanService({
				backend,
				userDataDir: app.getPath("userData"),
				iconPng: await loadLanIcon(
					app.isPackaged ? join(process.resourcesPath, "icon.png") : join(__dirname, "../../build/icon.png"),
				),
			});
			await lanService.initialize();

			registerIpc(backend, lanService);
			await initUpdater();
			scheduleAutoUpdateCheck();
			storage.launchWorkbench();

			app.on("activate", () => {
				const [win] = BrowserWindow.getAllWindows();
				// macOS 关窗只是隐藏窗口：点 Dock 图标要把原窗口（含会话与草稿）原样带回来
				if (win && !win.isDestroyed()) {
					if (win.isMinimized()) win.restore();
					win.show();
					win.focus();
					return;
				}
				createWindow(resolveTheme(uiState?.theme), initialBounds);
			});
		} catch (error) {
			storage.failWorkbench(error);
		}
	});

	app.on("window-all-closed", () => {
		if (process.platform !== "darwin") app.quit();
	});

	app.on("before-quit", () => {
		// 先放行 close 拦截：否则 macOS 下 ⌘Q 会被当成「关窗 → 隐藏」而退不掉
		markQuitting();
		void remoteConnectionManager.shutdown();
		void lanService?.dispose();
		backend?.dispose();
	});
}
