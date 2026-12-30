import { polylineLength } from "./battle-geometry";
import { Container, Graphics } from "pixi.js";
import { appStore, tacticalContainer, type TacticalItem } from "./store";
import { isFieldBattleOwner } from "./input-owner";
import { type Pt, clampWidth, measurePolyline, hitTest } from "./tactical-geometry";
import { drawShape, MeasurementView, TacticalLayer } from "./tactical-layer";
import {
	clearTacticalHistory,
	pushTacticalSnapshot,
	canUndoTactical,
	undoTactical,
	deleteSelectedTactical,
} from "./tactical-history";

export {
	computeKmPerPixel,
	formatMeasureDistance,
	measurePolyline,
	resample,
	freehandCenterline,
	sanitizePoints,
	distanceToItem,
} from "./tactical-geometry";
export {
	pushTacticalSnapshot,
	canUndoTactical,
	undoTactical,
	deleteSelectedTactical,
	clearTacticalItems,
} from "./tactical-history";
export { polylineLength };

const PREVIEW_ALPHA = 0.92;
const MIN_POINT_DISTANCE = 2.4;
const MAX_RAW_POINTS = 1400;
/** 箭头是屏幕恒定尺寸：width=1≈城市（进攻城市），width=20≈国家（进攻国家） */
export const invScale = (): number => 1 / Math.max(1e-6, tacticalContainer.worldTransform.a);

let itemsLayer: TacticalLayer;
let previewLayer: Container | null = null;
let previewGfx: Graphics | null = null;
let measureLayer: Container | null = null;
let measurement: MeasurementView | null = null;

let initialized = false;
let drawing = false;
let activePointerId: number | null = null;
let draft: TacticalItem | null = null;
let draftPoints: Pt[] = [];
let previewQueued = false;
let spaceHeld = false;

let measuring = false;
let measurePointerId: number | null = null;
let measurePoints: Pt[] = [];
let lastMeasureSummary = "";
const measureListeners = new Set<(summary: string) => void>();

export function getLastMeasureSummary(): string {
	return lastMeasureSummary;
}

export function subscribeMeasureUpdate(fn: (summary: string) => void): () => void {
	measureListeners.add(fn);
	return () => {
		measureListeners.delete(fn);
	};
}

function notifyMeasureUpdate(summary: string): void {
	lastMeasureSummary = summary;
	for (const fn of measureListeners) fn(summary);
}

export function clearMeasurement(): void {
	measuring = false;
	measurePointerId = null;
	measurePoints = [];
	releaseMeasurement();
	if (lastMeasureSummary !== "") notifyMeasureUpdate("");
}

interface DragState {
	pointerId: number;
	item: TacticalItem;
	start: Pt;
	dx: number;
	dy: number;
	moved: boolean;
}
let dragState: DragState | null = null;
let idCounter = 0;

/**
 * 初始化战术标绘交互层。只接管画布上的左键：
 * - tactical-frontline / tactical-arrow：自由手绘并生成战术图形；
 * - tactical-select：点选、拖动、删除已有图形。
 * 中键 / 右键 / 空格仍由 main.ts 的漫游逻辑处理。
 */
