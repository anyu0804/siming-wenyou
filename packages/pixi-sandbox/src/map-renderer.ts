import { Container, Graphics, Rectangle, Sprite, type Application } from "pixi.js";
import { appStore, terrainContainer, recomputeRegionPoles, type MapData } from "./store";
import { SEA_LEVEL } from "./map-loader";
import { computeTerrainCellColor, drawWaterAndContours } from "./terrain-heightmap";
import { renderRivers } from "./river-renderer";
import { clearMapLabels, rebuildMapLabels, updateLabelLod, type LabelLodOptions } from "./label-lod";
import { buildWorkspaceVaultFallbackUrl, clearBaseImageCache, loadBaseImage } from "./retouch-layer";
import { serializeImageBaseSpecFromMap } from "./image-map-builder";
import { BUCKET_SIZE, centerIndexFor, lookupNearestCell } from "./map-cell-index";
import {
	type EdgeRecord,
	buildEdgeRecords,
	collectCoastGeometry,
	COAST_LINE_STYLE,
} from "./map-coast-geometry";
import { paintIndexFor, invalidatePaintIndex, syncBurgsForPaintedCells } from "./map-paint-index";

export { computeCellSearchRadius, cellLocatorFor } from "./map-cell-index";
export {
	type EdgeRecord,
	type CoastGeometry,
	buildEdgeRecords,
	collectCoastGeometry,
	buildCoastBandPolygon,
	COAST_LINE_STYLE,
	COAST_BANDS,
} from "./map-coast-geometry";
export { syncBurgsForPaintedCells } from "./map-paint-index";

/**
 * 底图渲染 + 在线刷地形/宗教/政权（Agent 1 独占文件 2/3）
 *
 * 图层全部挂在共享的 `terrainContainer` 下，顺序自下而上：
 *   海面底色 → 地块多边形（分块 Graphics）→ 等高线 → 经纬网 → 河流 → 边界 → 地名标签 → 光标/高亮
 *
 * 地块按 180px 分块，重刷只重建受影响的块，因此拖笔时不会整图重绘。
 */

const CHUNK_SIZE = 180;

const NEUTRAL_LAND = "#c4c1b0";

type BrushField = "h" | "state" | "province" | "religion";

interface PaintRecord {
	cell: number;
	field: BrushField;
	before: number;
	after: number;
}

// --- 模块级图层/数据 ---------------------------------------------------------
let pixiApp: Application | null = null;
let canvasEl: HTMLCanvasElement | null = null;
let map: MapData | null = null;
let mapWidth = 1440;
let mapHeight = 888;

let oceanGfx: Graphics;
let baseImageContainer: Container;
let baseImageSprite: Sprite | null = null;
let retouchContainer: Container;
let coastGfx: Graphics;
let cellRoot: Container;
let contourGfx: Graphics;
let gridGfx: Graphics;
let riverGfx: Graphics;
let coastLineGfx: Graphics;
let borderGfx: Graphics;
let burgMarkers: Graphics;
let labelLayer: Container;
let overlayGfx: Graphics;

let chunkCols = 1;
let chunkRows = 1;
let chunkContainers: Container[] = [];
let chunkGraphics: Graphics[] = [];
let chunkCells: number[][] = [];
let cellChunk: Int32Array = new Int32Array(0);
let cellFill: string[] = [];
let flatPolygons: number[][] = [];

let baseImageErrorBanner: HTMLDivElement | null = null;

let edges: EdgeRecord[] = [];
let stateColors: string[] = [];
let provinceColors: string[] = [];
let religionColors: string[] = [];

// --- 绘制/刷新调度 -----------------------------------------------------------
const dirtyChunks = new Set<number>();
let terrainDirty = true;
let coastDirty = true;
let bordersDirty = true;
let labelsDirty = true;

// --- 画笔 ----------------------------------------------------------------
let isPainting = false;
let strokeRecords: PaintRecord[] = [];
let strokeTouched = new Set<number>();
let strokeTouchedHeights = false;
const undoStack: PaintRecord[][] = [];
const redoStack: PaintRecord[][] = [];
const MAX_UNDO = 80;

let cursorX = -1;
let cursorY = -1;
let hoverCell = -1;
let pointerInside = false;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const isImageBaseMap = (data: MapData | null): boolean => data?.source.baseKind === "image";

export function getRetouchContainer(): Container {
	return retouchContainer;
}

function clearBaseImageErrorBanner(): void {
	if (baseImageErrorBanner) {
		baseImageErrorBanner.remove();
		baseImageErrorBanner = null;
	}
}

