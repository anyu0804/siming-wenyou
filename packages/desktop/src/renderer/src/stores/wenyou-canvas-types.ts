import type {
	PendingRulingItem,
	PendingRulingStatus,
	SourceContextWindow,
	WenyouCanvasEvent,
	WenyouCanvasTab,
	WenyouWorkspaceOverview,
	WorldLintReport,
	WorldLintScope,
} from "@percho/shared";
export type WenyouMapMode = "single" | "side-by-side" | "slider" | "pixi-sandbox";
type ArchiveSubTab = "canon" | "state" | "lint";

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

export interface WenyouCanvasState {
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
	archiveSubTab?: ArchiveSubTab;
	setArchiveSubTab: (tab: ArchiveSubTab) => void;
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
