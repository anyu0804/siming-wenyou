import {
	BUILTIN_PIXI_SANDBOX_URL,
	buildBuiltinSandboxUrl,
	buildWenyouAssetUrl,
	type MapAssetItem,
	type MapSnapshotDiffResult,
	type MapSnapshotSummary,
	PIXI_SANDBOX_PRESET_URLS,
	type SandboxProbeResult,
	WENYOU_ACTIVE_SANDBOX_FILE,
	WENYOU_ACTIVE_SANDBOX_PATH,
	WENYOU_ASSET_PROTOCOL,
	WENYOU_EMPTY_SANDBOX_CONTENT,
	WENYOU_MAP_BRIDGE_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
	type WenyouBridgeHostMessage,
	type WenyouBridgeSandboxMessage,
} from "@percho/shared";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import { fillWenyouPrompt, useWenyouCanvasStore, type WenyouMapMode } from "../../stores/wenyou-canvas";
import { DownloadIcon, GearIcon, MoreIcon } from "../icons";
import { Select } from "../ui/Select";
import {
	compareImageAspects,
	DEFAULT_VIEWPORT,
	fillImageFactor,
	type ImageDimensions,
	toggleDoubleClickZoom,
	type ViewportTransform,
	WHEEL_ZOOM_STEP,
	zoomAtPoint,
	zoomCentered,
} from "./atlas-viewport";
import {
	buildOpaqueWorkspaceKey,
	formatFileSize,
	isRemoteCwd,
	sameDirectoryPath,
	sanitizePixiSandboxUrl,
	unwrapCwdPath,
} from "./wenyou-helpers";

function resolveMapUrl(rawCwd: string | null, item: MapAssetItem | null): string | null {
	if (!item) return null;
	if (rawCwd) return buildWenyouAssetUrl(rawCwd, item.relPath, Math.trunc(item.modifiedAt));
	return item.assetUrl;
}

function appendPreviewParam(url: string): string {
	if (url.includes("preview=1")) return url;
	return `${url}${url.includes("?") ? "&" : "?"}preview=1`;
}

function isWenyouAssetUrl(url: string | null): url is string {
	return Boolean(url?.startsWith(`${WENYOU_ASSET_PROTOCOL}://`));
}

function isSandboxLoadableSnapshot(item: MapSnapshotSummary): boolean {
	return !item.intentionallyEmpty && (item.format === "wenyou-project" || item.format === "fmg-map");
}

// A pending clear must outlive the iframe/panel that sent it, yet must not
// overtake a later edit from a newly mounted panel for the same workspace.
type RunSandboxAutosave = () => Promise<void>;
const workspaceAutosaves = new Map<string, { queued?: RunSandboxAutosave }>();

function queueSandboxAutosave(cwd: string, run: RunSandboxAutosave): void {
	const existing = workspaceAutosaves.get(cwd);
	if (existing) {
		existing.queued = run;
		return;
	}
	const slot: { queued?: RunSandboxAutosave } = {};
	workspaceAutosaves.set(cwd, slot);
	void (async () => {
		let next: RunSandboxAutosave | undefined = run;
		try {
			while (next) {
				await next();
				next = slot.queued;
				slot.queued = undefined;
			}
		} finally {
			workspaceAutosaves.delete(cwd);
		}
	})();
}

function isStructuredMapPath(relPath: string): boolean {
	return /\.(map|json)$/i.test(relPath);
}

function isBuiltinSandboxUrl(rawUrl: string): boolean {
	try {
		return new URL(rawUrl).protocol === `${WENYOU_SANDBOX_PROTOCOL}:`;
	} catch {
		return false;
	}
}

function isHttpSandboxUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname);
	} catch {
		return false;
	}
}