function showBaseImageErrorBanner(mapName: string, detail?: string): void {
	if (typeof document === "undefined") return;
	clearBaseImageErrorBanner();
	const banner = document.createElement("div");
	banner.id = "wenyou-base-image-error";
	banner.setAttribute("role", "alert");
	banner.style.cssText =
		"position:fixed;top:68px;left:50%;transform:translateX(-50%);z-index:10010;max-width:min(560px,86vw);display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:8px;background:rgba(127,29,29,0.94);border:1px solid #f87171;color:#fef2f2;font-size:12px;line-height:1.45;box-shadow:0 12px 32px rgba(0,0,0,0.55);";
	const text = document.createElement("span");
	text.textContent = `图片底图加载失败（${mapName}）${detail ? `：${detail}` : ""}。请检查图集文件是否存在或重新导入图片底图。`;
	const closeBtn = document.createElement("button");
	closeBtn.type = "button";
	closeBtn.textContent = "关闭";
	closeBtn.style.cssText =
		"flex-shrink:0;background:rgba(15,23,42,0.65);color:#fecaca;border:1px solid rgba(248,113,113,0.6);border-radius:4px;padding:3px 8px;cursor:pointer;font-size:11px;";
	closeBtn.addEventListener("click", clearBaseImageErrorBanner);
	banner.append(text, closeBtn);
	(document.getElementById("app") ?? document.body).appendChild(banner);
	baseImageErrorBanner = banner;
}

function clearBaseImageSprite(): void {
	if (baseImageSprite) {
		baseImageSprite.removeFromParent();
		baseImageSprite.destroy({ texture: false, textureSource: false });
		baseImageSprite = null;
	}
	if (baseImageContainer) {
		baseImageContainer.removeChildren();
	}
}

function syncCanvasCursor(): void {
	if (!canvasEl) return;
	const mode = appStore.interactionMode;
	if (isBrushMode() || mode === "retouch-erase") {
		canvasEl.style.cursor = "none";
	} else if (mode === "retouch-pick") {
		canvasEl.style.cursor = "crosshair";
	} else if (mode === "pan") {
		canvasEl.style.cursor = "grab";
	} else if (!mode.startsWith("tactical-") && mode !== "fieldbattle-paint") {
		canvasEl.style.cursor = "default";
	}
}

// --- 初始化 ----------------------------------------------------------------
export function initMapRenderer(app: Application, canvas: HTMLCanvasElement): void {
	if (pixiApp) return;
	pixiApp = app;
	canvasEl = canvas;

	oceanGfx = new Graphics();
	baseImageContainer = new Container();
	retouchContainer = new Container();
	coastGfx = new Graphics({ label: "coast-bands" });
	cellRoot = new Container();
	contourGfx = new Graphics();
	gridGfx = new Graphics();
	riverGfx = new Graphics();
	coastLineGfx = new Graphics({ label: "coast-lines" });
	borderGfx = new Graphics({ label: "political-borders" });
	burgMarkers = new Graphics();
	labelLayer = new Container();
	overlayGfx = new Graphics();

	terrainContainer.addChild(
		oceanGfx,
		baseImageContainer,
		retouchContainer,
		coastGfx,
		cellRoot,
		contourGfx,
		gridGfx,
		riverGfx,
		coastLineGfx,
		borderGfx,
		burgMarkers,
		labelLayer,
		overlayGfx,
	);

	bindStoreEvents();
	bindPointerEvents(canvas);
	app.ticker.add(onTick);
}

function bindStoreEvents(): void {
	const handleMapReady = (data: MapData) => {
		if (!data) return;
		if (map === data) {
			repaintMap();
			return;
		}
		buildMap(data);
	};
	appStore.on("map:loaded", handleMapReady);
	appStore.on("map:cleared", clearMap);

	appStore.on("view:changed", repaintSurface);
	appStore.on("terrain:style", repaintSurface);
	appStore.on("labels:style", () => {
		if (!map) return;
		updateLabelLod(
			burgMarkers,
			appStore.viewMode,
			terrainContainer.worldTransform.a,
			true,
			currentLabelOptions(),
		);
	});
	appStore.on("entity:changed", () => {
		if (map) invalidatePaintIndex(map);
		buildPalettes();
		recomputeColors();
		repaintAllCells();
		bordersDirty = true;
		labelsDirty = true;
	});
	appStore.on("brush:changed", () => {
		if (!map) return;
		drawOverlay();
		syncCanvasCursor();
	});
	appStore.on("tactical-mode-change", () => {
		if (!map) return;
		drawOverlay();
		syncCanvasCursor();
	});
	appStore.on("overlay:alpha", (alpha: number) => {
		if (!map) return;
		const clamped = clamp(Number.isFinite(alpha) ? alpha : 0.38, 0, 0.9);
		map.source.overlayAlpha = clamped;
		if (isImageBaseMap(map)) {
			cellRoot.alpha = clamped;
		}
	});
	appStore.on("grid:changed", () => {
		if (!map) return;
		drawGraticule();
	});
}

const isBrushMode = (): boolean => appStore.interactionMode.startsWith("brush-");

