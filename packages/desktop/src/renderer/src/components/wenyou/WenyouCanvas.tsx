import type { WenyouCanvasTab } from "@percho/shared";
import {
	type CSSProperties,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { getPi } from "../../api";
import {
	useWenyouCanvasStore,
	WENYOU_CANVAS_MAX_WIDTH,
	WENYOU_CANVAS_MIN_WIDTH,
} from "../../stores/wenyou-canvas";
import { SearchIcon } from "../icons";
import { BriefingPanel } from "./BriefingPanel";
import { LazyPanel, LazyPanelErrorBoundary } from "./LazyPanelErrorBoundary";
import { PendingRulingsDrawer } from "./PendingRulingsDrawer";
import { PolicyDeskPanel } from "./PolicyDeskPanel";
import { SourceContextDrawer } from "./SourceContextDrawer";
import { isRemoteCwd, unwrapCwdPath } from "./wenyou-helpers";
import { bootstrapCampaignWorld } from "./world-bootstrap";

const loadAtlas = () =>
	import("./AtlasComparePanel").then((module) => ({ default: module.AtlasComparePanel }));
const loadArchive = () =>
	import("./ProposalsExportPanel").then((module) => ({ default: module.ProposalsExportPanel }));
const loadSearch = () =>
	import("./WenyouSearchPanel").then((module) => ({ default: module.WenyouSearchPanel }));

const TABS: Array<{ id: WenyouCanvasTab; label: string; short: string }> = [
	{ id: "briefing", label: "局势书", short: "局势" },
	{ id: "policy-desk", label: "国策书案", short: "国策" },
	{ id: "atlas-compare", label: "地图沙盘", short: "沙盘" },
	{ id: "archive-export", label: "设定与编年史", short: "档案" },
];

const TAB_ICONS: Record<WenyouCanvasTab, string> = {
	briefing: "M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z M8 8h8M8 12h8M8 16h4",
	"policy-desk": "m14 6 4 4M4 20l5-1L21 7l-4-4L5 15zM14 20h7",
	"atlas-compare": "m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3z M9 3v15M15 6v15",
	"archive-export": "M3 4h5v16H3z M8 5h5v15H8z M14 5l4-1 4 15-4 1zM4 8h3M9 16h3",
};

/** 左缘 8px 隐形拖拽把手（镜像 SidebarResizeHandle，具备多路径松手兜底防粘滞） */
function WenyouCanvasResizeHandle({
	value,
	onResizingChange,
}: {
	value: number;
	onResizingChange: (resizing: boolean) => void;
}) {
	const previewWidth = useWenyouCanvasStore((s) => s.previewWidth);
	const commitWidth = useWenyouCanvasStore((s) => s.commitWidth);
	const handleRef = useRef<HTMLHRElement | null>(null);
	const draggingRef = useRef(false);
	const pointerIdRef = useRef<number | null>(null);
	const startXRef = useRef(0);
	const startWidthRef = useRef(0);

	const finish = useCallback(() => {
		if (!draggingRef.current) return;
		draggingRef.current = false;
		const pointerId = pointerIdRef.current;
		pointerIdRef.current = null;
		document.body.style.cursor = "";
		onResizingChange(false);
		commitWidth();
		const handle = handleRef.current;
		if (handle && pointerId !== null && handle.hasPointerCapture(pointerId)) {
			handle.releasePointerCapture(pointerId);
		}
	}, [commitWidth, onResizingChange]);

	useEffect(() => {
		const onBlurOrHide = () => finish();
		window.addEventListener("blur", onBlurOrHide);
		document.addEventListener("visibilitychange", onBlurOrHide);
		return () => {
			window.removeEventListener("blur", onBlurOrHide);
			document.removeEventListener("visibilitychange", onBlurOrHide);
		};
	}, [finish]);

	const onPointerDown = useCallback(
		(event: ReactPointerEvent<HTMLHRElement>) => {
			if (event.button !== 0 || draggingRef.current) return;
			draggingRef.current = true;
			handleRef.current = event.currentTarget;
			pointerIdRef.current = event.pointerId;
			startXRef.current = event.clientX;
			startWidthRef.current = useWenyouCanvasStore.getState().width;
			event.currentTarget.setPointerCapture(event.pointerId);
			document.body.style.cursor = "col-resize";
			onResizingChange(true);
			event.preventDefault();
		},
		[onResizingChange],
	);

	const onPointerMove = useCallback(
		(event: ReactPointerEvent<HTMLHRElement>) => {
			if (!draggingRef.current) return;
			if (event.buttons === 0) {
				finish();
				return;
			}
			// 右侧面板：指针向左拉（clientX 减小）= 宽度增加
			const next = startWidthRef.current + (startXRef.current - event.clientX);
			previewWidth(next);
		},
		[finish, previewWidth],
	);

	return (
		<hr
			ref={handleRef}
			className="wenyou-canvas-resize-handle"
			aria-orientation="vertical"
			aria-label="调整文游工作台宽度"
			aria-valuemin={WENYOU_CANVAS_MIN_WIDTH}
			aria-valuemax={WENYOU_CANVAS_MAX_WIDTH}
			aria-valuenow={value}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={finish}
			onPointerCancel={finish}
			onLostPointerCapture={finish}
		/>
	);
}

/** 未初始化工作区引导卡（无预设模板：支持一键新建空白世界或直接绑群让 Agent 抓取建档） */
function InitCampaignGuide({
	cwd,
	loading,
	onInit,
	onOpenCreateWorld,
}: {
	cwd: string | null;
	loading: boolean;
	onInit: (worldTitle?: string, currentEra?: string) => Promise<void>;
	onOpenCreateWorld: () => void;
}) {
	const [worldTitle, setWorldTitle] = useState("");
	const [mainGroupId, setMainGroupId] = useState("");
	const [mainGroupName, setMainGroupName] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);

	const rawCwd = unwrapCwdPath(cwd);
	const isLocal = Boolean(rawCwd) && !isRemoteCwd(cwd);

	const handleInitAndGrab = async () => {
		if (!rawCwd) return;
		const gid = mainGroupId.trim();
		if (gid && !/^\d{5,15}$/.test(gid)) {
			setLocalError("主群号需为 5～15 位纯数字（或留空稍后绑定）");
			return;
		}
		setLocalError(null);
		setSubmitting(true);
		try {
			let ntqqReady = false;
			if (gid && isLocal) {
				const st = await getPi()
					.wenyouNtqqGetStatus()
					.catch(() => null);
				ntqqReady = st?.status.ready === true;
			}
			await bootstrapCampaignWorld({
				existingCwd: rawCwd,
				worldTitle: worldTitle.trim() || undefined,
				bindings: gid
					? [
							{
								groupId: gid,
								groupName: mainGroupName.trim() || gid,
								role: "main",
							},
						]
					: [],
				ntqqReady,
				autoStartAgent: true,
			});
		} catch (error) {
			setLocalError(error instanceof Error ? error.message : String(error));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div className="flex h-full flex-col items-center justify-center overflow-y-auto px-6 py-10 text-center">
			<div className="w-full max-w-md space-y-4 wy-card p-6 text-left">
				<div>
					<h2 className="wy-title text-ui-28 font-semibold text-ink">
						{cwd ? "初始化空白文游世界" : "从空白世界开始"}
					</h2>
				</div>

				{!cwd ? (
					<button type="button" onClick={onOpenCreateWorld} className="wy-primary w-full">
						新建世界
					</button>
				) : (
					<>
						<div className="space-y-2.5">
							<label className="block space-y-1">
								<span className="text-ui-15 text-ink-dim">世界名称（可选）</span>
								<input
									type="text"
									value={worldTitle}
									onChange={(e) => setWorldTitle(e.target.value)}
									placeholder="例如：文明不朽 / 示例推演"
									className="w-full rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-15 text-ink outline-none focus:border-accent"
								/>
							</label>
							{isLocal && (
								<div className="space-y-1">
									<span className="text-ui-15 text-ink-2">同步 QQ 主群（可选）</span>
									<div className="flex gap-2">
										<input
											type="text"
											value={mainGroupId}
											onChange={(e) => setMainGroupId(e.target.value)}
											placeholder="主群号（如 100000001）"
											className="w-40 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-ui-15 text-ink outline-none focus:border-accent"
										/>
										<input
											type="text"
											value={mainGroupName}
											onChange={(e) => setMainGroupName(e.target.value)}
											placeholder="群名（可选）"
											className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-ui-15 text-ink outline-none focus:border-accent"
										/>
									</div>
								</div>
							)}
						</div>
						{localError && (
							<p className="rounded-lg border border-err/30 bg-err/8 px-3 py-1.5 text-ui-15 text-err">
								{localError}
							</p>
						)}
						<div className="flex flex-col gap-2">
							{isLocal && (
								<button
									type="button"
									disabled={loading || submitting}
									onClick={() => void handleInitAndGrab()}
									className="wy-primary w-full disabled:opacity-50"
								>
									{submitting ? "正在同步并唤起司命…" : "建档并整理群聊"}
								</button>
							)}
							<button
								type="button"
								disabled={loading || submitting}
								onClick={() => void onInit(worldTitle, "起始建档")}
								className={`w-full rounded-xl px-4 py-2 text-ui-15 font-medium transition-colors disabled:opacity-50 ${
									isLocal
										? "border border-border bg-canvas text-ink-2 hover:bg-hover hover:text-ink"
										: "wy-primary"
								}`}
							>
								{loading ? "初始化中…" : "仅建立空档"}
							</button>
						</div>
					</>
				)}
			</div>
		</div>
	);
}

function CanvasHeader({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
	return host ? (
		createPortal(<div className="wy-head">{children}</div>, host)
	) : (
		<header className="wy-head">{children}</header>
	);
}

/** 右侧并排可拖拽「文游动态画布」 */
export function WenyouCanvas({
	headerHost = null,
	inactive = false,
}: {
	headerHost?: HTMLElement | null;
	inactive?: boolean;
}) {
	const open = useWenyouCanvasStore((s) => s.open);
	const maximized = useWenyouCanvasStore((s) => s.maximized);
	const width = useWenyouCanvasStore((s) => s.width);
	const activeTab = useWenyouCanvasStore((s) => s.activeTab);
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const loading = useWenyouCanvasStore((s) => s.loading);
	const error = useWenyouCanvasStore((s) => s.error);
	const searchModeOpen = useWenyouCanvasStore((s) => s.searchModeOpen);

	const setCreateWorldDialogOpen = useWenyouCanvasStore((s) => s.setCreateWorldDialogOpen);
	const toggleMaximized = useWenyouCanvasStore((s) => s.toggleMaximized);
	const setActiveTab = useWenyouCanvasStore((s) => s.setActiveTab);
	const openSearch = useWenyouCanvasStore((s) => s.openSearch);
	const closeSearch = useWenyouCanvasStore((s) => s.closeSearch);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);
	const initCampaign = useWenyouCanvasStore((s) => s.initCampaign);

	const [resizing, setResizing] = useState(false);
	const openPending = useWenyouCanvasStore((s) => s.openPendingRulings);
	const asideRef = useRef<HTMLElement | null>(null);

	const pendingRulingCount = useMemo(
		() => (overview?.pendingRulings ?? []).filter((r) => r.status === "pending").length,
		[overview],
	);

	useEffect(() => {
		if (!open || !cwd || !overview?.initialized) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			const openModals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
			for (const modal of openModals) {
				if (!asideRef.current?.contains(modal)) return;
			}
			const live = useWenyouCanvasStore.getState();
			if (
				(event.ctrlKey || event.metaKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "k"
			) {
				event.preventDefault();
				if (live.searchModeOpen) live.closeSearch();
				else live.openSearch("");
				return;
			}
			if (event.key === "Escape") {
				// 层级协调：先关原文核查抽屉 → 再关待裁定信箱 → 再退全景搜索
				if (live.sourceDrawer.open) {
					event.preventDefault();
					live.closeSourceContext();
				} else if (live.pendingRulingsOpen) {
					event.preventDefault();
					live.closePendingRulings();
				} else if (live.searchModeOpen) {
					event.preventDefault();
					live.closeSearch();
				}
				return;
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, cwd, overview?.initialized]);

	const desk = maximized && overview?.initialized;
	const renderWidth = width;

	if (!open) return null;

	return (
		<aside
			ref={asideRef}
			id="wenyou-canvas"
			tabIndex={-1}
			inert={inactive}
			data-wenyou-canvas=""
			className={`wenyou-canvas relative flex min-h-0 flex-col bg-canvas ${resizing ? "is-resizing" : ""}`}
			style={{ "--wenyou-canvas-width": `${renderWidth}px` } as CSSProperties}
			aria-label="文游动态画布"
		>
			{!desk && <WenyouCanvasResizeHandle value={renderWidth} onResizingChange={setResizing} />}

			<CanvasHeader host={headerHost}>
				<div className="wy-identity">
					<span className="wy-title truncate text-ui-18 font-semibold text-ink" title={overview?.worldTitle}>
						{overview?.initialized ? overview.worldTitle : "文游工作台"}
					</span>
					{overview?.currentEra && (
						<span className="truncate text-ui-13 text-ink-dim">{overview.currentEra}</span>
					)}
				</div>
				{overview?.initialized && (
					<nav className="wy-nav text-ui-15" aria-label="世界卷册">
						{TABS.map((tab) => (
							<button
								key={tab.id}
								type="button"
								aria-pressed={!searchModeOpen && activeTab === tab.id}
								aria-label={tab.label}
								aria-describedby={
									tab.id === "briefing" && activeTab !== "briefing" && overview.unreportedCount > 0
										? "wy-unreported"
										: undefined
								}
								title={tab.label}
								onClick={() => setActiveTab(tab.id)}
							>
								<svg
									width="19"
									height="19"
									viewBox="0 0 24 24"
									stroke="currentColor"
									fill="none"
									strokeWidth="1.75"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d={TAB_ICONS[tab.id]} />
								</svg>
								<span className="wy-nav-full">{tab.label}</span>
								<span className="wy-nav-short">{tab.short}</span>
								{tab.id === "briefing" && activeTab !== "briefing" && overview.unreportedCount > 0 && (
									<span
										id="wy-unreported"
										className="wy-nav-unread text-ui-13 text-ink-dim"
										title="尚未写入局势书的消息"
									>
										<span className="sr-only">尚未写入局势书的消息：{overview.unreportedCount}</span>
										<span aria-hidden="true">+{overview.unreportedCount}</span>
									</span>
								)}
							</button>
						))}
					</nav>
				)}
				<div className="wy-actions">
					{overview?.initialized && (
						<>
							<button
								type="button"
								className="wy-btn"
								title="待裁定信箱"
								aria-label={`待裁定信箱，${pendingRulingCount} 项`}
								onClick={() => openPending()}
							>
								<svg
									width="15"
									height="15"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.7"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d="M3 13 6 4h12l3 9v7H3zM3 13h5l2 3h4l2-3h5" />
								</svg>
								<span className="wy-pending-label text-ui-15">待裁定</span>
								{pendingRulingCount > 0 && (
									<span className="font-semibold tabular-nums text-warn">{pendingRulingCount}</span>
								)}
							</button>
							<button
								type="button"
								className="wy-btn"
								aria-label="搜索"
								title="全景搜索（Ctrl/Cmd+K）"
								aria-pressed={searchModeOpen}
								onClick={() => (searchModeOpen ? closeSearch() : openSearch(""))}
							>
								<SearchIcon size={15} />
							</button>
						</>
					)}
					<button
						type="button"
						className="wy-btn wy-refresh"
						disabled={loading || !cwd}
						onClick={() => void refreshOverview()}
						aria-label="刷新世界"
						title="刷新世界"
					>
						<svg
							width="15"
							height="15"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.7"
							strokeLinecap="round"
							strokeLinejoin="round"
							className={loading ? "animate-spin" : ""}
							aria-hidden="true"
						>
							<path d="M21 12a9 9 0 1 1-2.64-6.36" />
							<path d="M21 3v6h-6" />
						</svg>
					</button>
					{overview?.initialized && (
						<button
							type="button"
							className="wy-btn"
							onClick={toggleMaximized}
							title={desk ? "切换为对话为主" : "切换为案头为主"}
							aria-label={desk ? "切换为对话为主" : "切换为案头为主"}
						>
							<svg
								width="16"
								height="16"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.7"
								aria-hidden="true"
							>
								<rect x="2" y="4" width="20" height="16" rx="2" />
								<path d={desk ? "M15 4v16" : "M9 4v16"} />
							</svg>
							<span className="wy-pending-label text-ui-15">{desk ? "对话为主" : "案头为主"}</span>
						</button>
					)}
				</div>
			</CanvasHeader>

			{/* 内容视口（含原文核查浮层抽屉） */}
			<div key={cwd} className="relative min-h-0 flex-1 overflow-hidden">
				{error && (
					<div className="m-4 rounded-xl border border-err/30 bg-err/8 px-3.5 py-2.5 text-ui-15 text-err">
						读取文游工作区失败：{error}
					</div>
				)}
				{error && !overview ? null : !cwd || (overview && !overview.initialized) ? (
					<InitCampaignGuide
						cwd={cwd}
						loading={loading}
						onInit={initCampaign}
						onOpenCreateWorld={() => setCreateWorldDialogOpen(true)}
					/>
				) : loading && !overview ? (
					<div className="flex h-full items-center justify-center text-ui-15 text-ink-dim">
						正在读取文游工作区…
					</div>
				) : !searchModeOpen && activeTab === "briefing" ? (
					<BriefingPanel />
				) : !searchModeOpen && activeTab === "policy-desk" ? (
					<PolicyDeskPanel />
				) : (
					<LazyPanelErrorBoundary
						key={searchModeOpen ? "search" : activeTab}
						onDismiss={searchModeOpen ? closeSearch : () => setActiveTab("briefing")}
					>
						<LazyPanel
							load={searchModeOpen ? loadSearch : activeTab === "atlas-compare" ? loadAtlas : loadArchive}
							panelProps={{}}
						/>
					</LazyPanelErrorBoundary>
				)}
				{/* 待裁定信箱（z-10）压在主体之上，原文核查抽屉（z-20）稳叠其上 */}
				<PendingRulingsDrawer />
				<SourceContextDrawer />
			</div>
		</aside>
	);
}
