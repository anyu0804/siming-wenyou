import {
	appendComposerDocument,
	BUILTIN_PIXI_SANDBOX_URL,
	composerDocumentFromText,
	type PendingRulingItem,
	type PendingRulingStatus,
	type SourceContextWindow,
	WENYOU_SANDBOX_PROTOCOL,
	type WenyouCanvasEvent,
	type WenyouCanvasTab,
	type WenyouWorkspaceOverview,
	type WorldLintReport,
	type WorldLintScope,
} from "@percho/shared";
import { create } from "zustand";
import {
	normalizeDirForCompare,
	sameDirectoryPath,
	sanitizePixiSandboxUrl,
} from "../components/wenyou/wenyou-helpers";
import { getExecutionApi } from "../environment-api";
import { selectActiveCwd } from "../lib/active-cwd";
import type { QuickPromptCard } from "../lib/wenyou-actions";
import { COMPOSER_FOCUS_EVENT, newSessionDraftKey, useDraftStore } from "./drafts";
import { useSessionsStore } from "./sessions";
import { pushExtensionToast } from "./toasts";

export const WENYOU_CANVAS_MIN_WIDTH = 380;
export const WENYOU_CANVAS_MAX_WIDTH = 1040;
export const WENYOU_CANVAS_DEFAULT_WIDTH = 560;

const LAYOUT_KEY = "wenyou.canvas.layout";
function prefersDesk(): boolean {
	try {
		return localStorage.getItem(LAYOUT_KEY) !== "chat";
	} catch {
		return true;
	}
}

const WIDTH_STORAGE_KEY = "wenyou.canvas.width";
const PIXI_URL_STORAGE_KEY = "wenyou.canvas.pixiUrl";

export type WenyouMapMode = "single" | "side-by-side" | "slider" | "pixi-sandbox";

export interface SourceContextDrawerState {
	open: boolean;
	loading: boolean;
	sourceId: string | null;
	highlightQuote?: string;
	windowSize: number;
	data: SourceContextWindow | null;
	error: string | null;
}

export interface LastPullSummary {
	newlyIngested: number;
	skippedDuplicates: number;
	unreportedCount: number;
	ntqqWarning?: string;
	at: number;
}

function clampWidth(raw: number): number {
	if (!Number.isFinite(raw)) return WENYOU_CANVAS_DEFAULT_WIDTH;
	return Math.round(Math.min(WENYOU_CANVAS_MAX_WIDTH, Math.max(WENYOU_CANVAS_MIN_WIDTH, raw)));
}

function readStoredWidth(): number {
	try {
		const saved = localStorage.getItem(WIDTH_STORAGE_KEY);
		if (!saved) return WENYOU_CANVAS_DEFAULT_WIDTH;
		return clampWidth(Number(saved));
	} catch {
		return WENYOU_CANVAS_DEFAULT_WIDTH;
	}
}

const PIXI_URL_MIGRATED_KEY = "wenyou.canvas.pixiUrl.migratedBuiltin";
const LEGACY_ALWAYS_UPGRADE_URLS = new Set(["http://127.0.0.1:4173", "http://127.0.0.1:4173/"]);
const LEGACY_PRE_BUILTIN_URLS = new Set([
	"http://127.0.0.1:4173",
	"http://127.0.0.1:4173/",
	"http://127.0.0.1:5173",
	"http://127.0.0.1:5173/",
]);

function resolveSandboxOrigin(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) return null;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === `${WENYOU_SANDBOX_PROTOCOL}:`) {
			return parsed.hostname.toLowerCase() === "app" ? `${WENYOU_SANDBOX_PROTOCOL}://app` : null;
		}
		return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
	} catch {
		return null;
	}
}

function isBuiltinSandboxUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return parsed.protocol === `${WENYOU_SANDBOX_PROTOCOL}:` && parsed.hostname.toLowerCase() === "app";
	} catch {
		return false;
	}
}