function bindPointerEvents(canvas: HTMLCanvasElement): void {
	canvas.addEventListener("pointerdown", (event: PointerEvent) => {
		if (event.button !== 0 || !isBrushMode()) return;
		if (!map) return;
		isPainting = true;
		strokeRecords = [];
		strokeTouched.clear();
		paintAtScreen(event);
	});

	canvas.addEventListener("pointermove", (event: PointerEvent) => {
		const [x, y] = toMap(event);
		cursorX = x;
		cursorY = y;
		pointerInside = true;
		hoverCell = cellAt(x, y);
		if (isPainting) paintAtScreen(event);
		else drawOverlay();
	});

	canvas.addEventListener("pointerleave", () => {
		pointerInside = false;
		hoverCell = -1;
		drawOverlay();
	});

	const endStroke = () => {
		if (!isPainting) return;
		isPainting = false;
		if (strokeTouchedHeights) {
			// 拖笔期间只增量重刷地块分块；水体/等高线/河流等重资产重建留到收笔一次
			terrainDirty = true;
			strokeTouchedHeights = false;
		}
		if (strokeRecords.length) {
			undoStack.push(strokeRecords);
			if (undoStack.length > MAX_UNDO) undoStack.shift();
			redoStack.length = 0;
			applyPoleRecompute(strokeRecords);
			appStore.emit("brush:painted", {
				mode: appStore.interactionMode,
				cells: new Set(strokeRecords.map((record) => record.cell)).size,
			});
		}
		strokeRecords = [];
		strokeTouched.clear();
		bordersDirty = true;
	};
	window.addEventListener("pointerup", endStroke);
	window.addEventListener("pointercancel", endStroke);
	appStore.on("theater:leaving", endStroke);
	appStore.on("brush:finish", endStroke);
}

const toMap = (event: PointerEvent): [number, number] => {
	if (!canvasEl) return [0, 0];
	const rect = canvasEl.getBoundingClientRect();
	return appStore.toMapCoords(event.clientX - rect.left, event.clientY - rect.top);
};

// --- 建图 ------------------------------------------------------------------
function clearMap(): void {
	map = null;
	undoStack.length = 0;
	redoStack.length = 0;
	strokeRecords = [];
	strokeTouched.clear();
	isPainting = false;
	hoverCell = -1;
	dirtyChunks.clear();
	clearBaseImageErrorBanner();
	clearBaseImageSprite();
	clearBaseImageCache();
	cellRoot.alpha = 1;
	for (const container of chunkContainers) container.destroy({ children: true, context: true });
	chunkContainers = [];
	chunkGraphics = [];
	chunkCells = [];
	flatPolygons = [];
	cellFill = [];
	edges = [];
	oceanGfx.clear();
	coastGfx.clear();
	coastLineGfx.clear();
	contourGfx.clear();
	gridGfx.clear();
	riverGfx.clear();
	borderGfx.clear();
	overlayGfx.clear();
	clearMapLabels(labelLayer, burgMarkers);
	if (canvasEl) canvasEl.style.cursor = "default";
}

function buildMap(data: MapData): void {
	map = data;
	invalidatePaintIndex(data);
	coastDirty = true;
	mapWidth = data.width;
	mapHeight = data.height;
	undoStack.length = 0;
	redoStack.length = 0;
	strokeRecords = [];

	clearBaseImageErrorBanner();
	clearBaseImageSprite();
	if (isImageBaseMap(data)) {
		const overlayAlpha = clamp(data.source.overlayAlpha ?? 0.38, 0, 0.9);
		data.source.overlayAlpha = overlayAlpha;
		cellRoot.alpha = overlayAlpha;
		if (data.source.imageUrl) {
			const mountBaseImage = (url: string, retried: boolean) => {
				loadBaseImage(
					url,
					data.width,
					data.height,
					(texture) => {
						if (map !== data) return;
						clearBaseImageErrorBanner();
						clearBaseImageSprite();
						const sprite = new Sprite(texture);
						sprite.position.set(0, 0);
						sprite.width = data.width;
						sprite.height = data.height;
						baseImageContainer.addChild(sprite);
						baseImageSprite = sprite;
					},
					(err) => {
						if (map !== data) return;
						if (!retried) {
							const fallbackUrl = buildWorkspaceVaultFallbackUrl(url, data.source.imageRelPath);
							if (fallbackUrl) {
								data.source.imageUrl = fallbackUrl;
								if (data.source.originalMap) {
									try {
										data.source.originalMap = serializeImageBaseSpecFromMap(data);
									} catch {
										/* ignore */
									}
								}
								mountBaseImage(fallbackUrl, true);
								return;
							}
						}
						console.error("[map-renderer] 图片底图加载失败:", err);
						const detail = data.source.imageRelPath || url.slice(0, 80);
						showBaseImageErrorBanner(data.source.name, detail);
					},
				);
			};
			mountBaseImage(data.source.imageUrl, false);
		} else {
			clearBaseImageCache();
		}
	} else {
		clearBaseImageCache();
		cellRoot.alpha = 1;
	}

	buildChunks();
	buildFlatPolygons();
	edges = buildEdgeRecords(data);
	buildPalettes();
	recomputeColors();
	repaintAllCells();
	bordersDirty = true;
	labelsDirty = true;
	terrainDirty = true;
	drawGraticule();
	flush();
	syncCanvasCursor();
}