function createBridgeToken(): string {
	if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
		const bytes = new Uint8Array(16);
		crypto.getRandomValues(bytes);
		return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function formatSigned(n: number): string {
	return n > 0 ? `+${n}` : String(n);
}

function defaultExportFileName(era?: string): string {
	const now = new Date();
	const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
	const safeEra = (era ?? "")
		.trim()
		.replace(/[\\/:*?"<>|\s]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 24);
	return safeEra ? `沙盘快照-${safeEra}-${stamp}.json` : `沙盘快照-${stamp}.json`;
}

function navigateViewport(
	event: ReactKeyboardEvent<HTMLDivElement>,
	viewport: ViewportTransform,
	change: (next: ViewportTransform) => void,
) {
	if (event.target !== event.currentTarget || event.ctrlKey || event.altKey || event.metaKey) return;
	const step = event.shiftKey ? 96 : 32;
	switch (event.key) {
		case "ArrowLeft":
			change({ ...viewport, x: viewport.x + step });
			break;
		case "ArrowRight":
			change({ ...viewport, x: viewport.x - step });
			break;
		case "ArrowUp":
			change({ ...viewport, y: viewport.y + step });
			break;
		case "ArrowDown":
			change({ ...viewport, y: viewport.y - step });
			break;
		case "+":
		case "=":
			change(zoomCentered(viewport, 1.25));
			break;
		case "-":
			change(zoomCentered(viewport, 1 / 1.25));
			break;
		case "Home":
			change(DEFAULT_VIEWPORT);
			break;
		default:
			return;
	}
	event.preventDefault();
}

/** 可滚轮缩放（50%~500%）与指针拖拽平移的高清图集视口 */
function ZoomableMapStage({
	fill = false,
	single = false,
	src,
	label,
	viewport,
	onViewportChange,
	onRevealOriginal,
	onDeleteMap,
	hasSnapshots,
	onSwitchToSandbox,
}: {
	fill?: boolean;
	single?: boolean;
	src: string | null;
	label: string;
	viewport: ViewportTransform;
	onViewportChange: (next: ViewportTransform) => void;
	onRevealOriginal?: () => void;
	onDeleteMap?: () => void;
	hasSnapshots?: boolean;
	onSwitchToSandbox?: () => void;
}) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const imgRef = useRef<HTMLImageElement>(null);
	const [cover, setCover] = useState(1);
	const measureCover = useCallback(() => {
		const el = containerRef.current;
		const img = imgRef.current;
		if (el && img)
			setCover(
				fillImageFactor(
					{ width: img.naturalWidth, height: img.naturalHeight },
					{ width: el.clientWidth, height: el.clientHeight },
				),
			);
	}, []);

	useEffect(() => {
		if (!fill || !containerRef.current) return;
		measureCover();
		const observer = new ResizeObserver(measureCover);
		observer.observe(containerRef.current);
		return () => observer.disconnect();
	}, [fill, measureCover]);
	const draggingRef = useRef(false);
	const pointerIdRef = useRef<number | null>(null);
	const dragOriginRef = useRef({ clientX: 0, clientY: 0, x: 0, y: 0 });
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const [previewFallback, setPreviewFallback] = useState(false);
	const [previewLoaded, setPreviewLoaded] = useState(false);
	const [loadError, setLoadError] = useState(false);

	const effectiveSrc = src ? (previewFallback ? appendPreviewParam(src) : src) : null;

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const factor = event.deltaY < 0 ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
			const next = zoomAtPoint(
				viewportRef.current,
				factor,
				{ clientX: event.clientX, clientY: event.clientY },
				el.getBoundingClientRect(),
			);
			if (next !== viewportRef.current) onViewportChange(next);
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [onViewportChange]);

	const finishDrag = useCallback((el?: HTMLDivElement | null) => {
		if (!draggingRef.current) return;
		draggingRef.current = false;
		const pid = pointerIdRef.current;
		pointerIdRef.current = null;
		const target = el ?? containerRef.current;
		if (target && pid !== null && target.hasPointerCapture(pid)) {
			target.releasePointerCapture(pid);
		}
	}, []);

	useEffect(() => {
		const onRelease = () => finishDrag();
		window.addEventListener("blur", onRelease);
		document.addEventListener("visibilitychange", onRelease);
		return () => {
			window.removeEventListener("blur", onRelease);
			document.removeEventListener("visibilitychange", onRelease);
		};
	}, [finishDrag]);

	const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (e.button !== 0 || !effectiveSrc || loadError) return;
		if ((e.target as HTMLElement).closest("button")) return;
		draggingRef.current = true;
		pointerIdRef.current = e.pointerId;
		dragOriginRef.current = {
			clientX: e.clientX,
			clientY: e.clientY,
			x: viewportRef.current.x,
			y: viewportRef.current.y,
		};
		e.currentTarget.setPointerCapture(e.pointerId);
		e.preventDefault();
	};

	const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (!draggingRef.current) return;
		if (e.buttons === 0) {
			finishDrag(e.currentTarget);
			return;
		}
		onViewportChange({
			scale: viewportRef.current.scale,
			x: dragOriginRef.current.x + (e.clientX - dragOriginRef.current.clientX),
			y: dragOriginRef.current.y + (e.clientY - dragOriginRef.current.clientY),
		});
	};

	return (
		<div
			ref={containerRef}
			role="application"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the map is keyboard-operated with arrows, zoom and Home
			tabIndex={0}
			aria-description="方向键平移，加减键缩放，Home 复位"
			onKeyDown={(event) => navigateViewport(event, viewport, onViewportChange)}
			aria-label={`${label}视口`}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={(e) => finishDrag(e.currentTarget)}
			onPointerCancel={(e) => finishDrag(e.currentTarget)}
			onLostPointerCapture={(e) => finishDrag(e.currentTarget)}
			onDoubleClick={() => onViewportChange(toggleDoubleClickZoom(viewportRef.current))}
			className="relative flex h-full min-h-0 w-full flex-1 cursor-grab items-center justify-center overflow-hidden bg-hover/50 active:cursor-grabbing"
			style={{ touchAction: "none" }}
		>
			<div
				hidden={single && !(previewFallback && previewLoaded && !loadError)}
				className="pointer-events-none absolute top-2 left-2 z-10 flex items-center gap-1.5 rounded-md bg-canvas/85 px-2 py-0.5 text-ui-11 font-medium text-ink shadow-soft backdrop-blur-xs"
			>
				{!single && <span>{label}</span>}
				{previewFallback && previewLoaded && !loadError && (
					<>
						<span className="rounded bg-hover px-1 py-0.2 text-ui-10 font-normal text-ink-dim">
							超大图预览
						</span>
						{onRevealOriginal && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={(e) => {
									e.stopPropagation();
									onRevealOriginal();
								}}
								className="pointer-events-auto rounded border border-border bg-surface px-1.5 py-0.2 text-ui-10 font-normal text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								定位原图
							</button>
						)}
					</>
				)}
			</div>
			{!effectiveSrc ? (
				<span className="text-ui-12 text-ink-faint">未选择地图</span>
			) : loadError ? (
				<div className="flex max-w-sm flex-col items-center gap-2.5 px-4 text-center">
					<p className="text-ui-12 font-medium text-err">地图图像过大或格式特殊，当前窗口无法直接解码</p>
					<div className="flex flex-wrap items-center justify-center gap-2">
						{onRevealOriginal && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={onRevealOriginal}
								className="rounded-lg bg-ink px-3 py-1.5 text-ui-11 font-medium text-on-ink transition-opacity hover:opacity-90"
							>
								在文件夹中定位原图（用系统看图器打开）
							</button>
						)}
						{onDeleteMap && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={onDeleteMap}
								className="rounded-lg border border-err/40 bg-err/8 px-3 py-1.5 text-ui-11 text-err transition-colors hover:bg-err/15"
							>
								删除此图
							</button>
						)}
						{hasSnapshots && onSwitchToSandbox && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={onSwitchToSandbox}
								className="rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								切到动态沙盘
							</button>
						)}
					</div>
				</div>
			) : (
				<>
					{previewFallback && !previewLoaded && (
						<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-canvas/55 px-4 text-center text-ui-12 text-ink-dim backdrop-blur-xs">
							正在为超大尺寸地图生成流畅预览…
						</div>
					)}
					<img
						ref={imgRef}
						src={effectiveSrc}
						alt={label}
						draggable={false}
						onLoad={() => {
							if (fill) measureCover();
							if (previewFallback) setPreviewLoaded(true);
						}}
						onError={() => {
							if (!previewFallback && isWenyouAssetUrl(src)) {
								setPreviewFallback(true);
								setPreviewLoaded(false);
							} else {
								setLoadError(true);
							}
						}}
						className="h-full w-full select-none object-contain will-change-transform"
						style={{
							transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale * (fill ? cover : 1)})`,
							transformOrigin: "center center",
						}}
					/>
				</>
			)}
		</div>
	);
}

/** 卷帘比对视口：指针锚点滚轮缩放 + 防粘滞拖拽平移与垂直卷帘线 + 双图比例对齐检查 */
function SliderCompareStage({
	leftSrc,
	rightSrc,
	leftLabel,
	rightLabel,
	viewport,
	onViewportChange,
	onRevealLeft,
	onRevealRight,
	onDeleteLeft,
	hasSnapshots,
	onSwitchToSandbox,
}: {
	leftSrc: string | null;
	rightSrc: string | null;
	leftLabel: string;
	rightLabel: string;
	viewport: ViewportTransform;
	onViewportChange: (next: ViewportTransform) => void;
	onRevealLeft?: () => void;
	onRevealRight?: () => void;
	onDeleteLeft?: () => void;
	hasSnapshots?: boolean;
	onSwitchToSandbox?: () => void;
}) {
	const [splitPct, setSplitPct] = useState(50);
	const [leftDims, setLeftDims] = useState<ImageDimensions | null>(null);
	const [rightDims, setRightDims] = useState<ImageDimensions | null>(null);
	const [leftPreviewFallback, setLeftPreviewFallback] = useState(false);
	const [leftPreviewLoaded, setLeftPreviewLoaded] = useState(false);
	const [rightPreviewFallback, setRightPreviewFallback] = useState(false);
	const [rightPreviewLoaded, setRightPreviewLoaded] = useState(false);
	const [leftError, setLeftError] = useState(false);
	const [rightError, setRightError] = useState(false);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const viewportRef = useRef(viewport);
	viewportRef.current = viewport;
	const draggingRef = useRef<"pan" | "split" | null>(null);
	const pointerIdRef = useRef<number | null>(null);
	const dragOriginRef = useRef({ clientX: 0, clientY: 0, x: 0, y: 0 });

	const effectiveLeftSrc = leftSrc ? (leftPreviewFallback ? appendPreviewParam(leftSrc) : leftSrc) : null;
	const effectiveRightSrc = rightSrc
		? rightPreviewFallback
			? appendPreviewParam(rightSrc)
			: rightSrc
		: null;

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const factor = event.deltaY < 0 ? WHEEL_ZOOM_STEP : 1 / WHEEL_ZOOM_STEP;
			const next = zoomAtPoint(
				viewportRef.current,
				factor,
				{ clientX: event.clientX, clientY: event.clientY },
				el.getBoundingClientRect(),
			);
			if (next !== viewportRef.current) onViewportChange(next);
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [onViewportChange]);

	const finishDrag = useCallback((el?: HTMLDivElement | null) => {
		if (!draggingRef.current) return;
		draggingRef.current = null;
		const pid = pointerIdRef.current;
		pointerIdRef.current = null;
		const target = el ?? containerRef.current;
		if (target && pid !== null && target.hasPointerCapture(pid)) {
			target.releasePointerCapture(pid);
		}
	}, []);

	useEffect(() => {
		const onRelease = () => finishDrag();
		window.addEventListener("blur", onRelease);
		document.addEventListener("visibilitychange", onRelease);
		return () => {
			window.removeEventListener("blur", onRelease);
			document.removeEventListener("visibilitychange", onRelease);
		};
	}, [finishDrag]);

	const updateSplitFromClientX = (clientX: number) => {
		const rect = containerRef.current?.getBoundingClientRect();
		if (!rect || rect.width <= 0) return;
		const pct = ((clientX - rect.left) / rect.width) * 100;
		setSplitPct(Math.max(4, Math.min(96, Math.round(pct * 10) / 10)));
	};

	const aspectInfo = useMemo(() => compareImageAspects(leftDims, rightDims), [leftDims, rightDims]);

	const transformStyle = {
		transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
		transformOrigin: "center center",
	};

	const hasAnyError = leftError || rightError;
	const generatingPreview =
		(leftPreviewFallback && !leftPreviewLoaded && !leftError) ||
		(rightPreviewFallback && !rightPreviewLoaded && !rightError);

	return (
		<div
			ref={containerRef}
			role="application"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the map is keyboard-operated with arrows, zoom and Home
			tabIndex={0}
			aria-description="方向键平移，加减键缩放，Home 复位"
			onKeyDown={(event) => navigateViewport(event, viewport, onViewportChange)}
			aria-label="地图卷帘比对"
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				if ((e.target as HTMLElement).closest("button")) return;
				const isSplit = (e.target as HTMLElement).closest("[data-slider-divider]") !== null;
				draggingRef.current = isSplit ? "split" : "pan";
				pointerIdRef.current = e.pointerId;
				dragOriginRef.current = {
					clientX: e.clientX,
					clientY: e.clientY,
					x: viewportRef.current.x,
					y: viewportRef.current.y,
				};
				e.currentTarget.setPointerCapture(e.pointerId);
				e.preventDefault();
			}}
			onPointerMove={(e) => {
				if (!draggingRef.current) return;
				if (e.buttons === 0) {
					finishDrag(e.currentTarget);
					return;
				}
				if (draggingRef.current === "split") {
					updateSplitFromClientX(e.clientX);
				} else {
					onViewportChange({
						scale: viewportRef.current.scale,
						x: dragOriginRef.current.x + (e.clientX - dragOriginRef.current.clientX),
						y: dragOriginRef.current.y + (e.clientY - dragOriginRef.current.clientY),
					});
				}
			}}
			onPointerUp={(e) => finishDrag(e.currentTarget)}
			onPointerCancel={(e) => finishDrag(e.currentTarget)}
			onLostPointerCapture={(e) => finishDrag(e.currentTarget)}
			onDoubleClick={(e) => {
				if ((e.target as HTMLElement).closest("[data-slider-divider]")) return;
				onViewportChange(toggleDoubleClickZoom(viewportRef.current));
			}}
			className="relative flex h-full min-h-0 w-full flex-1 cursor-grab overflow-hidden bg-hover/50 active:cursor-grabbing"
			style={{ touchAction: "none" }}
		>
			{effectiveRightSrc && !rightError && (
				<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
					<img
						src={effectiveRightSrc}
						alt={rightLabel}
						draggable={false}
						onLoad={(e) => {
							if (rightPreviewFallback) setRightPreviewLoaded(true);
							setRightDims({
								width: e.currentTarget.naturalWidth,
								height: e.currentTarget.naturalHeight,
							});
						}}
						onError={() => {
							if (!rightPreviewFallback && isWenyouAssetUrl(rightSrc)) {
								setRightPreviewFallback(true);
								setRightPreviewLoaded(false);
							} else {
								setRightError(true);
							}
						}}
						className="h-full w-full select-none object-contain will-change-transform"
						style={transformStyle}
					/>
				</div>
			)}
			{effectiveLeftSrc && !leftError && (
				<div
					className="pointer-events-none absolute inset-0 flex items-center justify-center"
					style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
				>
					<img
						src={effectiveLeftSrc}
						alt={leftLabel}
						draggable={false}
						onLoad={(e) => {
							if (leftPreviewFallback) setLeftPreviewLoaded(true);
							setLeftDims({
								width: e.currentTarget.naturalWidth,
								height: e.currentTarget.naturalHeight,
							});
						}}
						onError={() => {
							if (!leftPreviewFallback && isWenyouAssetUrl(leftSrc)) {
								setLeftPreviewFallback(true);
								setLeftPreviewLoaded(false);
							} else {
								setLeftError(true);
							}
						}}
						className="h-full w-full select-none object-contain will-change-transform"
						style={transformStyle}
					/>
				</div>
			)}

			{generatingPreview && (
				<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-canvas/55 px-4 text-center text-ui-12 text-ink-dim backdrop-blur-xs">
					正在为超大尺寸地图生成流畅预览…
				</div>
			)}

			{hasAnyError && (
				<div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-canvas/75 px-4 text-center backdrop-blur-xs">
					<p className="text-ui-12 font-medium text-err">
						地图图像过大或格式特殊，当前窗口无法直接解码
						{leftError && rightError ? "" : leftError ? `（左图：${leftLabel}）` : `（右图：${rightLabel}）`}
					</p>
					<div className="flex flex-wrap items-center justify-center gap-2">
						{(leftError ? onRevealLeft : onRevealRight) && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={leftError ? onRevealLeft : onRevealRight}
								className="rounded-lg bg-ink px-3 py-1.5 text-ui-11 font-medium text-on-ink transition-opacity hover:opacity-90"
							>
								在文件夹中定位原图（用系统看图器打开）
							</button>
						)}
						{leftError && onDeleteLeft && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={onDeleteLeft}
								className="rounded-lg border border-err/40 bg-err/8 px-3 py-1.5 text-ui-11 text-err transition-colors hover:bg-err/15"
							>
								删除此图
							</button>
						)}
						{hasSnapshots && onSwitchToSandbox && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={onSwitchToSandbox}
								className="rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								切到动态沙盘
							</button>
						)}
					</div>
				</div>
			)}

			<div className="pointer-events-none absolute top-2 left-2 z-10 flex items-center gap-1.5 rounded-md bg-canvas/85 px-2 py-0.5 text-ui-11 font-medium text-ink shadow-soft">
				<span>左：{leftLabel}</span>
				{leftPreviewFallback && leftPreviewLoaded && !leftError && (
					<>
						<span className="rounded bg-hover px-1 text-ui-10 font-normal text-ink-dim">超大图预览</span>
						{onRevealLeft && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={(e) => {
									e.stopPropagation();
									onRevealLeft();
								}}
								className="pointer-events-auto rounded border border-border bg-surface px-1.5 text-ui-10 font-normal text-ink-2 hover:bg-hover hover:text-ink"
							>
								定位原图
							</button>
						)}
					</>
				)}
			</div>
			<div className="pointer-events-none absolute top-2 right-2 z-10 flex items-center gap-1.5 rounded-md bg-canvas/85 px-2 py-0.5 text-ui-11 font-medium text-ink shadow-soft">
				<span>右：{rightLabel}</span>
				{rightPreviewFallback && rightPreviewLoaded && !rightError && (
					<>
						<span className="rounded bg-hover px-1 text-ui-10 font-normal text-ink-dim">超大图预览</span>
						{onRevealRight && (
							<button
								type="button"
								onPointerDown={(e) => e.stopPropagation()}
								onClick={(e) => {
									e.stopPropagation();
									onRevealRight();
								}}
								className="pointer-events-auto rounded border border-border bg-surface px-1.5 text-ui-10 font-normal text-ink-2 hover:bg-hover hover:text-ink"
							>
								定位原图
							</button>
						)}
					</>
				)}
			</div>

			{aspectInfo?.mismatched && (
				<div className="pointer-events-none absolute bottom-2 left-1/2 z-10 -translate-x-1/2 rounded-md bg-canvas/90 px-2.5 py-0.5 text-ui-10 text-amber-700 shadow-soft dark:text-amber-300">
					两图纵横比差异较大（左 {aspectInfo.leftText} · 右 {aspectInfo.rightText}），已等比居中对齐
				</div>
			)}

			{/* 垂直卷帘拖拽把手 */}
			<div
				data-slider-divider=""
				className="absolute inset-y-0 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize items-center justify-center"
				style={{ left: `${splitPct}%` }}
			>
				<div className="h-full w-0.5 bg-accent shadow-soft" />
				<div className="absolute flex h-7 w-7 items-center justify-center rounded-full border border-accent bg-canvas text-ui-11 font-bold text-accent shadow-pop">
					⇄
				</div>
			</div>
		</div>
	);
}

/** Tab 3 — 地图比对与动态沙盘面板 */
export function AtlasComparePanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const mapMode = useWenyouCanvasStore((s) => s.mapMode);
	const setMapMode = useWenyouCanvasStore((s) => s.setMapMode);
	const leftMapPath = useWenyouCanvasStore((s) => s.leftMapPath);
	const rightMapPath = useWenyouCanvasStore((s) => s.rightMapPath);
	const setLeftMapPath = useWenyouCanvasStore((s) => s.setLeftMapPath);
	const setRightMapPath = useWenyouCanvasStore((s) => s.setRightMapPath);
	const syncViewport = useWenyouCanvasStore((s) => s.syncViewport);
	const setSyncViewport = useWenyouCanvasStore((s) => s.setSyncViewport);
	const pixiUrl = useWenyouCanvasStore((s) => s.pixiUrl);
	const setPixiUrl = useWenyouCanvasStore((s) => s.setPixiUrl);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);

	const rawCwd = unwrapCwdPath(cwd);
	const localWorkspace = Boolean(rawCwd) && !isRemoteCwd(cwd);
	const maps = overview?.maps ?? [];

	const leftMap = useMemo(
		() => maps.find((m) => m.relPath === leftMapPath) ?? maps[0] ?? null,
		[maps, leftMapPath],
	);
	const rightMap = useMemo(
		() => maps.find((m) => m.relPath === rightMapPath) ?? maps[1] ?? maps[0] ?? null,
		[maps, rightMapPath],
	);

	const [leftViewport, setLeftViewport] = useState<ViewportTransform>(DEFAULT_VIEWPORT);
	const [rightViewport, setRightViewport] = useState<ViewportTransform>(DEFAULT_VIEWPORT);

	const [toolsOpen, setToolsOpen] = useState(false);
	const [developerOpen, setDeveloperOpen] = useState(false);
	const [fillSingle, setFillSingle] = useState(false);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const moreRef = useRef<HTMLButtonElement>(null);

	const viewKey = JSON.stringify([cwd, mapMode, leftMap?.relPath, rightMap?.relPath]);
	const previousView = useRef(viewKey);
	useEffect(() => {
		if (previousView.current === viewKey) return;
		previousView.current = viewKey;
		setToolsOpen(false);
		setLeftViewport(DEFAULT_VIEWPORT);
		setRightViewport(DEFAULT_VIEWPORT);
	}, [viewKey]);

	useEffect(() => {
		if (!toolsOpen) {
			setDeveloperOpen(false);
			return;
		}
		const close = () => setToolsOpen(false);
		const outside = (event: PointerEvent) => {
			if (
				event.target instanceof Element &&
				!toolbarRef.current?.contains(event.target) &&
				!event.target.closest('[role="listbox"]')
			)
				close();
		};
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			close();
			moreRef.current?.focus();
		};
		window.addEventListener("pointerdown", outside, true);
		window.addEventListener("blur", close);
		window.addEventListener("keydown", handleEscape);
		return () => {
			window.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("blur", close);
			window.removeEventListener("keydown", handleEscape);
		};
	}, [toolsOpen]);

	// 结构化快照与差分状态
	const [snapshots, setSnapshots] = useState<MapSnapshotSummary[]>([]);
	const [diffFromPath, setDiffFromPath] = useState<string>("");
	const [diffToPath, setDiffToPath] = useState<string>("");
	const [diffResult, setDiffResult] = useState<MapSnapshotDiffResult | null>(null);
	const [diffExpanded, setDiffExpanded] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [selectedSandboxSnapshot, setSelectedSandboxSnapshot] = useState<string>("");
	const [importingFile, setImportingFile] = useState(false);
	const [deletingAsset, setDeletingAsset] = useState(false);

	// Pixi 沙盘探测与双向桥接状态
	const [pixiDraftUrl, setPixiDraftUrl] = useState(pixiUrl);
	const [pixiNonce, setPixiNonce] = useState(0);
	const [probeMap, setProbeMap] = useState<Record<string, SandboxProbeResult>>({});
	const [probing, setProbing] = useState(false);
	const [bridgeReady, setBridgeReady] = useState(false);
	const [bridgeStatus, setBridgeStatus] = useState<string>("等待沙盘连接");
	const [selectionHint, setSelectionHint] = useState<string | null>(null);
	const [bridgeBusy, setBridgeBusy] = useState(false);
	const [blankSession, setBlankSession] = useState<string | null>(null);
	const [failedPreview, setFailedPreview] = useState<string | null>(null);
	const [fillPreview, setFillPreview] = useState(false);
	const mountedRef = useRef(true);
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;
	const worldGenRef = useRef(0);
	const bridgeReadyRef = useRef(bridgeReady);
	bridgeReadyRef.current = bridgeReady;
	const snapshotsSeqRef = useRef(0);
	const autoRestoreSeqRef = useRef(0);
	const loadSnapshotSeqRef = useRef(0);
	const pendingExportRef = useRef(false);
	const pendingResetRef = useRef<string | null>(null);
	const pendingSnapshotLoadRef = useRef<{ targetCwd: string | null; relPath: string } | null>(null);
	const autoSwitchedSandboxWorldsRef = useRef<Set<string>>(new Set());
	const pendingImageTheaterRef = useRef<{
		targetCwd: string | null;
		name: string;
		imageUrl: string;
		imageRelPath: string;
		gridPreset: "coarse" | "standard" | "fine";
	} | null>(null);
	const autoRestoredKeyRef = useRef<string | null>(null);
	const silentAutoLoadRef = useRef(false);
	const intentionallyEmptyKeyRef = useRef<string | null>(null);
	const bridgeTimerRef = useRef<number | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const sandboxSessionKeyRef = useRef("");

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const clearBridgeTimer = useCallback(() => {
		if (bridgeTimerRef.current !== null) {
			window.clearTimeout(bridgeTimerRef.current);
			bridgeTimerRef.current = null;
		}
	}, []);

	const armBridgeTimeout = useCallback(
		(timeoutMessage: string) => {
			clearBridgeTimer();
			bridgeTimerRef.current = window.setTimeout(() => {
				bridgeTimerRef.current = null;
				pendingExportRef.current = false;
				pendingResetRef.current = null;
				setBridgeBusy(false);
				setBridgeStatus(timeoutMessage);
			}, 8000);
		},
		[clearBridgeTimer],
	);

	useEffect(() => clearBridgeTimer, [clearBridgeTimer]);

	// 切换世界时清空桥接状态和快照列表；已确认的清空标记只写回原工作区。
	useEffect(() => {
		if (cwd !== cwdRef.current) return;
		worldGenRef.current += 1;
		snapshotsSeqRef.current += 1;
		pendingImageTheaterRef.current = null;
		pendingSnapshotLoadRef.current = null;
		intentionallyEmptyKeyRef.current = null;
		setBridgeStatus("等待沙盘连接");
		setSnapshots([]);
		setDiffFromPath("");
		setDiffToPath("");
		setDiffResult(null);
		setDiffError(null);
		setSelectedSandboxSnapshot("");
	}, [cwd]);

	useEffect(() => {
		setPixiDraftUrl(pixiUrl);
	}, [pixiUrl]);

	const reloadSnapshots = useCallback(async () => {
		const targetCwd = cwd;
		const seq = ++snapshotsSeqRef.current;
		if (!targetCwd) {
			setSnapshots([]);
			return;
		}
		try {
			const list = (await getExecutionApi(targetCwd).wenyouListMapSnapshots({ cwd: targetCwd })).filter(
				(s) => !s.intentionallyEmpty,
			);
			if (seq !== snapshotsSeqRef.current || cwdRef.current !== targetCwd) return;
			setSnapshots(list);
			setDiffFromPath((prev) =>
				prev && list.some((s) => s.relPath === prev)
					? prev
					: (list[list.length - 2]?.relPath ?? list[0]?.relPath ?? ""),
			);
			setDiffToPath((prev) =>
				prev && list.some((s) => s.relPath === prev)
					? prev
					: (list[list.length - 1]?.relPath ?? list[0]?.relPath ?? ""),
			);
			const loadableList = list.filter(isSandboxLoadableSnapshot);
			setSelectedSandboxSnapshot((prev) =>
				prev && loadableList.some((s) => s.relPath === prev)
					? prev
					: (loadableList[loadableList.length - 1]?.relPath ?? ""),
			);
		} catch {
			if (seq !== snapshotsSeqRef.current || cwdRef.current !== targetCwd) return;
			setSnapshots([]);
		}
	}, [cwd]);

	// A new overview can include disk changes even if the selected world is unchanged.
	// biome-ignore lint/correctness/useExhaustiveDependencies: overview refresh invalidates the separate snapshot index
	useEffect(() => {
		void reloadSnapshots();
	}, [reloadSnapshots, overview]);

	useEffect(() => {
		if (!cwd || snapshots.length < 2 || !diffFromPath || !diffToPath || diffFromPath === diffToPath) {
			setDiffResult(null);
			setDiffError(null);
			return;
		}
		let cancelled = false;
		setDiffError(null);
		void getExecutionApi(cwd)
			.wenyouDiffMaps({ cwd, fromRelPath: diffFromPath, toRelPath: diffToPath })
			.then((res) => {
				if (!cancelled) setDiffResult(res);
			})
			.catch((err) => {
				if (!cancelled) {
					setDiffResult(null);
					setDiffError(err instanceof Error ? err.message : String(err));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [cwd, snapshots.length, diffFromPath, diffToPath]);

	const handleLeftViewport = useCallback(
		(next: ViewportTransform) => {
			setLeftViewport(next);
			if (syncViewport) setRightViewport(next);
		},
		[syncViewport],
	);

	const handleRightViewport = useCallback(
		(next: ViewportTransform) => {
			setRightViewport(next);
			if (syncViewport) setLeftViewport(next);
		},
		[syncViewport],
	);

	const adjustZoom = (deltaFactor: number) => {
		const next = zoomCentered(leftViewport, deltaFactor);
		setLeftViewport(next);
		if (syncViewport) setRightViewport(next);
	};

	const resetViewport = () => {
		setLeftViewport(DEFAULT_VIEWPORT);
		setRightViewport(DEFAULT_VIEWPORT);
	};

	const swapMaps = () => {
		const l = leftMap?.relPath ?? null;
		const r = rightMap?.relPath ?? null;
		setLeftMapPath(r);
		setRightMapPath(l);
	};

	const handleRevealMapFile = useCallback(
		async (relPath: string | null | undefined) => {
			if (!rawCwd || !localWorkspace || !relPath) return;
			try {
				await getPi().wenyouRevealFile({ cwd: rawCwd, relPath });
			} catch (error) {
				pushExtensionToast(
					"error",
					`定位地图文件失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			}
		},
		[rawCwd, localWorkspace],
	);

	const handleTrashMapAsset = useCallback(
		async (relPath: string | null | undefined, kind: "map" | "snapshot") => {
			if (!rawCwd || !localWorkspace || !relPath || deletingAsset) return;
			const requestCwd = cwd;
			const requestRawCwd = rawCwd;
			const requestWorldGen = worldGenRef.current;
			setDeletingAsset(true);
			try {
				const res = await getPi().wenyouTrashMapAssetDialog({ cwd: requestRawCwd, relPath });
				if (!mountedRef.current || !res?.trashed) return;
				// 回收站操作属于原工作区；返回时用户可能已经切换世界或选了另一张图。
				if (cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) return;
				if (kind === "map") {
					const current = useWenyouCanvasStore.getState();
					const currentMaps = current.overview?.maps ?? [];
					const currentLeft = currentMaps.find((m) => m.relPath === current.leftMapPath) ?? currentMaps[0];
					const currentRight = currentMaps.find((m) => m.relPath === current.rightMapPath) ?? currentMaps[1] ?? currentMaps[0];
					const remaining = currentMaps.filter((m) => m.relPath !== relPath);
					const fallbackPath = remaining[0]?.relPath ?? null;
					if (current.leftMapPath === relPath || currentLeft?.relPath === relPath) {
						setLeftMapPath(fallbackPath);
					}
					if (current.rightMapPath === relPath || currentRight?.relPath === relPath) {
						setRightMapPath(remaining[1]?.relPath ?? fallbackPath);
					}
					pushExtensionToast("info", "已将地图移入回收站", "司命");
				} else {
					setSelectedSandboxSnapshot((selected) => selected === relPath ? "" : selected);
					pushExtensionToast("info", "已将快照移入回收站", "司命");
				}
				await refreshOverview(requestCwd, { silent: true });
				if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
					return;
				}
				await reloadSnapshots();
			} catch (error) {
				if (!mountedRef.current) return;
				pushExtensionToast(
					"error",
					`删除文件失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			} finally {
				if (mountedRef.current) setDeletingAsset(false);
			}
		},
		[
			rawCwd,
			localWorkspace,
			deletingAsset,
			cwd,
			setLeftMapPath,
			setRightMapPath,
			refreshOverview,
			reloadSnapshots,
		],
	);

	const sanitizedPixiUrl = useMemo(() => sanitizePixiSandboxUrl(pixiUrl), [pixiUrl]);
	const restoreKey = `${cwd ?? ""}::${sanitizedPixiUrl ?? ""}::${pixiNonce}`;
	sandboxSessionKeyRef.current = `${restoreKey}::${mapMode}`;

	const isBuiltinSandbox = useMemo(
		() => Boolean(sanitizedPixiUrl && isBuiltinSandboxUrl(sanitizedPixiUrl)),
		[sanitizedPixiUrl],
	);

	const effectiveWorkspaceKey = useMemo(() => {
		if (!rawCwd) return undefined;
		return isBuiltinSandbox ? rawCwd : buildOpaqueWorkspaceKey(rawCwd);
	}, [rawCwd, isBuiltinSandbox]);

	const targetOrigin = useMemo(() => {
		if (!sanitizedPixiUrl) return null;
		try {
			const u = new URL(sanitizedPixiUrl);
			if (u.protocol === `${WENYOU_SANDBOX_PROTOCOL}:`) {
				return u.origin && u.origin !== "null" ? u.origin : `${WENYOU_SANDBOX_PROTOCOL}://${u.host || "app"}`;
			}
			return u.origin;
		} catch {
			return null;
		}
	}, [sanitizedPixiUrl]);

	const probeSandboxTargets = useCallback(
		async (overrideUrl?: string | null) => {
			const targets = new Set<string>(
				PIXI_SANDBOX_PRESET_URLS.filter((u) => isHttpSandboxUrl(u)).map((u) => new URL(u).toString()),
			);
			const active = overrideUrl ?? sanitizedPixiUrl;
			if (active && isHttpSandboxUrl(active)) {
				targets.add(new URL(active).toString());
			}
			if (targets.size === 0) return;
			setProbing(true);
			try {
				const entries = await Promise.all(
					[...targets].map(async (u) => {
						const res = await getPi().wenyouProbeSandbox({ url: u, timeoutMs: 800 });
						return [u, res] as const;
					}),
				);
				setProbeMap((prev) => {
					const next = { ...prev };
					for (const [u, res] of entries) next[u] = res;
					return next;
				});
			} finally {
				setProbing(false);
			}
		},
		[sanitizedPixiUrl],
	);

	useEffect(() => {
		// 切换世界、沙盘地址或重新加载时，即使模式不变也要作废旧 iframe 的读档和定时器。
		void restoreKey;
		autoRestoreSeqRef.current += 1;
		loadSnapshotSeqRef.current += 1;
		clearBridgeTimer();
		pendingResetRef.current = null;
		pendingExportRef.current = false;
		silentAutoLoadRef.current = false;
		autoRestoredKeyRef.current = null;
		setBridgeBusy(false);
		setBridgeReady(false);
		setBlankSession(null);
		setSelectionHint(null);
		if (mapMode !== "pixi-sandbox") {
			pendingImageTheaterRef.current = null;
			pendingSnapshotLoadRef.current = null;
			return;
		}
	}, [mapMode, restoreKey, clearBridgeTimer]);

	useEffect(() => {
		if (mapMode === "pixi-sandbox" && !isBuiltinSandbox) void probeSandboxTargets();
	}, [mapMode, isBuiltinSandbox, probeSandboxTargets]);

	const activeProbe = sanitizedPixiUrl ? probeMap[sanitizedPixiUrl] : undefined;
	const isHttpTarget = sanitizedPixiUrl ? isHttpSandboxUrl(sanitizedPixiUrl) : false;
	const canMountIframe =
		Boolean(sanitizedPixiUrl) && (isBuiltinSandbox || !isHttpTarget || activeProbe?.reachable === true);

	const iframeMountKey = `${sanitizedPixiUrl ?? ""}::${cwd ?? ""}::${pixiNonce}::${mapMode}::${canMountIframe ? "1" : "0"}`;
	const bridgeToken = useMemo(() => {
		void iframeMountKey;
		return createBridgeToken();
	}, [iframeMountKey]);

	const effectiveIframeSrc = useMemo(() => {
		if (!sanitizedPixiUrl) return null;
		const baseUrl = isBuiltinSandbox ? buildBuiltinSandboxUrl(rawCwd) : sanitizedPixiUrl;
		try {
			const parsed = new URL(baseUrl);
			parsed.searchParams.set("bridgeToken", bridgeToken);
			return parsed.toString();
		} catch {
			return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}bridgeToken=${encodeURIComponent(bridgeToken)}`;
		}
	}, [sanitizedPixiUrl, isBuiltinSandbox, rawCwd, bridgeToken]);

	const sendHostMessage = useCallback(
		(msg: WenyouBridgeHostMessage): boolean => {
			if (!iframeRef.current?.contentWindow || !targetOrigin) return false;
			const payloadWithToken: WenyouBridgeHostMessage = {
				...msg,
				bridgeToken,
			};
			iframeRef.current.contentWindow.postMessage(payloadWithToken, targetOrigin);
			return true;
		},
		[targetOrigin, bridgeToken],
	);

	const dispatchLoadSnapshotByPath = useCallback(
		async (requestCwd: string, requestRelPath: string) => {
			// 手动选中的快照优先。后台自恢复可能仍在读取旧文件，不能随后强制覆盖。
			autoRestoreSeqRef.current += 1;
			autoRestoredKeyRef.current = restoreKey;
			const requestWorldGen = worldGenRef.current;
			const requestSeq = ++loadSnapshotSeqRef.current;
			const requestSessionKey = sandboxSessionKeyRef.current;
			const isStale = () =>
				!mountedRef.current ||
				cwdRef.current !== requestCwd ||
				worldGenRef.current !== requestWorldGen ||
				loadSnapshotSeqRef.current !== requestSeq ||
				sandboxSessionKeyRef.current !== requestSessionKey;
			setBridgeBusy(true);
			try {
				const raw = await getExecutionApi(requestCwd).wenyouReadMapSnapshotRaw({
					cwd: requestCwd,
					relPath: requestRelPath,
				});
				// 异步读取期间若已切换世界、卸载或重建沙盘，立即中止，绝不向新世界 iframe 发送 forceOverwrite load_project
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				const ok = sendHostMessage({
					protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
					type: "load_project",
					requestId: `load-${Date.now()}`,
					payload: {
						fileName: raw.fileName,
						projectJson: raw.content,
						forceOverwrite: true,
					},
				});
				if (!ok) {
					setBridgeBusy(false);
					pushExtensionToast("warning", "沙盘尚未就绪，无法发送快照", "司命");
					return;
				}
				setBridgeStatus(`正在载入 ${raw.fileName}…`);
				armBridgeTimeout("载入快照超时，请确认沙盘已更新至支持桥接的版本");
			} catch (error) {
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				clearBridgeTimer();
				setBridgeBusy(false);
				pushExtensionToast(
					"error",
					`读取快照失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			}
		},
		[sendHostMessage, armBridgeTimeout, clearBridgeTimer, restoreKey],
	);

	const ensureSandboxUrlReady = useCallback(() => {
		if (!sanitizedPixiUrl || (!isBuiltinSandbox && isHttpTarget && activeProbe?.reachable !== true)) {
			setPixiUrl(BUILTIN_PIXI_SANDBOX_URL);
			setPixiDraftUrl(BUILTIN_PIXI_SANDBOX_URL);
		}
	}, [sanitizedPixiUrl, isBuiltinSandbox, isHttpTarget, activeProbe?.reachable, setPixiUrl]);

	const openSnapshotInSandbox = useCallback(
		(relPath: string) => {
			if (!cwd || !relPath) return;
			setSelectedSandboxSnapshot(relPath);
			ensureSandboxUrlReady();
			if (mapMode === "pixi-sandbox" && bridgeReadyRef.current) {
				pendingSnapshotLoadRef.current = null;
				void dispatchLoadSnapshotByPath(cwd, relPath);
			} else {
				pendingSnapshotLoadRef.current = { targetCwd: cwd, relPath };
				setMapMode("pixi-sandbox");
			}
		},
		[cwd, mapMode, ensureSandboxUrlReady, dispatchLoadSnapshotByPath, setMapMode],
	);

	const handleImportMapFile = async () => {
		if (!rawCwd || !localWorkspace || importingFile) return;
		const requestCwd = cwd;
		const requestRawCwd = rawCwd;
		const requestWorldGen = worldGenRef.current;
		setImportingFile(true);
		try {
			const imported = await getPi().wenyouImportMapFileDialog({ cwd: requestRawCwd });
			if (!mountedRef.current || !imported) return;
			pushExtensionToast("info", `已导入至 ${imported.relPath}`, "司命");
			if (cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) return;
			await refreshOverview(requestCwd, { silent: true });
			if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
				return;
			}
			await reloadSnapshots();
			if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
				return;
			}
			if (isStructuredMapPath(imported.relPath)) {
				setSelectedSandboxSnapshot(imported.relPath);
				ensureSandboxUrlReady();
				if (mapMode === "pixi-sandbox" && bridgeReadyRef.current && requestCwd) {
					pendingSnapshotLoadRef.current = null;
					void dispatchLoadSnapshotByPath(requestCwd, imported.relPath);
				} else {
					pendingSnapshotLoadRef.current = { targetCwd: requestCwd, relPath: imported.relPath };
					setMapMode("pixi-sandbox");
				}
			} else {
				setLeftMapPath(imported.relPath);
			}
		} catch (error) {
			if (!mountedRef.current) return;
			pushExtensionToast(
				"error",
				`导入地图失败：${error instanceof Error ? error.message : String(error)}`,
				"司命",
			);
		} finally {
			if (mountedRef.current) setImportingFile(false);
		}
	};

	const dispatchCreateImageTheater = useCallback(
		(req: {
			name: string;
			imageUrl: string;
			imageRelPath: string;
			gridPreset: "coarse" | "standard" | "fine";
		}) => {
			const ok = sendHostMessage({
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "create_image_theater",
				requestId: `img-${Date.now()}`,
				payload: {
					name: req.name,
					imageUrl: req.imageUrl,
					imageRelPath: req.imageRelPath,
					gridPreset: req.gridPreset,
				},
			});
			if (ok) {
				setBridgeBusy(true);
				setBridgeStatus(`正在将「${req.name}」导入动态沙盘…`);
				armBridgeTimeout("导入图片底图超时，请确认沙盘已就绪");
			}
			return ok;
		},
		[sendHostMessage, armBridgeTimeout],
	);

	const flushAutosave = useCallback(
		(targetCwd: string, projectJson: string) => {
			const intentionallyEmpty = projectJson === WENYOU_EMPTY_SANDBOX_CONTENT;
			const requestWorldGen = worldGenRef.current;
			const isSameWorld = () =>
				mountedRef.current && cwdRef.current === targetCwd && worldGenRef.current === requestWorldGen;
			queueSandboxAutosave(targetCwd, async () => {
				// Each accepted payload carries its already-validated destination.
				// Navigation affects only status updates, never the destination or queue order.
				try {
					const saved = await getExecutionApi(targetCwd).wenyouSaveMapSnapshot({
						cwd: targetCwd,
						fileName: WENYOU_ACTIVE_SANDBOX_FILE,
						content: projectJson,
					});
					if (isSameWorld()) {
						setBridgeStatus(intentionallyEmpty ? "已清空并同步当前沙盘" : `已自动同步至 ${saved.relPath}`);
						void reloadSnapshots();
					}
				} catch (err) {
					if (isSameWorld()) {
						const msg = err instanceof Error ? err.message : String(err);
						setBridgeStatus(`自动同步失败：${msg}`);
					}
				}
			});
		},
		[reloadSnapshots],
	);

	const attemptAutoRestoreSnapshot = useCallback(
		async (targetCwd: string, canPreview: boolean) => {
			const seq = ++autoRestoreSeqRef.current;
			const requestWorldGen = worldGenRef.current;
			const requestSessionKey = sandboxSessionKeyRef.current;
			const isStale = () =>
				!mountedRef.current ||
				seq !== autoRestoreSeqRef.current ||
				cwdRef.current !== targetCwd ||
				worldGenRef.current !== requestWorldGen ||
				sandboxSessionKeyRef.current !== requestSessionKey ||
				Boolean(pendingImageTheaterRef.current) ||
				Boolean(pendingSnapshotLoadRef.current) ||
				pendingResetRef.current;
			try {
				const list = await getExecutionApi(targetCwd).wenyouListMapSnapshots({ cwd: targetCwd });
				if (isStale()) return;
				// Deliberately empty is persisted separately from "no autosave yet".
				if (list.some((s) => s.relPath === WENYOU_ACTIVE_SANDBOX_PATH && s.intentionallyEmpty)) return;
				const activeFile = list.find(
					(s) =>
						s.format === "wenyou-project" &&
						(s.relPath === WENYOU_ACTIVE_SANDBOX_PATH || s.name === "active-sandbox"),
				);
				const latestLoadable = [...list]
					.filter(isSandboxLoadableSnapshot)
					.sort((a, b) => b.modifiedAt - a.modifiedAt)[0];
				const target = activeFile ?? latestLoadable;
				if (!target) {
					if (canPreview) setBlankSession(requestSessionKey);
					return;
				}
				const raw = await getExecutionApi(targetCwd).wenyouReadMapSnapshotRaw({
					cwd: targetCwd,
					relPath: target.relPath,
				});
				if (isStale()) return;
				silentAutoLoadRef.current = true;
				const ok = sendHostMessage({
					protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
					type: "load_project",
					requestId: `autoload-${Date.now()}`,
					payload: {
						fileName: raw.fileName,
						projectJson: raw.content,
						forceOverwrite: true,
					},
				});
				if (ok) {
					setBridgeBusy(true);
					setBridgeStatus(`正在恢复上次沙盘：${raw.fileName}…`);
					armBridgeTimeout("自动恢复沙盘超时");
				} else {
					silentAutoLoadRef.current = false;
				}
			} catch (error) {
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				setBridgeStatus(`自动恢复失败：${error instanceof Error ? error.message : String(error)}`);
			}
		},
		[sendHostMessage, armBridgeTimeout],
	);

	const postBridgeContext = useCallback(
		(silent = false) => {
			const ok = sendHostMessage({
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "sync_context",
				payload: {
					worldId: overview?.worldId ?? "",
					worldTitle: overview?.worldTitle ?? "",
					currentEra: overview?.currentEra ?? "",
					...(effectiveWorkspaceKey ? { workspaceKey: effectiveWorkspaceKey } : {}),
				},
			});
			if (ok && !silent) {
				setBridgeStatus(`已发送上下文（${overview?.currentEra ?? "当前"}）`);
			}
		},
		[sendHostMessage, overview?.worldId, overview?.worldTitle, overview?.currentEra, effectiveWorkspaceKey],
	);

	// 已握手状态下，世界 ID / 纪年变化时自动重新同步上下文
	useEffect(() => {
		if (mapMode !== "pixi-sandbox" || !bridgeReady) return;
		postBridgeContext(true);
	}, [mapMode, bridgeReady, postBridgeContext]);

	const handleIframeLoad = useCallback(() => {
		if (!bridgeReadyRef.current) {
			setBridgeStatus("已载入页面，等待沙盘握手…");
		}
		sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "ping",
			requestId: `ping-${Date.now()}`,
		});
		postBridgeContext(true);
	}, [sendHostMessage, postBridgeContext]);

	const handleLoadSnapshotToSandbox = async () => {
		if (!cwd || !selectedSandboxSnapshot || bridgeBusy) return;
		await dispatchLoadSnapshotByPath(cwd, selectedSandboxSnapshot);
	};

	const handleExportSandboxToWorkspace = () => {
		if (!cwd || bridgeBusy) return;
		pendingExportRef.current = true;
		setBridgeBusy(true);
		const ok = sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "request_export_project",
			requestId: `export-${Date.now()}`,
		});
		if (!ok) {
			pendingExportRef.current = false;
			setBridgeBusy(false);
			pushExtensionToast("warning", "沙盘尚未连接", "司命");
			return;
		}
		setBridgeStatus("正在从沙盘导出工程…");
		armBridgeTimeout("导出工程超时，请确认沙盘已更新至支持桥接的版本");
	};

	const handleResetSandbox = () => {
		if (bridgeBusy) return;
		autoRestoreSeqRef.current += 1;
		autoRestoredKeyRef.current = restoreKey;
		pendingSnapshotLoadRef.current = null;
		pendingImageTheaterRef.current = null;
		const requestId = `reset-${Date.now()}`;
		pendingResetRef.current = requestId;
		setBridgeBusy(true);
		const ok = sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "reset_sandbox",
			requestId,
		});
		if (!ok) {
			pendingResetRef.current = null;
			setBridgeBusy(false);
			pushExtensionToast("warning", "沙盘尚未连接", "司命");
			return;
		}
		setBridgeStatus("正在清空沙盘…");
		armBridgeTimeout("清空沙盘超时，请稍后重试");
	};

	useEffect(() => {
		if (mapMode !== "pixi-sandbox") return;
		const matchesWorkspaceKey = (payloadWorkspaceKey?: string): boolean => {
			if (!payloadWorkspaceKey) {
				return isBuiltinSandbox && !rawCwd;
			}
			if (!effectiveWorkspaceKey) return false;
			if (isBuiltinSandbox) {
				return sameDirectoryPath(payloadWorkspaceKey, effectiveWorkspaceKey);
			}
			return payloadWorkspaceKey.trim() === effectiveWorkspaceKey;
		};
		const onMessage = (event: MessageEvent) => {
			if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current.contentWindow) return;
			const originOk =
				Boolean(targetOrigin) &&
				(event.origin === targetOrigin ||
					(isBuiltinSandbox &&
						(event.origin.startsWith(`${WENYOU_SANDBOX_PROTOCOL}://`) || event.origin === "null")));
			if (!originOk) return;
			const data = event.data as WenyouBridgeSandboxMessage | null;
			if (!data || data.protocol !== WENYOU_MAP_BRIDGE_PROTOCOL) return;

			switch (data.type) {
				case "ready":
				case "pong": {
					setBridgeReady(true);
					postBridgeContext(true);
					const empty = data.payload.activeMapId === null;
					if (!empty || data.payload.intentionallyEmpty || data.payload.theaterCount > 0)
						setBlankSession(null);
					let intentionalClear = empty && data.payload.intentionallyEmpty === true;
					if (pendingResetRef.current && data.type === "ready") {
						if (data.requestId !== pendingResetRef.current) break;
						clearBridgeTimer();
						pendingResetRef.current = null;
						setBridgeBusy(false);
						// Legacy external sandboxes respond with the matching id and an empty map.
						intentionalClear ||= empty && !isBuiltinSandbox;
						if (!intentionalClear) {
							setBridgeStatus("清空沙盘失败：沙盘未确认已清空");
							break;
						}
					}
					if (data.type === "ready" && intentionalClear) {
						// Cancel a restore already reading a file and supersede older queued saves.
						autoRestoreSeqRef.current += 1;
						loadSnapshotSeqRef.current += 1;
						setBridgeBusy(false);
						autoRestoredKeyRef.current = restoreKey;
						setSelectionHint(null);
						setBridgeStatus("已清空当前沙盘");
						if (
							cwd &&
							matchesWorkspaceKey(data.payload.workspaceKey) &&
							intentionallyEmptyKeyRef.current !== restoreKey
						) {
							intentionallyEmptyKeyRef.current = restoreKey;
							void flushAutosave(cwd, WENYOU_EMPTY_SANDBOX_CONTENT);
						}
					}
					if (data.type === "ready" && !empty) {
						// Non-empty startup is also a completed startup: a later empty update must not reload old data.
						autoRestoredKeyRef.current = restoreKey;
						autoRestoreSeqRef.current += 1;
						intentionallyEmptyKeyRef.current = null;
					}
					const mapPart = data.payload.mapName ? ` · ${data.payload.mapName}` : "";
					if (!intentionalClear) setBridgeStatus(`已握手 v${data.payload.version}${mapPart}`);
					if (pendingImageTheaterRef.current) {
						const req = pendingImageTheaterRef.current;
						pendingImageTheaterRef.current = null;
						if (req.targetCwd === cwdRef.current) {
							autoRestoredKeyRef.current = restoreKey;
							dispatchCreateImageTheater(req);
						}
					} else if (pendingSnapshotLoadRef.current) {
						const req = pendingSnapshotLoadRef.current;
						pendingSnapshotLoadRef.current = null;
						if (req.targetCwd && req.targetCwd === cwdRef.current) {
							autoRestoredKeyRef.current = restoreKey;
							void dispatchLoadSnapshotByPath(req.targetCwd, req.relPath);
						}
					} else if (
						data.type === "ready" &&
						data.payload.activeMapId === null &&
						cwd &&
						autoRestoredKeyRef.current !== restoreKey
					) {
						autoRestoredKeyRef.current = restoreKey;
						void attemptAutoRestoreSnapshot(
							cwd,
							isBuiltinSandbox &&
								data.payload.theaterCount === 0 &&
								matchesWorkspaceKey(data.payload.workspaceKey),
						);
					}
					break;
				}
				case "context_acked": {
					setBridgeReady(true);
					if (!pendingResetRef.current && intentionallyEmptyKeyRef.current !== restoreKey) {
						setBridgeStatus(`上下文已确认（${data.payload.currentEra || overview?.currentEra || "当前"}）`);
					}
					break;
				}
				case "project_loaded": {
					clearBridgeTimer();
					setBridgeBusy(false);
					const wasAutoLoad = silentAutoLoadRef.current;
					silentAutoLoadRef.current = false;
					if (data.payload.ok) {
						setBlankSession(null);
						const name = data.payload.mapName || data.payload.activeMapId || "快照";
						setBridgeStatus(wasAutoLoad ? `已自动恢复沙盘：${name}` : `已载入沙盘：${name}`);
						if (!wasAutoLoad) {
							pushExtensionToast("info", `已载入沙盘：${name}`, "司命");
						}
					} else {
						const reason = data.payload.error || "未知错误";
						setBridgeStatus(`载入失败：${reason}`);
						if (!wasAutoLoad) {
							pushExtensionToast("error", `沙盘载入失败：${reason}`, "司命");
						}
					}
					if (pendingImageTheaterRef.current) {
						const req = pendingImageTheaterRef.current;
						pendingImageTheaterRef.current = null;
						if (req.targetCwd === cwdRef.current) {
							dispatchCreateImageTheater(req);
						}
					}
					break;
				}
				case "image_theater_created": {
					clearBridgeTimer();
					setBridgeBusy(false);
					if (data.payload.ok) {
						setBlankSession(null);
						const name = data.payload.mapName || data.payload.activeMapId || "图片战区";
						const cellPart =
							typeof data.payload.cellCount === "number" ? `（${data.payload.cellCount} 格）` : "";
						setBridgeStatus(`已导入图片沙盘：${name}${cellPart}`);
						pushExtensionToast("info", `已将「${name}」载入动态沙盘${cellPart}`, "司命");
					} else {
						const reason = data.payload.error || "未知错误";
						setBridgeStatus(`导入图片失败：${reason}`);
						pushExtensionToast("error", `导入图片沙盘失败：${reason}`, "司命");
					}
					break;
				}
				case "autosave_project": {
					if (
						!cwd ||
						!matchesWorkspaceKey(data.payload.workspaceKey) ||
						intentionallyEmptyKeyRef.current === restoreKey
					) {
						break;
					}
					if (
						typeof data.payload.projectJson === "string" &&
						data.payload.projectJson.length > 0 &&
						data.payload.projectJson.trim() !== WENYOU_EMPTY_SANDBOX_CONTENT
					) {
						void flushAutosave(cwd, data.payload.projectJson);
					}
					break;
				}
				case "project_exported": {
					clearBridgeTimer();
					const shouldSave = pendingExportRef.current;
					pendingExportRef.current = false;
					setBridgeBusy(false);
					if (!data.payload.ok || !data.payload.projectJson) {
						const reason = data.payload.error || "沙盘未返回工程数据";
						setBridgeStatus(`导出失败：${reason}`);
						pushExtensionToast("error", `沙盘导出失败：${reason}`, "司命");
						break;
					}
					if (!shouldSave || !cwd || !matchesWorkspaceKey(data.payload.workspaceKey)) break;
					const targetCwd = cwd;
					const exportWorldGen = worldGenRef.current;
					const fileName = defaultExportFileName(overview?.currentEra);
					void getExecutionApi(targetCwd)
						.wenyouSaveMapSnapshot({
							cwd: targetCwd,
							fileName,
							content: data.payload.projectJson,
						})
						.then(async (saved) => {
							if (
								!mountedRef.current ||
								cwdRef.current !== targetCwd ||
								worldGenRef.current !== exportWorldGen
							) {
								return;
							}
							setBridgeStatus(`已存回 ${saved.relPath}`);
							pushExtensionToast("info", `沙盘工程已存回 ${saved.relPath}`, "司命");
							await refreshOverview(targetCwd, { silent: true });
							if (
								!mountedRef.current ||
								cwdRef.current !== targetCwd ||
								worldGenRef.current !== exportWorldGen
							) {
								return;
							}
							await reloadSnapshots();
						})
						.catch((err) => {
							if (
								!mountedRef.current ||
								cwdRef.current !== targetCwd ||
								worldGenRef.current !== exportWorldGen
							) {
								return;
							}
							const msg = err instanceof Error ? err.message : String(err);
							setBridgeStatus(`存回失败：${msg}`);
							pushExtensionToast("error", `存回工作区失败：${msg}`, "司命");
						});
					break;
				}
				case "selection_changed": {
					const p = data.payload;
					if (p.kind === "burg") {
						setSelectionHint(`城邦：${p.name}${p.stateName ? `（${p.stateName}）` : ""}`);
					} else {
						setSelectionHint(
							`部队：${p.name}${typeof p.personnel === "number" ? ` · ${p.personnel}人` : ""}`,
						);
					}
					break;
				}
				case "focus_source": {
					if (typeof data.payload.sourceId === "string" && data.payload.sourceId.trim()) {
						void openSourceContext(data.payload.sourceId, data.payload.highlightQuote);
					}
					break;
				}
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [
		mapMode,
		targetOrigin,
		isBuiltinSandbox,
		restoreKey,
		cwd,
		rawCwd,
		effectiveWorkspaceKey,
		overview?.currentEra,
		openSourceContext,
		refreshOverview,
		reloadSnapshots,
		clearBridgeTimer,
		dispatchCreateImageTheater,
		dispatchLoadSnapshotByPath,
		attemptAutoRestoreSnapshot,
		flushAutosave,
		postBridgeContext,
	]);

	const MODES: Array<{ id: WenyouMapMode; label: string }> = [
		{ id: "single", label: "单图精看" },
		{ id: "side-by-side", label: "双屏比对" },
		{ id: "slider", label: "卷帘比对" },
		{ id: "pixi-sandbox", label: "动态沙盘" },
	];

	const loadableSnapshots = useMemo(() => snapshots.filter(isSandboxLoadableSnapshot), [snapshots]);

	// 当某世界仅有结构化 .map/.json 沙盘地图而无静态图片时，首次进入自动切到动态沙盘
	useEffect(() => {
		if (!cwd || overview === null) return;
		if (maps.length === 0 && loadableSnapshots.length > 0 && !autoSwitchedSandboxWorldsRef.current.has(cwd)) {
			autoSwitchedSandboxWorldsRef.current.add(cwd);
			if (mapMode !== "pixi-sandbox") {
				setMapMode("pixi-sandbox");
			}
		}
	}, [cwd, overview, maps.length, loadableSnapshots.length, mapMode, setMapMode]);

	const leftSrc = resolveMapUrl(rawCwd, leftMap);
	const rightSrc = resolveMapUrl(rawCwd, rightMap);

	const handleEditImageInSandbox = () => {
		if (!localWorkspace || !leftMap || !leftSrc) return;
		autoRestoreSeqRef.current += 1;
		pendingImageTheaterRef.current = {
			targetCwd: cwd,
			name: leftMap.name,
			imageUrl: leftSrc,
			imageRelPath: leftMap.relPath,
			gridPreset: "standard",
		};
		if (!sanitizedPixiUrl || (!isBuiltinSandbox && isHttpTarget && activeProbe?.reachable !== true)) {
			setPixiUrl(BUILTIN_PIXI_SANDBOX_URL);
			setPixiDraftUrl(BUILTIN_PIXI_SANDBOX_URL);
		}
		setMapMode("pixi-sandbox");
	};

	const sandbox = mapMode === "pixi-sandbox";
	const preview =
		sandbox &&
		isBuiltinSandbox &&
		localWorkspace &&
		bridgeReady &&
		blankSession === sandboxSessionKeyRef.current &&
		loadableSnapshots.length === 0 &&
		leftMap &&
		leftSrc
			? { map: leftMap, src: leftSrc }
			: null;
	const canCreate =
		preview && /\.(png|jpe?g|webp|svg|gif|bmp)$/i.test(preview.map.relPath) && failedPreview !== preview.src;
	const imageOptions = maps.map((map) => ({
		value: map.relPath,
		label: map.name + (map.yearLabel ? ` (${map.yearLabel})` : ""),
		description: formatFileSize(map.sizeBytes),
	}));
	const snapshotOptions = loadableSnapshots.map((item) => ({
		value: item.relPath,
		label: `${item.name} (${item.format === "fmg-map" ? ".map" : ".json"})`,
		description: formatFileSize(item.sizeBytes),
	}));
	const groupedOptions = [
		...(imageOptions.length && snapshotOptions.length
			? [{ value: "heading-images", label: "静态地图", disabled: true }]
			: []),
		...imageOptions.map((item) => ({ ...item, value: `map:${item.value}` })),
		...(snapshotOptions.length ? [{ value: "heading-maps", label: "沙盘地图", disabled: true }] : []),
		...snapshotOptions.map((item) => ({ ...item, value: `snapshot:${item.value}` })),
	];
	const changeAsset = (value: string) => {
		if (value.startsWith("snapshot:")) {
			const path = value.slice("snapshot:".length);
			if (sandbox) setSelectedSandboxSnapshot(path);
			else openSnapshotInSandbox(path);
		} else if (value.startsWith("map:")) {
			setLeftMapPath(value.slice("map:".length));
			if (sandbox) setMapMode("single");
		}
	};
	const diffOptions = snapshots.map((item) => ({ value: item.relPath, label: item.name }));
	const toolClass =
		"inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40";
	const actionClass =
		"rounded-lg px-2.5 py-2 text-left text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40";
	const trouble = /失败|错误|超时/.test(bridgeStatus);
	const connect = (url: string) => {
		const valid = sanitizePixiSandboxUrl(url.trim());
		setPixiUrl(url.trim());
		if (!valid) return;
		setPixiDraftUrl(valid);
		setPixiNonce((n) => n + 1);
		if (valid === sanitizedPixiUrl && isHttpSandboxUrl(valid)) void probeSandboxTargets(valid);
	};

	return (
		<div className="relative isolate flex h-full min-h-0 flex-col">
			<div
				ref={toolbarRef}
				className={
					sandbox && isBuiltinSandbox
						? "absolute top-2 left-2 z-20 flex h-9 w-[154px] items-center rounded-lg bg-surface/95 p-1 shadow-pop"
						: "relative z-20 flex shrink-0 items-center gap-1 bg-canvas px-2 py-1"
				}
			>
				<Select
					ariaLabel="地图模式"
					value={mapMode}
					options={MODES.map((mode) => ({ value: mode.id, label: mode.label }))}
					variant="ghost"
					className="h-7 min-w-0 max-w-[92px] shrink px-1.5!"
					onChange={(value) => setMapMode(value as WenyouMapMode)}
				/>
				{sandbox ? (
					<button
						type="button"
						disabled={!bridgeReady || bridgeBusy || !cwd || !!preview}
						onClick={handleExportSandboxToWorkspace}
						className={`${toolClass} relative ml-auto w-7`}
						title={`存回工作区 · ${bridgeStatus}`}
					>
						<DownloadIcon size={15} />
						<span className="sr-only">存回工作区</span>
						<span
							aria-hidden
							className={`absolute top-0.5 right-0.5 size-1.5 rounded-full ${trouble ? "bg-err" : bridgeBusy || !bridgeReady ? "bg-ink-faint" : "bg-ok"}`}
						/>
					</button>
				) : (
					<>
						<div className="flex min-w-0 flex-1 items-center gap-1">
							{groupedOptions.length > 0 && (
								<Select
									ariaLabel="选择主图或左侧地图"
									variant="ghost"
									className="h-7 min-w-0 px-1.5!"
									value={leftMap ? `map:${leftMap.relPath}` : "选择地图"}
									options={groupedOptions}
									onChange={changeAsset}
								/>
							)}
							{mapMode !== "single" && imageOptions.length > 0 && (
								<>
									<button
										type="button"
										onClick={swapMaps}
										className={`${toolClass} w-6`}
										title="交换左右地图"
										aria-label="交换左右地图"
									>
										⇄
									</button>
									<Select
										ariaLabel="选择右侧比对地图"
										variant="ghost"
										className="h-7 min-w-0 px-1.5!"
										value={rightMap?.relPath ?? ""}
										options={imageOptions}
										onChange={setRightMapPath}
									/>
								</>
							)}
						</div>
						{leftMap && (
							<>
								<button
									type="button"
									onClick={() => adjustZoom(1 / 1.25)}
									className={`${toolClass} w-6`}
									aria-label="缩小地图"
								>
									−
								</button>
								<button
									type="button"
									onClick={resetViewport}
									title="复位缩放与位置"
									className={`${toolClass} w-11 tabular-nums`}
								>
									{Math.round(leftViewport.scale * 100)}%
								</button>
								<button
									type="button"
									onClick={() => adjustZoom(1.25)}
									className={`${toolClass} w-6`}
									aria-label="放大地图"
								>
									+
								</button>
								{mapMode === "single" && (
									<button
										type="button"
										onClick={() => {
											setFillSingle(!fillSingle);
											resetViewport();
										}}
										className={toolClass}
										title={fillSingle ? "查看完整地图" : "等比铺满视口，可拖动查看边缘"}
									>
										{fillSingle ? "全图" : "铺满"}
									</button>
								)}
							</>
						)}
					</>
				)}
				<button
					type="button"
					aria-label="地图操作"
					ref={moreRef}
					aria-expanded={toolsOpen}
					title="地图操作"
					className={`${toolClass} ml-auto w-7 ${toolsOpen ? "bg-hover" : ""}`}
					onClick={() => setToolsOpen(!toolsOpen)}
				>
					<MoreIcon size={16} />
				</button>

				{toolsOpen && (
					<section
						aria-label="地图操作面板"
						className={`absolute top-full z-30 mt-1 grid w-80 max-w-[calc(100vw-32px)] gap-1 overflow-y-auto rounded-xl bg-surface p-2 shadow-pop ${sandbox ? "left-0" : "right-2"}`}
						style={{ maxHeight: "min(62vh, 440px)" }}
					>
						{sandbox ? (
							<>
								<div className="px-2.5 py-1.5 text-ui-11 break-all text-ink-dim">
									{bridgeStatus}
									{selectionHint ? ` · ${selectionHint}` : ""}
								</div>
								{canMountIframe && groupedOptions.length > 0 && (
									<Select
										ariaLabel="选择要载入沙盘的工作区快照"
										value={selectedSandboxSnapshot ? `snapshot:${selectedSandboxSnapshot}` : "选择地图"}
										options={groupedOptions}
										onChange={changeAsset}
									/>
								)}
								{canMountIframe && loadableSnapshots.length > 0 && (
									<div className="flex justify-between">
										<button
											type="button"
											disabled={!bridgeReady || bridgeBusy || !selectedSandboxSnapshot}
											onClick={() => {
												setToolsOpen(false);
												void handleLoadSnapshotToSandbox();
											}}
											className={`${actionClass} text-accent`}
										>
											载入快照
										</button>
										{localWorkspace && selectedSandboxSnapshot && (
											<button
												type="button"
												disabled={deletingAsset}
												onClick={() => void handleTrashMapAsset(selectedSandboxSnapshot, "snapshot")}
												className={`${actionClass} hover:text-err`}
												title="将选中快照移入系统回收站"
											>
												删除快照
											</button>
										)}
									</div>
								)}
								{canMountIframe && (
									<button
										type="button"
										disabled={!bridgeReady || bridgeBusy}
										onClick={handleResetSandbox}
										className={`${actionClass} hover:text-err`}
										title="清空当前战区缓存与自动暂存，保留历史快照"
									>
										清空沙盘
									</button>
								)}
								<div className="fade-rule" />
								<button
									type="button"
									className={actionClass}
									aria-expanded={developerOpen}
									onClick={() => setDeveloperOpen(!developerOpen)}
								>
									<GearIcon className="mr-1.5 inline" />
									开发者设置
								</button>
								{developerOpen && (
									<div className="grid gap-2 px-1 pb-1">
										<div className="flex flex-wrap gap-1">
											{PIXI_SANDBOX_PRESET_URLS.map((preset) => {
												const url = new URL(preset);
												const active = sanitizedPixiUrl === url.toString();
												const probe = probeMap[url.toString()];
												return (
													<button
														key={preset}
														type="button"
														className={`${toolClass} ${active ? "bg-hover text-accent" : ""}`}
														aria-pressed={active}
														onClick={() => connect(preset)}
														title={probe?.reachable ? `在线 · ${probe.latencyMs}ms` : url.toString()}
													>
														{isBuiltinSandboxUrl(preset) ? "内置沙盘" : `:${url.port}`}
													</button>
												);
											})}
										</div>
										<input
											type="url"
											aria-label="沙盘服务地址"
											value={pixiDraftUrl}
											onChange={(event) => setPixiDraftUrl(event.target.value)}
											onKeyDown={(event) => {
												if (event.key === "Enter") connect(pixiDraftUrl);
											}}
											placeholder={BUILTIN_PIXI_SANDBOX_URL}
											className="min-w-0 rounded-lg bg-hover px-2 py-1.5 text-ui-12 text-ink"
										/>
										<div className="flex flex-wrap gap-1">
											<button
												type="button"
												disabled={probing}
												className={toolClass}
												onClick={() => connect(pixiDraftUrl)}
											>
												{probing ? "检测中…" : isBuiltinSandboxUrl(pixiDraftUrl) ? "刷新" : "连接"}
											</button>
											<button
												type="button"
												disabled={!bridgeReady}
												className={toolClass}
												onClick={() => postBridgeContext(false)}
											>
												同步上下文
											</button>
											{sanitizedPixiUrl && !isBuiltinSandbox && (
												<button
													type="button"
													onClick={() => void getPi().openExternal({ url: sanitizedPixiUrl })}
													className={toolClass}
												>
													外部打开
												</button>
											)}
										</div>
									</div>
								)}
							</>
						) : (
							<>
								{mapMode === "side-by-side" && (
									<button
										type="button"
										aria-pressed={syncViewport}
										onClick={() => {
											setSyncViewport(!syncViewport);
											if (!syncViewport) setRightViewport(leftViewport);
										}}
										className={actionClass}
									>
										{syncViewport ? "取消同步缩放与平移" : "同步缩放与平移"}
									</button>
								)}
								{localWorkspace && leftMap && leftSrc && (
									<button
										type="button"
										onClick={handleEditImageInSandbox}
										className={`${actionClass} text-accent`}
									>
										在沙盘中编辑此图
									</button>
								)}
								{localWorkspace && (
									<button
										type="button"
										disabled={importingFile}
										onClick={() => void handleImportMapFile()}
										className={actionClass}
									>
										{importingFile ? "导入中…" : "导入地图"}
									</button>
								)}
								{localWorkspace && leftMap && (
									<>
										<button
											type="button"
											className={actionClass}
											onClick={() => void handleRevealMapFile(leftMap.relPath)}
										>
											定位原图
										</button>
										<button
											type="button"
											disabled={deletingAsset}
											onClick={() => void handleTrashMapAsset(leftMap.relPath, "map")}
											className={`${actionClass} hover:text-err`}
											title="将当前地图移入系统回收站"
										>
											删除此图
										</button>
									</>
								)}
								<div className="px-2.5 py-1 text-ui-11 text-ink-dim">
									滚轮缩放 · 拖动平移 · 双击放大或复位
								</div>
							</>
						)}
						{!sandbox && snapshots.length >= 2 && (
							<>
								<div className="fade-rule" />
								<button
									type="button"
									className={actionClass}
									aria-expanded={diffExpanded}
									onClick={() => setDiffExpanded(!diffExpanded)}
								>
									{diffExpanded ? "收起差分" : "对比两期快照"}
								</button>
								{diffExpanded && (
									<div className="grid gap-2 px-2.5 pb-1 text-ui-11 text-ink-2">
										<div className="flex min-w-0 items-center gap-1">
											<Select
												ariaLabel="前期快照"
												className="min-w-0 flex-1"
												value={diffFromPath}
												options={diffOptions}
												onChange={setDiffFromPath}
											/>
											<span aria-hidden className="text-ink-faint">
												→
											</span>
											<Select
												ariaLabel="后期快照"
												className="min-w-0 flex-1"
												value={diffToPath}
												options={diffOptions}
												onChange={setDiffToPath}
											/>
										</div>
										<p>
											{diffResult
												? `领土变动 ${diffResult.changedCellCount} 格 · 易手城池 ${diffResult.transferredBurgs.length} 座 · 兵力净变 ${formatSigned(diffResult.netTotalPersonnel)}`
												: diffError
													? `快照差分失败：${diffError}`
													: "请选择两份不同的快照"}
										</p>
										{diffResult && (
											<>
												{diffResult.stateDeltas.slice(0, 6).map((st) => (
													<div
														key={st.stateId}
														className="flex items-center justify-between gap-2 text-ui-11 text-ink-2"
													>
														<span className="truncate font-medium text-ink">{st.stateName}</span>
														<span className="shrink-0 font-mono text-ink-dim">
															地块 {formatSigned(st.netCells)}（+{st.gainedCells}/-{st.lostCells}）· 兵力{" "}
															{formatSigned(st.netPersonnel)}
														</span>
													</div>
												))}
												{diffResult.transferredBurgs.slice(0, 6).map((b) => (
													<div
														key={`${b.burgId}-${b.toStateId}`}
														className="flex items-center justify-between gap-2 text-ui-11 text-ink-dim"
													>
														<span className="truncate">
															{b.burgName}（{b.sector}
															{b.isCapital ? "·都" : ""}
															{b.isPort ? "·港" : ""}）
														</span>
														<span className="shrink-0">
															{b.fromStateName} → {b.toStateName}
														</span>
													</div>
												))}
											</>
										)}
									</div>
								)}
							</>
						)}
					</section>
				)}
			</div>

			<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
				{sandbox ? (
					<>
						{preview && (
							<>
								{failedPreview !== preview.src && (
									<img
										src={preview.src}
										alt={preview.map.name}
										onError={() => setFailedPreview(preview.src)}
										className={`pointer-events-none absolute inset-0 h-full w-full ${fillPreview ? "object-cover" : "object-contain py-12"}`}
									/>
								)}
								<div className="absolute right-2 bottom-2 z-10 flex max-w-[calc(100%-110px)] items-center gap-2 rounded-lg bg-surface/95 p-1 pl-2.5 text-ui-11 shadow-pop">
									<span className="truncate text-ink-2" title={preview.map.name}>
										{failedPreview === preview.src
											? "无法预览，请导入其他地图"
											: canCreate
												? `底图预览 · ${preview.map.name}`
												: "仅供预览，暂不支持此格式建图"}
									</span>
									{failedPreview !== preview.src && (
										<button
											type="button"
											className="wy-btn shrink-0"
											onClick={() => setFillPreview(!fillPreview)}
										>
											{fillPreview ? "全图" : "铺满"}
										</button>
									)}
									{canCreate && (
										<button
											type="button"
											className="wy-primary shrink-0"
											disabled={bridgeBusy}
											onClick={() =>
												dispatchCreateImageTheater({
													name: preview.map.name,
													imageUrl: preview.src,
													imageRelPath: preview.map.relPath,
													gridPreset: "standard",
												})
											}
										>
											用此图建战区
										</button>
									)}
								</div>
							</>
						)}
						{canMountIframe && (trouble || bridgeBusy || selectionHint) && (
							<div
								role="status"
								className={`pointer-events-none absolute bottom-14 left-2 z-10 max-w-[90%] rounded-md bg-surface/95 px-2 py-1 text-ui-11 shadow-soft ${trouble ? "text-err" : "text-ink-2"}`}
							>
								{trouble || bridgeBusy ? bridgeStatus : selectionHint}
							</div>
						)}
						{!sanitizedPixiUrl || !effectiveIframeSrc ? (
							<div className="flex flex-1 items-center justify-center rounded-xl border border-border bg-surface p-6 text-center text-ui-12 text-ink-dim">
								连接地址无效，请在地图操作的开发者设置中切回内置沙盘。
							</div>
						) : !canMountIframe ? (
							<div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-border bg-surface p-6 text-center">
								<p className="text-ui-13 font-medium text-ink">
									{probing ? "正在探测外部调试沙盘服务…" : "未能连接外部沙盘"}
								</p>
								<p className="max-w-sm text-ui-12 text-ink-dim">
									可切回内置沙盘，或在开发者设置里检查连接地址。
								</p>
								<div className="flex flex-wrap items-center justify-center gap-2">
									<button
										type="button"
										onClick={() => {
											setPixiUrl(BUILTIN_PIXI_SANDBOX_URL);
											setPixiDraftUrl(BUILTIN_PIXI_SANDBOX_URL);
											setPixiNonce((n) => n + 1);
										}}
										className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90"
									>
										切回内置沙盘
									</button>
									<button
										type="button"
										disabled={probing}
										onClick={() => void probeSandboxTargets()}
										className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
									>
										{probing ? "检测中…" : "重新检测"}
									</button>
									<button
										type="button"
										onClick={() => void getPi().openExternal({ url: sanitizedPixiUrl })}
										className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink"
									>
										在外部浏览器打开
									</button>
								</div>
							</div>
						) : (
							<iframe
								key={`${sanitizedPixiUrl}::${cwd ?? ""}::${pixiNonce}`}
								ref={iframeRef}
								src={effectiveIframeSrc}
								title="司命 Pixi 互动沙盘"
								sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals"
								onLoad={handleIframeLoad}
								className={`relative min-h-0 w-full flex-1 border-0 scheme-light dark:scheme-dark ${preview ? "bg-transparent" : "bg-[#201f1c]"}`}
							/>
						)}
					</>
				) : maps.length === 0 ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
						<p className="text-ui-14 font-medium text-ink">尚未导入地图</p>
						<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
							导入图片进行对比，或打开 .map 和 .json 快照进入动态沙盘。
						</p>
						<div className="flex flex-wrap items-center justify-center gap-2">
							{loadableSnapshots.length > 0 && (
								<button
									type="button"
									onClick={() => setMapMode("pixi-sandbox")}
									className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90"
								>
									已检测到 {loadableSnapshots.length} 份结构化沙盘地图，点击在动态沙盘中查看
								</button>
							)}
							{localWorkspace && (
								<button
									type="button"
									disabled={importingFile}
									onClick={() => void handleImportMapFile()}
									className={
										loadableSnapshots.length > 0
											? "rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
											: "rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90 disabled:opacity-50"
									}
								>
									{importingFile ? "导入中…" : "导入地图 / 快照"}
								</button>
							)}
							<button
								type="button"
								onClick={() =>
									fillWenyouPrompt(
										"请扫描 05-沙盘与图集/ 与 maps/ 下的地图与快照，调用 wenyou_inspect_map 或 wenyou_open_maps 分析当前疆域与变化。",
									)
								}
								className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								让司命检索并分析地图
							</button>
						</div>
					</div>
				) : !localWorkspace ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-border bg-surface p-6 text-center">
						<p className="text-ui-13 font-medium text-ink">SSH 远端工作区暂不支持本地静态图片直读</p>
						<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
							远端可对比两期快照，或切换到动态沙盘载入工程。在本机打开世界后可以直接编辑图片。
						</p>
					</div>
				) : mapMode === "single" ? (
					<ZoomableMapStage
						key={`left:${leftSrc}`}
						src={leftSrc}
						label={leftMap?.name ?? "主图"}
						single
						fill={fillSingle}
						viewport={leftViewport}
						onViewportChange={handleLeftViewport}
						onRevealOriginal={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
						onDeleteMap={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
						hasSnapshots={loadableSnapshots.length > 0}
						onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
					/>
				) : mapMode === "side-by-side" ? (
					<div className="grid min-h-0 flex-1 grid-cols-2 gap-2.5">
						<ZoomableMapStage
							key={`left:${leftSrc}`}
							src={leftSrc}
							label={leftMap?.name ?? "左图"}
							viewport={leftViewport}
							onViewportChange={handleLeftViewport}
							onRevealOriginal={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
							onDeleteMap={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
							hasSnapshots={loadableSnapshots.length > 0}
							onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
						/>
						<ZoomableMapStage
							key={`right:${rightSrc}`}
							src={rightSrc}
							label={rightMap?.name ?? "右图"}
							viewport={rightViewport}
							onViewportChange={handleRightViewport}
							onRevealOriginal={rightMap ? () => void handleRevealMapFile(rightMap.relPath) : undefined}
							onDeleteMap={rightMap ? () => void handleTrashMapAsset(rightMap.relPath, "map") : undefined}
							hasSnapshots={loadableSnapshots.length > 0}
							onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
						/>
					</div>
				) : (
					<SliderCompareStage
						key={JSON.stringify([leftSrc, rightSrc])}
						leftSrc={leftSrc}
						rightSrc={rightSrc}
						leftLabel={leftMap?.name ?? "前期"}
						rightLabel={rightMap?.name ?? "后期"}
						viewport={leftViewport}
						onViewportChange={handleLeftViewport}
						onRevealLeft={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
						onRevealRight={rightMap ? () => void handleRevealMapFile(rightMap.relPath) : undefined}
						onDeleteLeft={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
						hasSnapshots={loadableSnapshots.length > 0}
						onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
					/>
				)}
			</div>
		</div>
	);
}
