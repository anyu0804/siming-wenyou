import { WENYOU_ASSET_PROTOCOL } from "@percho/shared";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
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

function appendPreviewParam(url: string): string {
	if (url.includes("preview=1")) return url;
	return `${url}${url.includes("?") ? "&" : "?"}preview=1`;
}

function isWenyouAssetUrl(url: string | null): url is string {
	return Boolean(url?.startsWith(`${WENYOU_ASSET_PROTOCOL}://`));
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
export function ZoomableMapStage({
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
export function SliderCompareStage({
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