function buildChunks(): void {
	if (!map) return;
	for (const container of chunkContainers) container.destroy({ children: true, context: true });
	chunkContainers = [];
	chunkGraphics = [];
	chunkCells = [];
	dirtyChunks.clear();

	chunkCols = Math.max(1, Math.ceil(mapWidth / CHUNK_SIZE));
	chunkRows = Math.max(1, Math.ceil(mapHeight / CHUNK_SIZE));
	const total = chunkCols * chunkRows;

	for (let i = 0; i < total; i++) {
		chunkCells.push([]);
		const container = new Container();
		container.cullable = true;
		const graphics = new Graphics();
		container.addChild(graphics);
		cellRoot.addChild(container);
		chunkContainers.push(container);
		chunkGraphics.push(graphics);
	}

	cellChunk = new Int32Array(map.cells.count);
	for (let cellId = 0; cellId < map.cells.count; cellId++) {
		const [x, y] = map.cells.p[cellId];
		const cx = clamp(Math.floor(x / CHUNK_SIZE), 0, chunkCols - 1);
		const cy = clamp(Math.floor(y / CHUNK_SIZE), 0, chunkRows - 1);
		const index = cy * chunkCols + cx;
		cellChunk[cellId] = index;
		chunkCells[index].push(cellId);
	}

	for (let i = 0; i < total; i++) {
		const cx = i % chunkCols;
		const cy = Math.floor(i / chunkCols);
		let minX = cx * CHUNK_SIZE;
		let minY = cy * CHUNK_SIZE;
		let maxX = minX + CHUNK_SIZE;
		let maxY = minY + CHUNK_SIZE;
		for (const cellId of chunkCells[i]) {
			for (const [px, py] of map.cells.polygons[cellId]) {
				if (px < minX) minX = px;
				if (px > maxX) maxX = px;
				if (py < minY) minY = py;
				if (py > maxY) maxY = py;
			}
		}
		chunkContainers[i].cullArea = new Rectangle(minX, minY, maxX - minX, maxY - minY);
	}
}

/** 多边形摊平成 [x0,y0,x1,y1,...]，供 Pixi Graphics 快速消费 */
function buildFlatPolygons(): void {
	if (!map) return;
	const count = map.cells.count;
	flatPolygons = new Array(count);
	for (let cellId = 0; cellId < count; cellId++) {
		const polygon = map.cells.polygons[cellId];
		const flat = new Array<number>(polygon.length * 2);
		for (let k = 0; k < polygon.length; k++) {
			flat[k * 2] = polygon[k][0];
			flat[k * 2 + 1] = polygon[k][1];
		}
		flatPolygons[cellId] = flat;
	}
}

function buildPalettes(): void {
	if (!map) return;
	const imageMode = isImageBaseMap(map);
	const neutral = imageMode ? "" : NEUTRAL_LAND;

	stateColors = [];
	for (const state of map.states) stateColors[state.i] = state.removed ? neutral : state.color;
	stateColors[0] = neutral;

	provinceColors = [];
	for (const province of map.provinces)
		provinceColors[province.i] = province.removed ? neutral : province.color;
	provinceColors[0] = neutral;

	religionColors = [];
	const palette = ["#c9c6bb", "#e8c07d", "#9db4d4", "#b7a1c9", "#9dc7a3", "#d6a3a3", "#c7c08a", "#8fbfc7"];
	for (const religion of map.religions) {
		religionColors[religion.i] = religion.removed ? neutral : religion.color;
	}
	religionColors[0] = imageMode ? "" : palette[0];
}

function computeCellFillColor(data: MapData, cellId: number): string {
	const { cells } = data;
	const height = cells.h[cellId];
	if (height < SEA_LEVEL) return "";

	const view = appStore.viewMode;
	if (isImageBaseMap(data)) {
		switch (view) {
			case "terrain":
			case "biome":
				// 图片底图模式下地形/群系视图完全透明，原汁原味透出底下高清底图
				return "";
			case "state": {
				const sid = cells.state[cellId];
				return sid > 0 ? (stateColors[sid] ?? "") : "";
			}
			case "province": {
				const pid = cells.province[cellId];
				return pid > 0 ? (provinceColors[pid] ?? "") : "";
			}
			case "religion": {
				const rid = cells.religion[cellId];
				return rid > 0 ? (religionColors[rid] ?? "") : "";
			}
		}
	}

	switch (view) {
		case "terrain":
		case "biome":
			return computeTerrainCellColor(data, cellId, view, appStore.showHillshade);
		case "state":
			return stateColors[cells.state[cellId]] ?? NEUTRAL_LAND;
		case "province":
			return provinceColors[cells.province[cellId]] ?? NEUTRAL_LAND;
		case "religion":
			return religionColors[cells.religion[cellId]] ?? NEUTRAL_LAND;
	}
}

function recomputeColors(): void {
	if (!map) return;
	const { cells } = map;
	cellFill = new Array(cells.count);

	for (let cellId = 0; cellId < cells.count; cellId++) {
		cellFill[cellId] = computeCellFillColor(map, cellId);
	}
}