function readStoredPixiUrl(): string {
	try {
		const saved = localStorage.getItem(PIXI_URL_STORAGE_KEY)?.trim();
		const migrated = localStorage.getItem(PIXI_URL_MIGRATED_KEY) === "1";
		if (!saved) {
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		if (LEGACY_ALWAYS_UPGRADE_URLS.has(saved) || (!migrated && LEGACY_PRE_BUILTIN_URLS.has(saved))) {
			localStorage.setItem(PIXI_URL_STORAGE_KEY, BUILTIN_PIXI_SANDBOX_URL);
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		const sanitized = sanitizePixiSandboxUrl(saved);
		if (!sanitized) {
			localStorage.setItem(PIXI_URL_STORAGE_KEY, BUILTIN_PIXI_SANDBOX_URL);
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		return sanitized;
	} catch {
		return BUILTIN_PIXI_SANDBOX_URL;
	}
}

const DEFAULT_SOURCE_DRAWER_WINDOW = 10;

const EMPTY_SOURCE_DRAWER: SourceContextDrawerState = {
	open: false,
	loading: false,
	sourceId: null,
	windowSize: DEFAULT_SOURCE_DRAWER_WINDOW,
	data: null,
	error: null,
};

let overviewRequestSeq = 0;
let workspaceGeneration = 0;
let sourceRequestSeq = 0;
let initCampaignRequestSeq = 0;
let pullQqRequestSeq = 0;
let worldLintRequestSeq = 0;

/** 各工作区已见过的待裁定条目 ID 基线（首次加载只记基线不弹 Toast；后续增量出现新 pending 才提醒） */
const seenPendingIdsByCwd = new Map<string, Set<string>>();

/** 仅供单测清理模块级待裁定基线使用 */
export function __resetSeenPendingRulingsForTest(): void {
	seenPendingIdsByCwd.clear();
}

function seenPendingKey(cwd: string): string {
	return normalizeDirForCompare(cwd);
}

/** 首次/增量待裁定基线维护：返回本轮新出现且从未见过的 pending 条目（仅非首次加载时） */
function trackPendingRulingBaseline(
	cwd: string,
	pendingRulings: readonly PendingRulingItem[],
): PendingRulingItem[] {
	const key = seenPendingKey(cwd);
	let seen = seenPendingIdsByCwd.get(key);
	if (!seen) {
		seen = new Set(pendingRulings.filter((r) => r.status === "pending").map((r) => r.id));
		seenPendingIdsByCwd.set(key, seen);
		return [];
	}
	const newlyAdded = pendingRulings.filter((r) => r.status === "pending" && !seen.has(r.id));
	for (const item of pendingRulings) {
		if (item.status === "pending") seen.add(item.id);
	}
	return newlyAdded;
}

interface WenyouCanvasState {
	worldTitles: Readonly<Record<string, string>>;
	open: boolean;
	maximized: boolean;
	width: number;
	activeTab: WenyouCanvasTab;
	cwd: string | null;
	overview: WenyouWorkspaceOverview | null;
	loading: boolean;
	error: string | null;
	unreadCount: number;

	// Tab 1: 局势书与台账
	selectedBriefingId: string | null;
	briefingSubView: "briefing" | "ledger";
	pullingQq: boolean;
	lastPullSummary: LastPullSummary | null;
	lastPullError: string | null;
	sourceDrawer: SourceContextDrawerState;

	// Tab 2: 国策书案
	selectedPolicyId: string | null;

	// Tab 3: 地图比对与沙盘
	mapMode: WenyouMapMode;
	leftMapPath: string | null;
	rightMapPath: string | null;
	syncViewport: boolean;
	pixiUrl: string;

	// Tab 4: 设定与编年史 / 核心状态 / 世界观体检
	pendingCanonDoc: { cwd: string; relPath: string } | null;
	openCanonDoc: (relPath: string) => void;
	worldLintReport: WorldLintReport | null;
	worldLintScope: WorldLintScope;
	lintingWorld: boolean;
	worldLintError: string | null;

	// 全局弹窗：新建空白文游世界
	createWorldDialogOpen: boolean;

	// 全景搜索模式（0 Token 搜情况 + 搜历史会话）
	searchModeOpen: boolean;
	searchInitialQuery: string;

	// 待裁定信箱抽屉
	pendingRulingsOpen: boolean;
	pendingRulingsComposeOpen: boolean;

	// 基础控制
	setOpen: (open: boolean) => void;
	toggleOpen: () => void;
	setCreateWorldDialogOpen: (open: boolean) => void;
	setMaximized: (maximized: boolean) => void;
	toggleMaximized: () => void;
	previewWidth: (width: number) => void;
	commitWidth: () => void;
	setActiveTab: (tab: WenyouCanvasTab) => void;
	openSearch: (query?: string) => void;
	closeSearch: () => void;

	// 待裁定信箱
	openPendingRulings: (opts?: { compose?: boolean }) => void;
	closePendingRulings: () => void;
	addPendingRuling: (input: {
		title: string;
		detail?: string;
		faction?: string;
		turnLabel?: string;
		sourceRefs?: string[];
	}) => Promise<PendingRulingItem | null>;
	updatePendingRuling: (input: { id: string; status: PendingRulingStatus; note?: string }) => Promise<void>;

	// 工作区与数据拉取
	syncActiveCwd: (cwd: string | null) => Promise<void>;
	refreshOverview: (targetCwd?: string | null, opts?: { silent?: boolean }) => Promise<void>;
	initCampaign: (worldTitle?: string, currentEra?: string) => Promise<void>;

	// Tab 1 Actions
	setSelectedBriefingId: (id: string | null) => void;
	setBriefingSubView: (view: "briefing" | "ledger") => void;
	pullQqIncremental: (groupId?: string) => Promise<void>;
	openSourceContext: (sourceId: string, highlightQuote?: string, windowSize?: number) => Promise<void>;
	setSourceContextWindow: (windowSize: number) => Promise<void>;
	closeSourceContext: () => void;

	// Tab 2 Actions
	setSelectedPolicyId: (id: string | null) => void;

	// Tab 3 Actions
	setMapMode: (mode: WenyouMapMode) => void;
	setLeftMapPath: (path: string | null) => void;
	setRightMapPath: (path: string | null) => void;
	setSyncViewport: (sync: boolean) => void;
	setPixiUrl: (url: string) => void;

	// Tab 4 Actions
	runWorldLint: (scope?: WorldLintScope) => Promise<WorldLintReport | null>;

	// Agent 推送事件总入口
	handleCanvasEvent: (event: WenyouCanvasEvent) => void;
}

export const useWenyouCanvasStore = create<WenyouCanvasState>((set, get) => ({
	open: false,
	maximized: prefersDesk(),
	worldTitles: {},
	width: readStoredWidth(),
	activeTab: "briefing",
	cwd: null,
	overview: null,
	loading: false,
	error: null,
	unreadCount: 0,

	selectedBriefingId: null,
	briefingSubView: "briefing",
	pullingQq: false,
	lastPullSummary: null,
	lastPullError: null,
	sourceDrawer: EMPTY_SOURCE_DRAWER,

	selectedPolicyId: null,

	mapMode: "single",
	leftMapPath: null,
	rightMapPath: null,
	syncViewport: true,
	pixiUrl: readStoredPixiUrl(),

	pendingCanonDoc: null,
	worldLintReport: null,
	worldLintScope: "all",
	lintingWorld: false,
	worldLintError: null,

	createWorldDialogOpen: false,

	searchModeOpen: false,
	searchInitialQuery: "",

	pendingRulingsOpen: false,
	pendingRulingsComposeOpen: false,

	setOpen: (open) => {
		set({ open, ...(open ? { unreadCount: 0 } : {}) });
		if (open && get().cwd) {
			void get().refreshOverview(get().cwd, { silent: Boolean(get().overview) });
		}
	},

	toggleOpen: () => {
		const next = !get().open;
		get().setOpen(next);
	},

	setCreateWorldDialogOpen: (createWorldDialogOpen) => set({ createWorldDialogOpen }),

	setMaximized: (maximized) => {
		set({ maximized });
		try {
			localStorage.setItem(LAYOUT_KEY, maximized ? "desk" : "chat");
		} catch {
			// 仍可在本次会话内切换。
		}
	},
	toggleMaximized: () => get().setMaximized(!get().maximized),

	previewWidth: (width) => set({ width: clampWidth(width) }),

	commitWidth: () => {
		try {
			localStorage.setItem(WIDTH_STORAGE_KEY, String(get().width));
		} catch {
			// ignore storage failure
		}
	},

	setActiveTab: (activeTab) => set({ activeTab, searchModeOpen: false, pendingCanonDoc: null }),

	openCanonDoc: (relPath) => {
		const cwd = get().cwd;
		if (!cwd || !relPath.trim()) return;
		set({
			activeTab: "archive-export",
			searchModeOpen: false,
			pendingCanonDoc: { cwd, relPath },
		});
	},

	openSearch: (query) => {
		const wasOpen = get().open;
		set({
			open: true,
			unreadCount: 0,
			searchModeOpen: true,
			pendingCanonDoc: null,
			searchInitialQuery: query ?? "",
		});
		if (!wasOpen && get().cwd) {
			void get().refreshOverview(get().cwd, { silent: Boolean(get().overview) });
		}
	},

	closeSearch: () => set({ searchModeOpen: false }),

	openPendingRulings: (opts) => {
		set({
			open: true,
			unreadCount: 0,
			pendingRulingsOpen: true,
			pendingRulingsComposeOpen: Boolean(opts?.compose),
			searchModeOpen: false,
		});
	},

	closePendingRulings: () => set({ pendingRulingsOpen: false, pendingRulingsComposeOpen: false }),

	addPendingRuling: async (input) => {
		const cwd = get().cwd;
		const generation = workspaceGeneration;
		const title = input.title.trim();
		if (!cwd) {
			pushExtensionToast("warning", "当前未打开文游工作区，无法登记待裁定事项", "待裁定提醒");
			return null;
		}
		if (!title) {
			pushExtensionToast("warning", "待裁定标题不能为空", "待裁定提醒");
			return null;
		}
		try {
			const item = await getExecutionApi(cwd).wenyouAddPendingRuling({
				cwd,
				title,
				...(input.detail?.trim() ? { detail: input.detail.trim() } : {}),
				...(input.faction?.trim() ? { faction: input.faction.trim() } : {}),
				...(input.turnLabel?.trim() ? { turnLabel: input.turnLabel.trim() } : {}),
				...(input.sourceRefs?.length ? { sourceRefs: input.sourceRefs } : {}),
			});
			if (generation !== workspaceGeneration || !sameDirectoryPath(get().cwd, cwd)) return null;
			// 用户手动登记的条目直接记入 seen 基线，避免紧接着的刷新误报「外部新增」
			seenPendingIdsByCwd.get(seenPendingKey(cwd))?.add(item.id);
			pushExtensionToast("info", `已登记待裁定事项：${item.title}`, "待裁定提醒");
			await get().refreshOverview(cwd, { silent: true });
			return item;
		} catch (error) {
			pushExtensionToast(
				"error",
				`登记待裁定事项失败：${error instanceof Error ? error.message : String(error)}`,
				"待裁定提醒",
			);
			return null;
		}
	},

	updatePendingRuling: async (input) => {
		const cwd = get().cwd;
		const generation = workspaceGeneration;
		if (!cwd || !input.id.trim()) return;
		try {
			const pendingRulings = await getExecutionApi(cwd).wenyouUpdatePendingRuling({
				cwd,
				id: input.id,
				status: input.status,
				...(input.note !== undefined && input.note.trim() ? { note: input.note.trim() } : {}),
			});
			if (generation !== workspaceGeneration || !sameDirectoryPath(get().cwd, cwd)) return;
			set((state) => (state.overview ? { overview: { ...state.overview, pendingRulings } } : {}));
		} catch (error) {
			pushExtensionToast(
				"error",
				`更新待裁定事项失败：${error instanceof Error ? error.message : String(error)}`,
				"待裁定提醒",
			);
		}
	},

	syncActiveCwd: async (cwd) => {
		const prevCwd = get().cwd;
		if (sameDirectoryPath(prevCwd, cwd) && (cwd === null || get().overview !== null)) {
			if (prevCwd !== cwd) set({ cwd });
			return;
		}
		workspaceGeneration += 1;
		overviewRequestSeq += 1;
		sourceRequestSeq += 1;
		initCampaignRequestSeq += 1;
		pullQqRequestSeq += 1;
		worldLintRequestSeq += 1;
		if (cwd) seenPendingIdsByCwd.delete(seenPendingKey(cwd));
		set({
			cwd,
			...(cwd ? {} : { open: false }),
			overview: null,
			loading: false,
			error: null,
			selectedBriefingId: null,
			selectedPolicyId: null,
			leftMapPath: null,
			rightMapPath: null,
			sourceDrawer: EMPTY_SOURCE_DRAWER,
			lastPullSummary: null,
			lastPullError: null,
			pullingQq: false,
			pendingCanonDoc: null,
			worldLintReport: null,
			worldLintScope: "all",
			lintingWorld: false,
			worldLintError: null,
			searchModeOpen: false,
			searchInitialQuery: "",
			pendingRulingsOpen: false,
			pendingRulingsComposeOpen: false,
		});
		if (cwd) {
			await get().refreshOverview(cwd, { silent: true });
		}
	},

	refreshOverview: async (targetCwd, opts) => {
		const cwd = targetCwd !== undefined ? targetCwd : get().cwd;
		// 其他世界的保存回调不能占用当前世界的请求序号，否则在途的首次加载会被丢弃。
		if (cwd !== get().cwd && !sameDirectoryPath(get().cwd, cwd)) return;
		if (!cwd) {
			set({ overview: null, loading: false, error: null });
			return;
		}
		const seq = ++overviewRequestSeq;
		if (!opts?.silent) set({ loading: true, error: null });
		try {
			const overview = await getExecutionApi(cwd).wenyouGetOverview({ cwd });
			if (seq !== overviewRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
			const newlyPending = trackPendingRulingBaseline(cwd, overview.pendingRulings ?? []);
			if (newlyPending.length > 0) {
				const first = [...newlyPending].sort((a, b) =>
					(b.createdAt || "").localeCompare(a.createdAt || ""),
				)[0]!;
				pushExtensionToast(
					"warning",
					newlyPending.length === 1
						? `新增待裁定事项：${first.title}`
						: `新增 ${newlyPending.length} 条待裁定事项：${first.title} 等`,
					"待裁定提醒",
				);
			}
			set((state) => {
				const selectedBriefingId =
					state.selectedBriefingId && overview.briefings.some((b) => b.id === state.selectedBriefingId)
						? state.selectedBriefingId
						: (overview.briefings[0]?.id ?? null);
				const selectedPolicyId =
					state.selectedPolicyId && overview.policies.some((p) => p.id === state.selectedPolicyId)
						? state.selectedPolicyId
						: (overview.policies[0]?.id ?? null);
				const leftMapPath =
					state.leftMapPath && overview.maps.some((m) => m.relPath === state.leftMapPath)
						? state.leftMapPath
						: (overview.maps[0]?.relPath ?? null);
				const rightMapPath =
					state.rightMapPath && overview.maps.some((m) => m.relPath === state.rightMapPath)
						? state.rightMapPath
						: (overview.maps[1]?.relPath ?? overview.maps[0]?.relPath ?? null);
				const entering = !state.overview?.initialized && overview.initialized;
				const worldTitles =
					overview.initialized && state.worldTitles[cwd] !== overview.worldTitle
						? { ...state.worldTitles, [cwd]: overview.worldTitle }
						: state.worldTitles;
				return {
					worldTitles,
					...(entering && state.maximized ? { open: true, unreadCount: 0 } : {}),
					...(opts?.silent && !state.overview && !overview.initialized ? { open: false } : {}),
					overview,
					loading: false,
					error: null,
					selectedBriefingId,
					selectedPolicyId,
					leftMapPath,
					rightMapPath,
				};
			});
		} catch (error) {
			if (seq !== overviewRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
			set({
				loading: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	},

	initCampaign: async (worldTitle, currentEra) => {
		const targetCwd = get().cwd;
		if (!targetCwd) return;
		const seq = ++initCampaignRequestSeq;
		set({ loading: true, error: null });
		try {
			const overview = await getExecutionApi(targetCwd).wenyouInitCampaign({
				cwd: targetCwd,
				...(worldTitle?.trim() ? { worldTitle: worldTitle.trim() } : {}),
				...(currentEra?.trim() ? { currentEra: currentEra.trim() } : {}),
			});
			if (seq !== initCampaignRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
			set((state) => ({
				overview,
				worldTitles: { ...state.worldTitles, [targetCwd]: overview.worldTitle },
				loading: false,
				error: null,
			}));
			pushExtensionToast("info", `已初始化标准文游工作区：${overview.worldTitle}`, "司命");
		} catch (error) {
			if (seq !== initCampaignRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
			const message = error instanceof Error ? error.message : String(error);
			set({ loading: false, error: message });
			pushExtensionToast("error", `初始化文游工作区失败：${message}`, "司命");
		}
	},

	setSelectedBriefingId: (selectedBriefingId) => set({ selectedBriefingId }),
	setBriefingSubView: (briefingSubView) => set({ briefingSubView }),

	pullQqIncremental: async (groupId) => {
		const targetCwd = get().cwd;
		if (!targetCwd || get().pullingQq) return;
		const seq = ++pullQqRequestSeq;
		set({ pullingQq: true, lastPullError: null, lastPullSummary: null });
		try {
			const res = await getExecutionApi(targetCwd).wenyouPullQq({
				cwd: targetCwd,
				...(groupId ? { groupId } : {}),
			});
			if (seq !== pullQqRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
			const unreportedCount = res.cursors.reduce((sum, c) => sum + c.unreportedCount, 0);
			set((state) => ({
				pullingQq: false,
				// 扫描已返回所有群的游标，概览刷新完成前也不要混用上一次的未报数。
				overview: state.overview
					? {
							...state.overview,
							cursors: res.cursors,
							unreportedCount,
							totalEvidenceCount: res.totalEvidenceCount,
						}
					: null,
				lastPullSummary: {
					newlyIngested: res.newlyIngested,
					skippedDuplicates: res.skippedDuplicates,
					unreportedCount,
					ntqqWarning: res.ntqqWarning,
					at: Date.now(),
				},
			}));
			pushExtensionToast(
				res.ntqqWarning ? "warning" : "info",
				`群聊增量扫描完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，去重 ${res.skippedDuplicates} 条，待汇报 ${unreportedCount} 条${res.ntqqWarning ? `；提示：${res.ntqqWarning}` : ""}`,
				"司命",
			);
			await get().refreshOverview(targetCwd, { silent: true });
		} catch (error) {
			if (seq !== pullQqRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
			const message = (error instanceof Error ? error.message : String(error)).trim() || "未能读取群聊";
			set({ pullingQq: false, lastPullSummary: null, lastPullError: message });
			pushExtensionToast("error", `扫描群聊增量失败：${message}`, "司命");
		}
	},

	openSourceContext: async (sourceId, highlightQuote, windowSizeArg) => {
		const cwd = get().cwd;
		const cleanId = sourceId.trim().replace(/^\[|\]$/g, "");
		if (!cwd || !cleanId) return;
		const prevDrawer = get().sourceDrawer;
		const effectiveWindow =
			windowSizeArg !== undefined
				? Math.max(0, Math.min(10_000, Math.floor(windowSizeArg)))
				: DEFAULT_SOURCE_DRAWER_WINDOW;
		const preservePrevData = prevDrawer.open && prevDrawer.sourceId === cleanId ? prevDrawer.data : null;
		const seq = ++sourceRequestSeq;
		set({
			sourceDrawer: {
				open: true,
				loading: true,
				sourceId: cleanId,
				highlightQuote,
				windowSize: effectiveWindow,
				data: preservePrevData,
				error: null,
			},
		});
		try {
			const data = await getExecutionApi(cwd).wenyouLookupSource({
				cwd,
				sourceId: cleanId,
				window: effectiveWindow,
			});
			if (seq !== sourceRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
			if (!data) {
				set({
					sourceDrawer: {
						open: true,
						loading: false,
						sourceId: cleanId,
						highlightQuote,
						windowSize: effectiveWindow,
						data: null,
						error: `未找到编号为 ${cleanId} 的群聊原文`,
					},
				});
				return;
			}
			set({
				sourceDrawer: {
					open: true,
					loading: false,
					sourceId: cleanId,
					highlightQuote,
					windowSize: data.windowSize ?? effectiveWindow,
					data,
					error: null,
				},
			});
		} catch (error) {
			if (seq !== sourceRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
			set({
				sourceDrawer: {
					open: true,
					loading: false,
					sourceId: cleanId,
					highlightQuote,
					windowSize: effectiveWindow,
					data: null,
					error: error instanceof Error ? error.message : String(error),
				},
			});
		}
	},

	setSourceContextWindow: async (windowSize) => {
		const drawer = get().sourceDrawer;
		if (!drawer.open || !drawer.sourceId) return;
		await get().openSourceContext(drawer.sourceId, drawer.highlightQuote, windowSize);
	},

	closeSourceContext: () => {
		sourceRequestSeq += 1;
		set({ sourceDrawer: EMPTY_SOURCE_DRAWER });
	},

	setSelectedPolicyId: (selectedPolicyId) => set({ selectedPolicyId }),

	setMapMode: (mapMode) => set({ mapMode }),
	setLeftMapPath: (leftMapPath) => set({ leftMapPath }),
	setRightMapPath: (rightMapPath) => set({ rightMapPath }),
	setSyncViewport: (syncViewport) => set({ syncViewport }),
	setPixiUrl: (pixiUrl) => {
		const sanitized = sanitizePixiSandboxUrl(pixiUrl);
		if (!sanitized) {
			pushExtensionToast(
				"warning",
				"沙盘仅支持内置 wenyou-sandbox://app 或本机/私有局域网 http:// / https:// 地址",
				"司命",
			);
			return;
		}
		set({ pixiUrl: sanitized });
		try {
			localStorage.setItem(PIXI_URL_STORAGE_KEY, sanitized);
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
		} catch {
			// ignore storage failure
		}
	},

	runWorldLint: async (scopeArg) => {
		const targetCwd = get().cwd;
		if (!targetCwd) return null;
		const scope = scopeArg ?? get().worldLintScope;
		const seq = ++worldLintRequestSeq;
		set({ lintingWorld: true, worldLintScope: scope, worldLintError: null });
		try {
			const report = await getExecutionApi(targetCwd).wenyouLintWorld({ cwd: targetCwd, scope });
			if (seq !== worldLintRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return null;
			set({ worldLintReport: report, lintingWorld: false, worldLintError: null });
			return report;
		} catch (error) {
			if (seq !== worldLintRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return null;
			const message = error instanceof Error ? error.message : String(error);
			set({ lintingWorld: false, worldLintError: message });
			pushExtensionToast("error", `世界观体检失败：${message}`, "司命");
			return null;
		}
	},

	handleCanvasEvent: (event) => {
		const previous = get();
		const activeSessionId = useSessionsStore.getState().activeSessionId;
		const matchesCwd = Boolean(previous.cwd) && sameDirectoryPath(previous.cwd, event.cwd);
		const matchesSession =
			Boolean(event.sessionId) && Boolean(activeSessionId) && event.sessionId === activeSessionId;
		if (!matchesCwd && !matchesSession) return;

		const targetCwd = matchesCwd && previous.cwd ? previous.cwd : event.cwd;

		if (event.kind === "workspace_changed") {
			if (previous.cwd && sameDirectoryPath(previous.cwd, event.cwd)) {
				void get().refreshOverview(previous.cwd, { silent: true });
			}
			return;
		}

		// 当前会话可能在会话路由先于画布同步时发来新世界事件。
		// 必须先清除旧世界的概览、引用和选中项，不能直接把 cwd 改掉。
		if (!matchesCwd) void get().syncActiveCwd(targetCwd);
		const state = get();

		// Agent 主动触达画布核心动作：自动展开右侧画布、切 Tab、聚焦产物并刷新
		switch (event.kind) {
			case "open_tab":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: event.tab,
					searchModeOpen: false,
				});
				void get().refreshOverview(targetCwd, { silent: Boolean(state.overview) });
				break;

			case "open_search":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					searchModeOpen: true,
					searchInitialQuery: event.initialQuery ?? "",
				});
				void get().refreshOverview(targetCwd, { silent: Boolean(state.overview) });
				break;

			case "briefing_published":
				set((prev) => {
					const existing = prev.overview?.briefings ?? [];
					const merged = [event.briefing, ...existing.filter((b) => b.id !== event.briefing.id)];
					return {
						open: true,
						unreadCount: 0,
						cwd: targetCwd,
						activeTab: "briefing",
						searchModeOpen: false,
						briefingSubView: "briefing",
						selectedBriefingId: event.briefing.id,
						overview: prev.overview ? { ...prev.overview, briefings: merged } : prev.overview,
					};
				});
				void get().refreshOverview(targetCwd, { silent: true });
				break;

			case "policy_written":
				set((prev) => {
					const existing = prev.overview?.policies ?? [];
					const merged = [event.policy, ...existing.filter((p) => p.id !== event.policy.id)];
					return {
						open: true,
						unreadCount: 0,
						cwd: targetCwd,
						activeTab: "policy-desk",
						searchModeOpen: false,
						selectedPolicyId: event.policy.id,
						overview: prev.overview ? { ...prev.overview, policies: merged } : prev.overview,
					};
				});
				void get().refreshOverview(targetCwd, { silent: true });
				break;

			case "focus_source":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: "briefing",
					searchModeOpen: false,
				});
				void get().openSourceContext(event.sourceId, event.highlightQuote, event.window);
				break;

			case "open_maps": {
				const rawRequestedPixiUrl = event.pixiUrl?.trim();
				let acceptedPixiUrl: string | null = null;
				if (rawRequestedPixiUrl) {
					const safePixiUrl = sanitizePixiSandboxUrl(rawRequestedPixiUrl);
					if (safePixiUrl) {
						const candidateOrigin = resolveSandboxOrigin(safePixiUrl);
						const currentOrigin = resolveSandboxOrigin(state.pixiUrl);
						if (
							isBuiltinSandboxUrl(safePixiUrl) ||
							(Boolean(candidateOrigin) && candidateOrigin === currentOrigin)
						) {
							acceptedPixiUrl = safePixiUrl;
						}
					}
					if (!acceptedPixiUrl) {
						pushExtensionToast(
							"warning",
							"已忽略未确认的外部沙盘地址，如需连接请在沙盘开发者设置中手动确认",
							"司命",
						);
					}
				}
				set((prev) => ({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: "atlas-compare",
					searchModeOpen: false,
					mapMode: event.mode,
					leftMapPath: event.leftMapPath ?? prev.leftMapPath,
					rightMapPath: event.rightMapPath ?? prev.rightMapPath,
					syncViewport: event.mode === "side-by-side" ? true : prev.syncViewport,
					...(acceptedPixiUrl ? { pixiUrl: acceptedPixiUrl } : {}),
				}));
				void get().refreshOverview(targetCwd, { silent: true });
				break;
			}
		}
	},
}));

/** 快捷卡与玩家的草稿分开保存。直到点击发送，才在当前世界展开实际指令。 */
export function selectWenyouAction(card: QuickPromptCard): void {
	const sessions = useSessionsStore.getState();
	const cwd = selectActiveCwd(sessions);
	if (!cwd || !sameDirectoryPath(cwd, useWenyouCanvasStore.getState().cwd)) return;
	const key = sessions.activeSessionId ?? newSessionDraftKey(sessions.newSessionDraft?.environment, cwd);
	useDraftStore.getState().updateDraft(key, (entry) => ({
		...entry,
		wenyouAction: { id: card.id, cwd },
	}));
	const canvas = useWenyouCanvasStore.getState();
	canvas.setActiveTab(card.tab);
	if (canvas.open && canvas.maximized && window.innerWidth <= 760) canvas.setOpen(false);
	else if (!canvas.open && window.innerWidth > 760) canvas.setOpen(true);
	window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT, { detail: { moveToEnd: true } }));
}

/** 其他入口仍允许审阅预填文本，保留已有草稿与附件。 */
export function fillWenyouPrompt(prompt: string, tab?: WenyouCanvasTab): void {
	const sessions = useSessionsStore.getState();
	const activeSessionId = sessions.activeSessionId;
	const draftConfig = sessions.newSessionDraft;
	const draftKey = activeSessionId ?? newSessionDraftKey(draftConfig?.environment, draftConfig?.cwd);
	useDraftStore.getState().updateDraft(draftKey, (entry) => ({
		...entry,
		wenyouAction: undefined,
		document: appendComposerDocument(entry.document, composerDocumentFromText(prompt)),
	}));
	window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT, { detail: { moveToEnd: true } }));
	if (window.innerWidth <= 760 && useWenyouCanvasStore.getState().maximized) {
		useWenyouCanvasStore.getState().setOpen(false);
	} else if (tab) {
		const canvas = useWenyouCanvasStore.getState();
		canvas.setActiveTab(tab);
		canvas.setOpen(true);
	}
}