export function initTacticalDrawer(canvasEl: HTMLElement): {
	renderTactical: () => void;
} {
	if (!initialized) {
		initialized = true;

		itemsLayer = new TacticalLayer();
		previewLayer = new Container();
		previewLayer.eventMode = "none";
		previewGfx = new Graphics();
		previewLayer.addChild(previewGfx);
		measureLayer = new Container();
		measureLayer.eventMode = "none";

		tacticalContainer.addChild(itemsLayer.root);
		tacticalContainer.addChild(previewLayer);
		tacticalContainer.addChild(measureLayer);

		// 画布事件
		canvasEl.addEventListener("pointerdown", onPointerDown);
		canvasEl.addEventListener("pointermove", onPointerMove);
		canvasEl.addEventListener("pointerup", onPointerUp);
		canvasEl.addEventListener("pointercancel", (e) => {
			if (dragState && dragState.pointerId !== e.pointerId) return;
			cancelDraft();
		});
		canvasEl.addEventListener("contextmenu", () => cancelDraft());

		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("keyup", onKeyUp);
		window.addEventListener("blur", () => {
			spaceHeld = false;
			cancelDraft();
		});

		// store 事件：其他模块改数据后立即重绘
		appStore.on("tactical-change", () => {
			if (dragState && !appStore.tacticalItems.includes(dragState.item)) cancelDraft();
			renderTactical();
		});
		appStore.on("tactical-selection-change", () => itemsLayer.select(appStore.selectedTacticalId));
		appStore.on("theater:leaving", () => {
			cancelDraft();
			clearMeasurement();
		});
		appStore.on("map:loaded", () => {
			cancelDraft();
			clearMeasurement();
			clearTacticalHistory();
			appStore.emit("tactical-selection-change", null);
		});
		appStore.on("map:cleared", () => {
			cancelDraft();
			clearMeasurement();
			clearTacticalHistory();
			appStore.emit("tactical-selection-change", null);
			renderTactical();
		});
		appStore.on("tactical-mode-change", () => {
			if (drawing || dragState) cancelDraft();
			if (appStore.interactionMode !== "tactical-measure") clearMeasurement();
			updateCursor(canvasEl);
		});
		appStore.on("brush:changed", () => {
			if (drawing || dragState) cancelDraft();
			if (appStore.interactionMode !== "tactical-measure") clearMeasurement();
			updateCursor(canvasEl);
		});
		appStore.on("scale:changed", renderMeasurement);
		// 每帧只更新一次屏幕尺寸相关的笔画、标注锚点与缩放。
		let zoomRedrawQueued = false;
		appStore.on("viewport:zoom", () => {
			if (zoomRedrawQueued) return;
			zoomRedrawQueued = true;
			requestAnimationFrame(() => {
				zoomRedrawQueued = false;
				renderTactical();
				if (drawing) renderPreview();
				renderMeasurement();
			});
		});
	}

	updateCursor(canvasEl);
	renderTactical();
	return { renderTactical };

	// ---------------------------------------------------------------------------
	// 指针交互
	// ---------------------------------------------------------------------------

	/** 与 map-renderer / burg-editor 一致：先扣除画布在页面里的偏移再换算 */
	function toMapPoint(e: PointerEvent): Pt {
		const rect = canvasEl.getBoundingClientRect();
		return appStore.toMapCoords(e.clientX - rect.left, e.clientY - rect.top);
	}

	function onPointerDown(e: PointerEvent) {
		if (e.button !== 0 || spaceHeld || dragState || drawing || measuring) return;
		const mode = appStore.interactionMode;
		if (mode === "tactical-frontline" || mode === "tactical-arrow") {
			beginDraw(e, canvasEl);
		} else if (mode === "tactical-measure") {
			beginMeasure(e, canvasEl);
		} else if (mode === "tactical-select") {
			beginSelect(e, canvasEl);
		}
	}

	function onPointerMove(e: PointerEvent) {
		if (measuring && e.pointerId === measurePointerId) {
			const p = toMapPoint(e);
			if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
			if (e.shiftKey && measurePoints.length >= 1) {
				measurePoints = [measurePoints[0], [p[0], p[1]]];
				renderMeasurement();
			} else {
				const last = measurePoints[measurePoints.length - 1];
				if (
					measurePoints.length < MAX_RAW_POINTS &&
					(!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= MIN_POINT_DISTANCE * invScale())
				) {
					measurePoints.push([p[0], p[1]]);
					renderMeasurement();
				}
			}
			e.preventDefault();
			return;
		}

		if (drawing && e.pointerId === activePointerId && draft) {
			const p = toMapPoint(e);
			if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
			const last = draftPoints[draftPoints.length - 1];
			if (
				draftPoints.length < MAX_RAW_POINTS &&
				(!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= MIN_POINT_DISTANCE * invScale())
			) {
				draftPoints.push([p[0], p[1]]);
				draft.points = draftPoints;
				requestPreview();
			}
			e.preventDefault();
			return;
		}

		if (dragState && e.pointerId === dragState.pointerId) {
			const p = toMapPoint(e);
			if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
			const dx = p[0] - dragState.start[0];
			const dy = p[1] - dragState.start[1];
			if (!dragState.moved && Math.hypot(dx, dy) < 1.2 * invScale()) return;
			dragState.moved = true;
			dragState.dx = dx;
			dragState.dy = dy;
			itemsLayer.translate(dragState.item.id, dx, dy);
			e.preventDefault();
		}
	}

	function onPointerUp(e: PointerEvent) {
		if (measuring && e.pointerId === measurePointerId) {
			finishMeasure(canvasEl, e);
			releasePointer(canvasEl, e.pointerId);
			return;
		}
		if (drawing && e.pointerId === activePointerId) {
			finishDraw(canvasEl, e);
			releasePointer(canvasEl, e.pointerId);
			return;
		}
		if (dragState && e.pointerId === dragState.pointerId) {
			const { item, moved, dx, dy } = dragState;
			dragState = null;
			releasePointer(canvasEl, e.pointerId);
			itemsLayer.translate(item.id, 0, 0);
			if (moved && (dx !== 0 || dy !== 0) && appStore.tacticalItems.includes(item)) {
				pushTacticalSnapshot();
				item.points = item.points.map(([x, y]) => [x + dx, y + dy]);
				appStore.emit("tactical-change");
			}
			updateCursor(canvasEl);
		}
	}

	// ---------------------------------------------------------------------------
	// 绘制流程
	// ---------------------------------------------------------------------------

	function beginDraw(e: PointerEvent, el: HTMLElement) {
		const p = toMapPoint(e);
		if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;

		const mode = appStore.interactionMode;
		const type: TacticalItem["type"] = mode === "tactical-frontline" ? "frontline" : "arrow";
		const label = (appStore.tacticalLabel || "").trim();

		draftPoints = [[p[0], p[1]]];
		draft = {
			id: nextId(),
			type,
			points: draftPoints,
			color: appStore.tacticalColor,
			width: clampWidth(appStore.tacticalWidth),
			label: label || undefined,
			flipSide: !!appStore.tacticalFlip,
			toothStyle: appStore.tacticalToothStyle,
			arrowStyle: appStore.tacticalArrowStyle,
		};
		drawing = true;
		activePointerId = e.pointerId;
		try {
			el.setPointerCapture(e.pointerId);
		} catch {
			/* 某些环境不支持指针捕获，忽略 */
		}
		el.style.cursor = "crosshair";
		e.preventDefault();
		requestPreview();
	}

	function finishDraw(el: HTMLElement, e?: PointerEvent) {
		const inv = invScale();
		if (e) {
			const endPt = toMapPoint(e);
			const last = draftPoints[draftPoints.length - 1];
			if (
				Number.isFinite(endPt[0]) &&
				Number.isFinite(endPt[1]) &&
				(!last || Math.hypot(endPt[0] - last[0], endPt[1] - last[1]) > 0.01 * inv)
			) {
				draftPoints.push([endPt[0], endPt[1]]);
			}
		}

		const item = draft;
		const points = draftPoints
			.filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
			.map((pt) => [pt[0], pt[1]] as Pt);
		const length = polylineLength(points);

		drawing = false;
		activePointerId = null;
		draft = null;
		draftPoints = [];
		if (previewGfx) previewGfx.clear();
		updateCursor(el);

		if (!item || points.length < 2 || length < 8 * inv) return;

		pushTacticalSnapshot();
		item.points = points;
		appStore.tacticalItems.push(item);
		appStore.selectedTacticalId = item.id;
		appStore.emit("tactical-change");
		appStore.emit("tactical-selection-change", item.id);
	}

	function releasePointer(el: HTMLElement, pointerId: number) {
		try {
			if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
		} catch {
			/* ignore */
		}
	}

	function beginMeasure(e: PointerEvent, el: HTMLElement) {
		const p = toMapPoint(e);
		if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;
		measurePoints = [[p[0], p[1]]];
		measuring = true;
		measurePointerId = e.pointerId;
		try {
			el.setPointerCapture(e.pointerId);
		} catch {
			/* ignore */
		}
		el.style.cursor = "crosshair";
		e.preventDefault();
		renderMeasurement();
	}

	function finishMeasure(el: HTMLElement, e?: PointerEvent) {
		if (e) {
			const endPt = toMapPoint(e);
			const last = measurePoints[measurePoints.length - 1];
			if (
				Number.isFinite(endPt[0]) &&
				Number.isFinite(endPt[1]) &&
				(!last || Math.hypot(endPt[0] - last[0], endPt[1] - last[1]) > 0.01 * invScale())
			) {
				if (e.shiftKey && measurePoints.length >= 1) {
					measurePoints = [measurePoints[0], [endPt[0], endPt[1]]];
				} else {
					measurePoints.push([endPt[0], endPt[1]]);
				}
			}
		}
		measuring = false;
		measurePointerId = null;
		updateCursor(el);
		if (measurePoints.length < 2) {
			clearMeasurement();
			return;
		}
		renderMeasurement();
	}

	function renderMeasurement() {
		if (!measureLayer) return;
		if (measurePoints.length < 2) {
			releaseMeasurement();
			if (lastMeasureSummary !== "") notifyMeasureUpdate("");
			return;
		}
		const result = measurePolyline(measurePoints, appStore.mapData?.source.kmPerPixel);
		if (result.text !== lastMeasureSummary) notifyMeasureUpdate(result.text);
		measurement ??= measureLayer.addChild(new MeasurementView());
		measurement.updateDistance(measurePoints, result, invScale());
	}

	function cancelDraft() {
		if (measuring) {
			measuring = false;
			measurePointerId = null;
		}
		if (!drawing && !dragState) return;
		if (drawing && activePointerId !== null) {
			// 指针捕获会在 pointerup 时统一释放，这里只清状态
			activePointerId = null;
		}
		drawing = false;
		if (dragState) {
			itemsLayer.translate(dragState.item.id, 0, 0);
			releasePointer(canvasEl, dragState.pointerId);
		}
		dragState = null;
		draft = null;
		draftPoints = [];
		if (previewGfx) previewGfx.clear();
		updateCursor(canvasEl);
	}

	// ---------------------------------------------------------------------------
	// 选择 / 拖动
	// ---------------------------------------------------------------------------

	function beginSelect(e: PointerEvent, el: HTMLElement) {
		const p = toMapPoint(e);
		if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return;

		const best = hitTest(appStore.tacticalItems, p, invScale());
		if (!best) {
			setSelected(null);
			return;
		}

		setSelected(best.id);
		dragState = { pointerId: e.pointerId, item: best, start: p, dx: 0, dy: 0, moved: false };
		try {
			el.setPointerCapture(e.pointerId);
		} catch {
			/* ignore */
		}
		el.style.cursor = "grabbing";
		e.preventDefault();
	}

	function setSelected(id: string | null) {
		if (appStore.selectedTacticalId === id) return;
		appStore.selectedTacticalId = id;
		appStore.emit("tactical-selection-change", id);
	}

	// ---------------------------------------------------------------------------
	function nextId() {
		idCounter += 1;
		return `tac-${Date.now().toString(36)}-${idCounter}`;
	}

	// ---------------------------------------------------------------------------
	// 渲染
	// ---------------------------------------------------------------------------

	function renderTactical() {
		itemsLayer.sync(appStore.tacticalItems, appStore.selectedTacticalId, invScale());
	}
	function requestPreview() {
		if (previewQueued) return;
		previewQueued = true;
		requestAnimationFrame(() => {
			previewQueued = false;
			renderPreview();
		});
	}

	function renderPreview() {
		if (!previewGfx) return;
		if (!draft || draft.points.length < 2) {
			previewGfx.clear();
			return;
		}

		previewGfx.alpha = PREVIEW_ALPHA;
		drawShape(previewGfx, draft, invScale());
		// 起点与笔尖的定位点（屏幕恒定尺寸）
		const first = draft.points[0];
		const last = draft.points[draft.points.length - 1];
		const inv = invScale();
		previewGfx
			.circle(first[0], first[1], 3.2 * inv)
			.fill({ color: 0xffffff, alpha: 0.9 })
			.circle(last[0], last[1], 4.2 * inv)
			.fill({ color: 0xffffff, alpha: 0.22 })
			.stroke({ width: 1.4 * inv, color: 0xffffff, alpha: 0.85 });
	}

	// 键盘
	function onKeyDown(e: KeyboardEvent) {
		if (isFieldBattleOwner()) return;
		const target = e.target as HTMLElement | null;
		const tag = target?.tagName;
		const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!target?.isContentEditable;

		if (e.code === "Space" && !typing) {
			spaceHeld = true;
			return;
		}
		if (typing) return;

		if (e.key === "Escape") {
			cancelDraft();
			clearMeasurement();
			if (appStore.selectedTacticalId) setSelected(null);
			return;
		}
		if (e.key === "Delete" || e.key === "Backspace") {
			const hasModal = Boolean(
				document.querySelector("#garrison-custom-modal, #wenyou-burg-editor-overlay, .bp-modal-overlay"),
			);
			if (appStore.interactionMode.startsWith("tactical") && appStore.selectedTacticalId && !hasModal) {
				e.preventDefault();
				deleteSelectedTactical();
			}
			return;
		}
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
			// Ctrl+Z 只归属当前工具：tactical-* 模式撤战术，其余模式归画笔（brush-panel）
			if (!appStore.interactionMode.startsWith("tactical")) return;
			if (canUndoTactical()) {
				e.preventDefault();
				undoTactical();
			}
		}
	}

	function onKeyUp(e: KeyboardEvent) {
		if (e.code === "Space") spaceHeld = false;
	}

	function updateCursor(el: HTMLElement | null) {
		if (!el) {
			el = document.querySelector("#app canvas") as HTMLElement | null;
		}
		if (!el) return;
		if (drawing) {
			el.style.cursor = "crosshair";
			return;
		}
		if (dragState) {
			el.style.cursor = "grabbing";
			return;
		}
		const mode = appStore.interactionMode;
		if (mode === "tactical-frontline" || mode === "tactical-arrow" || mode === "tactical-measure") {
			el.style.cursor = "crosshair";
		} else if (mode === "tactical-select") {
			el.style.cursor = "pointer";
		} else if (mode === "pan") {
			el.style.cursor = "grab";
		}
	}
}

function releaseMeasurement() {
	measurement?.destroy({ children: true, context: true });
	measurement = null;
}