// --- 地块绘制 ---------------------------------------------------------------
function redrawChunk(chunkIndex: number): void {
	const graphics = chunkGraphics[chunkIndex];
	if (!graphics || !map) return;
	graphics.clear();

	const groups = new Map<string, number[][]>();
	for (const cellId of chunkCells[chunkIndex]) {
		const color = cellFill[cellId];
		if (!color) continue; // 水域不落色，露出海面底色
		const flat = flatPolygons[cellId];
		if (!flat || flat.length < 6) continue;
		let bucket = groups.get(color);
		if (!bucket) {
			bucket = [];
			groups.set(color, bucket);
		}
		bucket.push(flat);
	}

	for (const [color, polygons] of groups) {
		for (const flat of polygons) graphics.poly(flat, true);
		graphics.fill({ color });
	}
}

function repaintAllCells(): void {
	for (let i = 0; i < chunkGraphics.length; i++) dirtyChunks.add(i);
}

function currentLabelOptions(): LabelLodOptions {
	return {
		cityScale: appStore.cityLabelScale,
		cityZoomBoost: appStore.cityLabelZoomBoost,
		cityDynamicLod: appStore.cityLabelDynamicLod,
	};
}

function onTick(): void {
	if (!pixiApp) return;
	if (!map) return;
	if (dirtyChunks.size || terrainDirty) flush();
	else if (bordersDirty && !isPainting) {
		bordersDirty = false;
		drawBorders();
	} else if (labelsDirty) {
		labelsDirty = false;
		rebuildLabels();
	}
	updateLabelLod(
		burgMarkers,
		appStore.viewMode,
		terrainContainer.worldTransform.a,
		false,
		currentLabelOptions(),
	);
}

function flush(): void {
	if (terrainDirty) {
		terrainDirty = false;
		if (isImageBaseMap(map)) {
			// 图片底图模式：不绘制虚假海洋/等高线；保留纯暗色托底与非空河流
			oceanGfx.clear();
			oceanGfx.rect(0, 0, mapWidth, mapHeight).fill({ color: "#0f172a" });
			contourGfx.clear();
			riverGfx.clear();
			if (map!.rivers.length > 0) renderRivers(riverGfx, map!);
		} else {
			drawWaterAndContours(oceanGfx, contourGfx, map!, edges, {
				viewMode: appStore.viewMode,
				hillshade: appStore.showHillshade,
				contours: appStore.showContours,
			});
			renderRivers(riverGfx, map!);
		}
	}
	if (dirtyChunks.size) {
		for (const chunkIndex of dirtyChunks) redrawChunk(chunkIndex);
		dirtyChunks.clear();
	}
	if (bordersDirty && !isPainting) {
		bordersDirty = false;
		drawBorders();
	}
	if (labelsDirty) {
		labelsDirty = false;
		rebuildLabels();
	}
	drawOverlay();
}

// --- 边界 ------------------------------------------------------------------
function drawBorders(): void {
	borderGfx.clear();
	// 晕染在地块下，海岸线在河流上、国界下。两者均只依赖水陆分布。
	if (coastDirty) {
		coastDirty = false;
		coastGfx.clear();
		coastLineGfx.clear();
		if (map && edges.length && !isImageBaseMap(map)) drawCoastline(map, edges);
	}
	if (!map || !edges.length) return;

	const view = appStore.viewMode;
	const { cells } = map;

	const majorSegments: number[] = [];
	const minorSegments: number[] = [];

	const isWater = (cellId: number) => cellId < 0 || cells.h[cellId] < SEA_LEVEL;

	for (const edge of edges) {
		const { i, j, ax, ay, bx, by } = edge;
		const waterI = isWater(i);
		const waterJ = j < 0 ? true : isWater(j);

		if (waterI !== waterJ) continue;
		if (waterI || j < 0) continue;

		if (view === "state") {
			if (cells.state[i] !== cells.state[j]) majorSegments.push(ax, ay, bx, by);
		} else if (view === "province") {
			if (cells.state[i] !== cells.state[j]) majorSegments.push(ax, ay, bx, by);
			else if (cells.province[i] !== cells.province[j]) minorSegments.push(ax, ay, bx, by);
		} else if (view === "religion") {
			if (cells.religion[i] !== cells.religion[j]) minorSegments.push(ax, ay, bx, by);
		}
	}

	const imageMode = isImageBaseMap(map);

	// 国界/省界保持 Voronoi/六角直棱，独立于 cellRoot 不透明描边，确保图片底图上半透明涂色边界清晰
	if (minorSegments.length) {
		strokeSegments(borderGfx, minorSegments, "#1f2937", imageMode ? 0.9 : 0.7, imageMode ? 0.6 : 0.45);
	}
	if (majorSegments.length) {
		strokeSegments(borderGfx, majorSegments, "#111827", imageMode ? 1.6 : 1.3, imageMode ? 0.85 : 0.7);
	}
}

function drawCoastline(data: MapData, edgeRecords: EdgeRecord[]): void {
	const { bands, lines } = collectCoastGeometry(data, edgeRecords);

	// 浅海大陆架晕染：同一层里所有链的带状路径合并成一次 nonzero 填充
	let pending: { color: string; alpha: number } | null = null;
	for (const band of bands) {
		if (pending && (pending.color !== band.color || pending.alpha !== band.alpha)) {
			coastGfx.fill({ color: pending.color, alpha: pending.alpha });
			pending = null;
		}
		coastGfx.poly(band.polygon);
		pending = { color: band.color, alpha: band.alpha };
	}
	if (pending) coastGfx.fill({ color: pending.color, alpha: pending.alpha });

	// 海岸线本体：平滑链一次性描边
	let stroked = false;
	for (const line of lines) {
		if (line.points.length < 2) continue;
		coastLineGfx.moveTo(line.points[0][0], line.points[0][1]);
		for (let i = 1; i < line.points.length; i++) coastLineGfx.lineTo(line.points[i][0], line.points[i][1]);
		if (line.closed) coastLineGfx.closePath();
		stroked = true;
	}
	if (stroked) {
		coastLineGfx.stroke({ ...COAST_LINE_STYLE, cap: "round", join: "round" });
	}
}

function strokeSegments(
	graphics: Graphics,
	segments: number[],
	color: string,
	width: number,
	alpha: number,
): void {
	for (let i = 0; i < segments.length; i += 4) {
		graphics.moveTo(segments[i], segments[i + 1]).lineTo(segments[i + 2], segments[i + 3]);
	}
	graphics.stroke({ width, color, alpha });
}

// --- 经纬网 / 六角辅助网 ----------------------------------------------------
function drawGraticule(): void {
	gridGfx.clear();
	if (!map) return;
	if (!appStore.showCiv4Grid) return;

	if (isImageBaseMap(map) && !map.source.coords) {
		if (edges.length && map.cells.count <= 18000) {
			const hexSegments: number[] = [];
			for (const edge of edges) {
				hexSegments.push(edge.ax, edge.ay, edge.bx, edge.by);
			}
			if (hexSegments.length) {
				strokeSegments(gridGfx, hexSegments, "#e2e8f0", 0.6, 0.16);
			}
		}
		gridGfx.rect(0, 0, mapWidth, mapHeight).stroke({ width: 1, color: "#93c5fd", alpha: 0.25 });
		return;
	}

	const coords = map.source.coords;
	const lonW = coords?.lonW ?? -14.6;
	const lonE = coords?.lonE ?? 14.6;
	const latN = coords?.latN ?? -7.2;
	const latS = coords?.latS ?? -25.2;

	const lonToX = (lon: number) => ((lon - lonW) / (lonE - lonW)) * mapWidth;
	const latToY = (lat: number) => ((lat - latN) / (latS - latN)) * mapHeight;

	const lines: number[] = [];
	for (let lon = Math.ceil(lonW / 5) * 5; lon <= lonE; lon += 5) {
		const x = lonToX(lon);
		lines.push(x, 0, x, mapHeight);
	}
	for (let lat = Math.ceil(latS / 5) * 5; lat <= latN; lat += 5) {
		const y = latToY(lat);
		lines.push(0, y, mapWidth, y);
	}
	if (!lines.length) return;

	strokeSegments(gridGfx, lines, "#bfdbfe", 1, 0.16);
	gridGfx.rect(0, 0, mapWidth, mapHeight).stroke({ width: 1, color: "#93c5fd", alpha: 0.25 });
}

// --- 地名标签 ----------------------------------------------------------------
function rebuildLabels(): void {
	rebuildMapLabels(labelLayer, burgMarkers, map!);
	updateLabelLod(
		burgMarkers,
		appStore.viewMode,
		terrainContainer.worldTransform.a,
		true,
		currentLabelOptions(),
	);
}

// --- 光标与高亮 -------------------------------------------------------------
function drawOverlay(): void {
	overlayGfx.clear();
	if (!map) return;

	const mode = appStore.interactionMode;
	if (mode === "retouch-erase") {
		if (!pointerInside) return;
		const radius = Math.max(2, appStore.retouchRadius);
		overlayGfx.circle(cursorX, cursorY, radius).fill({ color: appStore.retouchColor, alpha: 0.45 });
		overlayGfx.circle(cursorX, cursorY, radius).stroke({ width: 1.5, color: "#f8fafc", alpha: 0.9 });
		overlayGfx
			.circle(cursorX, cursorY, Math.max(1.5, radius - 1.5))
			.stroke({ width: 1, color: "#0f172a", alpha: 0.65 });
		return;
	}

	if (mode === "retouch-pick") {
		if (!pointerInside) return;
		overlayGfx.circle(cursorX, cursorY, 8).fill({ color: appStore.retouchColor, alpha: 0.55 });
		overlayGfx.circle(cursorX, cursorY, 8).stroke({ width: 1.5, color: "#f8fafc", alpha: 0.95 });
		overlayGfx.circle(cursorX, cursorY, 2).fill({ color: "#0f172a", alpha: 0.9 });
		return;
	}

	if (hoverCell >= 0 && hoverCell < map.cells.count) {
		const flat = flatPolygons[hoverCell];
		if (flat && flat.length >= 6) {
			overlayGfx.poly(flat, true).stroke({ width: 1.2, color: "#f8fafc", alpha: 0.55 });
		}
	}

	if (!pointerInside || !isBrushMode()) return;

	const radius = appStore.brushRadius;
	overlayGfx.circle(cursorX, cursorY, radius).fill({ color: "#f8fafc", alpha: 0.06 });
	overlayGfx.circle(cursorX, cursorY, radius).stroke({ width: 1.5, color: "#f8fafc", alpha: 0.85 });
	overlayGfx.circle(cursorX, cursorY, 2).fill({ color: "#f8fafc", alpha: 0.9 });
}

// --- 命中与落笔 -------------------------------------------------------------
export function cellAt(x: number, y: number): number {
	return map ? lookupNearestCell(x, y, centerIndexFor(map)) : -1;
}

const brushField = (): BrushField | null => {
	switch (appStore.interactionMode) {
		case "brush-height":
			return "h";
		case "brush-state":
			return "state";
		case "brush-province":
			return "province";
		case "brush-religion":
			return "religion";
		default:
			return null;
	}
};

function paintAtScreen(event: PointerEvent): void {
	const [x, y] = toMap(event);
	cursorX = x;
	cursorY = y;
	pointerInside = true;
	hoverCell = cellAt(x, y);
	paintAt(x, y);
	drawOverlay();
}

/** 在地图坐标 (x, y) 落一笔；半径、目标值都取自 `appStore` */
export function paintAt(x: number, y: number): void {
	if (!map) return;
	const field = brushField();
	if (!field) return;

	const radius = appStore.brushRadius;
	const radiusSq = radius * radius;
	const targetValue =
		field === "h"
			? appStore.heightDelta
			: field === "state"
				? appStore.activeStateId
				: field === "province"
					? appStore.activeProvinceId
					: appStore.activeReligionId;
	if (field === "state" && targetValue !== 0 && !paintIndexFor(map).states.has(targetValue)) return;
	if (field === "province" && targetValue !== 0 && !paintIndexFor(map).provinces.has(targetValue)) return;
	const {
		cols: bucketCols,
		rows: bucketRows,
		buckets: centerBuckets,
		centers: cellCenters,
	} = centerIndexFor(map);

	const minBx = clamp(Math.floor((x - radius) / BUCKET_SIZE), 0, bucketCols - 1);
	const maxBx = clamp(Math.floor((x + radius) / BUCKET_SIZE), 0, bucketCols - 1);
	const minBy = clamp(Math.floor((y - radius) / BUCKET_SIZE), 0, bucketRows - 1);
	const maxBy = clamp(Math.floor((y + radius) / BUCKET_SIZE), 0, bucketRows - 1);

	const array = cellArray(field);
	const touchedCells: number[] = [];
	let touched = 0;
	for (let by = minBy; by <= maxBy; by++) {
		for (let bx = minBx; bx <= maxBx; bx++) {
			for (const cellId of centerBuckets[by * bucketCols + bx]) {
				const dx = cellCenters[cellId * 2] - x;
				const dy = cellCenters[cellId * 2 + 1] - y;
				if (dx * dx + dy * dy > radiusSq) continue;
				if (strokeTouched.has(cellId)) continue; // 同一笔里每格只改一次，撤销才干净

				const before = array[cellId];
				let after: number;

				if (field === "h") {
					after = clamp(before + targetValue, 0, 100);
				} else {
					if (map.cells.h[cellId] < SEA_LEVEL) continue; // 水域不刷势力/信仰
					after = targetValue;
				}
				if (after === before) continue;

				if (field === "h" && crossesSeaLevel(before, after)) coastDirty = true;
				array[cellId] = after;
				strokeRecords.push({ cell: cellId, field, before, after });
				strokeTouched.add(cellId);
				touchedCells.push(cellId);
				dirtyChunks.add(cellChunk[cellId]);
				touched++;
			}
		}
	}

	if (touched) {
		if (field === "h") strokeTouchedHeights = true;
		if ((field === "state" || field === "province") && syncBurgsForPaintedCells(map, touchedCells, field)) {
			labelsDirty = true;
		}
		recolorCells(touchedCells, field === "h");
		bordersDirty = true;
	}
}

function crossesSeaLevel(before: number, after: number): boolean {
	return before < SEA_LEVEL ? after >= SEA_LEVEL : after < SEA_LEVEL;
}

function cellArray(field: BrushField): Uint8Array | Uint16Array {
	const { cells } = map!;
	return field === "h"
		? cells.h
		: field === "state"
			? cells.state
			: field === "province"
				? cells.province
				: cells.religion;
}

// --- 撤销/重做 ---------------------------------------------------------------
/** 按记录涉及的实体重算极点并标记标签重建；落笔、撤销、重做共用 */
function applyPoleRecompute(records: PaintRecord[]): void {
	const stateIds = new Set(
		records.filter((record) => record.field === "state").flatMap((record) => [record.before, record.after]),
	);
	const provinceIds = new Set(
		records
			.filter((record) => record.field === "province")
			.flatMap((record) => [record.before, record.after]),
	);
	if (stateIds.size === 0 && provinceIds.size === 0) return;
	const index = paintIndexFor(map!);
	const states = Array.from(stateIds, (id) => index.states.get(id)).filter((s) => s !== undefined);
	const provinces = Array.from(provinceIds, (id) => index.provinces.get(id)).filter((p) => p !== undefined);
	// 没有剩余陆地时极点会回退到首府，只传入本笔可能用到的城市。
	const capitals = [...states.map((s) => s.capital), ...provinces.map((p) => p.burg)];
	const burgs = capitals.map((id) => index.burgsById.get(id ?? 0)).filter((b) => b !== undefined);
	recomputeRegionPoles({ ...map!, states, provinces, burgs });
	labelsDirty = true;
}

function scrubHistoryStack(stack: PaintRecord[][], field: "state" | "province", entityId: number): void {
	for (let i = stack.length - 1; i >= 0; i--) {
		const scrubbed: PaintRecord[] = [];
		for (const record of stack[i]) {
			if (record.field !== field) {
				scrubbed.push(record);
				continue;
			}
			const before = record.before === entityId ? 0 : record.before;
			const after = record.after === entityId ? 0 : record.after;
			if (before !== after) scrubbed.push({ ...record, before, after });
		}
		if (scrubbed.length === 0) stack.splice(i, 1);
		else stack[i] = scrubbed;
	}
}

export function purgeEntityPaintHistory(field: "state" | "province", entityId: number): void {
	scrubHistoryStack(undoStack, field, entityId);
	scrubHistoryStack(redoStack, field, entityId);
}

function validRestoredId(field: BrushField, value: number): number {
	if (value === 0 || !map) return value;
	if (field === "state") return paintIndexFor(map).states.has(value) ? value : 0;
	if (field === "province") return paintIndexFor(map).provinces.has(value) ? value : 0;
	return value;
}

function repaintRecords(records: PaintRecord[], redo = false): void {
	if (!map) return;
	const cells: number[] = [];
	// 撤销按相反顺序回写，重做按原序回写。
	for (let i = 0; i < records.length; i++) {
		const record = records[redo ? i : records.length - 1 - i];
		const array = cellArray(record.field);
		const value = validRestoredId(record.field, redo ? record.after : record.before);
		if (record.field === "h" && crossesSeaLevel(array[record.cell], value)) coastDirty = true;
		array[record.cell] = value;
		dirtyChunks.add(cellChunk[record.cell]);
		cells.push(record.cell);
	}
	const heightsChanged = records.some((record) => record.field === "h");
	const stateCells = records.filter((record) => record.field === "state").map((record) => record.cell);
	const provCells = records.filter((record) => record.field === "province").map((record) => record.cell);
	if (stateCells.length && syncBurgsForPaintedCells(map, stateCells, "state")) labelsDirty = true;
	if (provCells.length && syncBurgsForPaintedCells(map, provCells, "province")) labelsDirty = true;
	recolorCells(cells, heightsChanged);
	if (heightsChanged) terrainDirty = true;
	applyPoleRecompute(records);
	bordersDirty = true;
}

/** 单格颜色按当前视图重算（落笔与撤销都走这里） */
function recolorCells(cellIds: number[], heightsChanged: boolean): void {
	if (!map) return;
	const { cells } = map;
	const affected = new Set(cellIds);
	if (heightsChanged) {
		// 高度变化会改变相邻地块的坡度光影，连同其 Graphics 分块一起重刷。
		// 水体/等高线/河流的全量重建不由这里触发（拖笔期间每帧调用），由收笔统一置 terrainDirty。
		for (const cellId of cellIds) for (const neighbor of cells.c[cellId]) affected.add(neighbor);
	}
	for (const cellId of affected) {
		dirtyChunks.add(cellChunk[cellId]);
		cellFill[cellId] = computeCellFillColor(map, cellId);
	}
}

export function canUndo(): boolean {
	return undoStack.length > 0;
}

export function canRedo(): boolean {
	return redoStack.length > 0;
}

export function undoPaint(): boolean {
	const batch = undoStack.pop();
	if (!batch) return false;
	repaintRecords(batch);
	redoStack.push(batch);
	appStore.emit("brush:painted", { cells: new Set(batch.map((record) => record.cell)).size });
	return true;
}

export function redoPaint(): boolean {
	const batch = redoStack.pop();
	if (!batch || !map) return false;
	repaintRecords(batch, true);
	undoStack.push(batch);
	appStore.emit("brush:painted", { cells: new Set(batch.map((record) => record.cell)).size });
	return true;
}

/** 外部（时间轴等）改了地块属性后，主动请求整图重刷 */
export function repaintMap(): void {
	if (map) invalidatePaintIndex(map);
	coastDirty = true;
	repaintSurface();
}

function repaintSurface(): void {
	if (!map) return;
	recomputeColors();
	repaintAllCells();
	terrainDirty = true;
	bordersDirty = true;
	labelsDirty = true;
}
