import { Container, Graphics, ImageSource, Rectangle, Sprite, Text, TextStyle, Texture } from "pixi.js";
import * as PixiViewportModule from "pixi-viewport";
import { appStore } from "./store";
import { getBaseImageElement, getBaseImageTexture, renderRetouchStrokesInto } from "./retouch-layer";

const ViewportClass: typeof import("pixi-viewport").Viewport =
	(PixiViewportModule as any).Viewport ??
	(PixiViewportModule as any).default?.Viewport ??
	(PixiViewportModule as any).default;
import {
	FIELD_BATTLE_DOM,
	type FieldBattle,
	type FieldBattleSceneContext,
	type FieldBattleSceneHandle,
	type FieldPolygonPart,
	type UnitEditBatch,
	type UnitEditTarget,
} from "./field-battle-types";
import { isFieldBattleOwner, isTextInput, setInputOwner } from "./input-owner";
import { FieldBattleBadges } from "./field-battle-badges";
import { createFieldBattleHud } from "./field-battle-hud";
import { translateDeployment } from "./battle-editor";

import {
	applyFieldBattleBatch,
	redoFieldBattle,
	resetFieldBattleHistory,
	undoFieldBattle,
} from "./field-battle-history";
import { setFieldBattleSceneFactory } from "./field-battle-window";

/**
 * 计算 displayOutline 的二维 AABB 包围盒；若无有效环则回退至 bounds
 */
export function computeOutlineBounds(
	displayOutline: readonly FieldPolygonPart[],
	fallbackBounds: { x: number; y: number; width: number; height: number },
): {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
	width: number;
	height: number;
} {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	if (displayOutline && displayOutline.length > 0) {
		for (const part of displayOutline) {
			if (!part?.outer) continue;
			for (const [x, y] of part.outer) {
				if (Number.isFinite(x) && Number.isFinite(y)) {
					if (x < minX) minX = x;
					if (y < minY) minY = y;
					if (x > maxX) maxX = x;
					if (y > maxY) maxY = y;
				}
			}
		}
	}

	if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
		minX = fallbackBounds.x;
		minY = fallbackBounds.y;
		maxX = fallbackBounds.x + fallbackBounds.width;
		maxY = fallbackBounds.y + fallbackBounds.height;
	}

	const width = Math.max(1, maxX - minX);
	const height = Math.max(1, maxY - minY);
	return { minX, minY, maxX, maxY, width, height };
}

export interface FieldImageCropRect {
	worldX: number;
	worldY: number;
	worldWidth: number;
	worldHeight: number;
	srcX: number;
	srcY: number;
	srcWidth: number;
	srcHeight: number;
}

/**
 * 将野战快照的世界坐标裁剪框（outlineBounds / frame）映射为原底图纹理的像素裁剪框与世界对齐尺寸。
 */
export function computeFieldImageCropRect(
	bounds: { minX: number; minY: number; maxX: number; maxY: number },
	mapWidth: number,
	mapHeight: number,
	imgWidth: number,
	imgHeight: number,
): FieldImageCropRect | null {
	if (
		!Number.isFinite(mapWidth) ||
		!Number.isFinite(mapHeight) ||
		!Number.isFinite(imgWidth) ||
		!Number.isFinite(imgHeight) ||
		mapWidth <= 0 ||
		mapHeight <= 0 ||
		imgWidth <= 0 ||
		imgHeight <= 0
	) {
		return null;
	}
	const clampVal = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
	const worldX = clampVal(bounds.minX, 0, mapWidth);
	const worldY = clampVal(bounds.minY, 0, mapHeight);
	const worldMaxX = clampVal(bounds.maxX, 0, mapWidth);
	const worldMaxY = clampVal(bounds.maxY, 0, mapHeight);
	const worldWidth = worldMaxX - worldX;
	const worldHeight = worldMaxY - worldY;
	if (worldWidth <= 0 || worldHeight <= 0) return null;

	const sx = imgWidth / mapWidth;
	const sy = imgHeight / mapHeight;
	const srcX = clampVal(worldX * sx, 0, Math.max(0, imgWidth - 1));
	const srcY = clampVal(worldY * sy, 0, Math.max(0, imgHeight - 1));
	const srcWidth = Math.max(1, Math.min(imgWidth - srcX, worldWidth * sx));
	const srcHeight = Math.max(1, Math.min(imgHeight - srcY, worldHeight * sy));

	return {
		worldX,
		worldY,
		worldWidth,
		worldHeight,
		srcX,
		srcY,
		srcWidth,
		srcHeight,
	};
}

/**
 * 构造战场专用的 UnitEditTarget 适配器
 */
export function createFieldBattleTarget(
	battle: FieldBattle,
	options?: {
		getCameraCenter?: () => [number, number];
		onCommit?: (batch: UnitEditBatch) => void;
	},
): UnitEditTarget {
	return {
		getUnits: () => battle.units,
		getDeployments: () => battle.deployments,
		getSources: () => battle.sources,
		newUnitCenter: () => {
			if (options?.getCameraCenter) {
				return options.getCameraCenter();
			}
			return [battle.bounds.x + battle.bounds.width / 2, battle.bounds.y + battle.bounds.height / 2];
		},
		commit: (batch: UnitEditBatch) => {
			applyFieldBattleBatch(battle, batch);
			if (options?.onCommit) {
				options.onCommit(batch);
			}
		},
	};
}

/**
 * 创建战场内部场景：独立相机、按序渲染只读快照、兵牌交互与工具栏
 */
export function createFieldBattleScene(ctx: FieldBattleSceneContext): FieldBattleSceneHandle {
	const { app, host, battle, root } = ctx;
	const terrain = battle.terrain;

	// 1. 计算展示范围与相机参数
	const outlineBounds = computeOutlineBounds(terrain?.displayOutline ?? [], battle.bounds);
	const worldW = outlineBounds.width;
	const worldH = outlineBounds.height;

	const screenW = Math.max(1, app.screen?.width || root?.clientWidth || 800);
	const screenH = Math.max(1, app.screen?.height || root?.clientHeight || 600);
	let fitScale = Math.min(32, screenW / worldW, screenH / worldH);

	// 2. 初始化独立相机 (pixi-viewport v6)
	const dummyEvents = {
		domElement: root ?? {
			addEventListener() {},
			removeEventListener() {},
		},
	};
	const viewport = new ViewportClass({
		screenWidth: screenW,
		screenHeight: screenH,
		worldWidth: worldW,
		worldHeight: worldH,
		events: (app.renderer?.events ?? dummyEvents) as any,
		noTicker: !app.ticker,
		threshold: 3,
	});

	host.addChild(viewport);

	// 相机缩放与展示范围约束：最大 scale = 32，最小 = 初始 fit；clamp 到展示范围
	// 快照沿用主地图坐标；小于画布时也须围绕 display 中心居中。
	function constrainPosition(): void {
		const scale = viewport.scale.x;
		viewport.x =
			worldW * scale <= viewport.screenWidth
				? viewport.screenWidth / 2 - ((outlineBounds.minX + outlineBounds.maxX) / 2) * scale
				: Math.max(
						viewport.screenWidth - outlineBounds.maxX * scale,
						Math.min(-outlineBounds.minX * scale, viewport.x),
					);
		viewport.y =
			worldH * scale <= viewport.screenHeight
				? viewport.screenHeight / 2 - ((outlineBounds.minY + outlineBounds.maxY) / 2) * scale
				: Math.max(
						viewport.screenHeight - outlineBounds.maxY * scale,
						Math.min(-outlineBounds.minY * scale, viewport.y),
					);
	}
	viewport.on("moved", constrainPosition);
	viewport.on("zoomed", constrainPosition);
	viewport.clampZoom({
		minScale: fitScale,
		maxScale: 32,
	});
	viewport.drag().wheel().pinch();

	// 视角恢复或初始 fit
	if (
		battle.view &&
		Number.isFinite(battle.view.scale) &&
		battle.view.scale > 0 &&
		Number.isFinite(battle.view.x) &&
		Number.isFinite(battle.view.y)
	) {
		viewport.scale.set(Math.max(fitScale, Math.min(32, battle.view.scale)));
		viewport.position.set(battle.view.x, battle.view.y);
	} else {
		viewport.scale.set(fitScale);
		viewport.moveCenter(
			(outlineBounds.minX + outlineBounds.maxX) / 2,
			(outlineBounds.minY + outlineBounds.maxY) / 2,
		);
		battle.view = {
			scale: viewport.scale.x,
			x: viewport.position.x,
			y: viewport.position.y,
		};
	}
	constrainPosition();

	const onResize = () => {
		viewport.resize(app.screen.width, app.screen.height);
		fitScale = Math.min(32, app.screen.width / worldW, app.screen.height / worldH);
		viewport.clampZoom({ minScale: fitScale, maxScale: 32 });
		constrainPosition();
		updateBurgScale();
		updateBadgeScale();
	};
	app.renderer.on("resize", onResize);

	// 3. 构建渲染层（严格遵循 contract 绘制顺序）
	// [可选：图片底图局部裁剪层] -> cells -> coastBands -> lakes -> rivers -> contours -> coastlines -> burgs -> contextOutline 压暗 -> 兵牌
	const baseImageLayer = new Container();
	const cellsGfx = new Graphics();
	const coastBandsGfx = new Graphics();
	const lakesGfx = new Graphics();
	const riversGfx = new Graphics();
	const contoursGfx = new Graphics();
	const coastlinesGfx = new Graphics();
	const burgsContainer = new Container();
	const contextGfx = new Graphics();
	const badgesContainer = new Container();

	viewport.addChild(
		baseImageLayer,
		cellsGfx,
		coastBandsGfx,
		lakesGfx,
		riversGfx,
		contoursGfx,
		coastlinesGfx,
		burgsContainer,
		contextGfx,
		badgesContainer,
	);

	// --- 0. 图片底图局部对齐垫底（仅当主地图为图片底图且纹理就绪） ---
	let localImageTexture: Texture | null = null;
	let ownsLocalImageSource = false;
	let hasImageBackdrop = false;

	const currentMap = appStore.mapData;
	if (currentMap?.source.baseKind === "image") {
		const baseImg = getBaseImageElement();
		const baseTex = getBaseImageTexture();
		const imgW = baseImg && baseImg.naturalWidth > 0 ? baseImg.naturalWidth : (baseTex?.width ?? 0);
		const imgH = baseImg && baseImg.naturalHeight > 0 ? baseImg.naturalHeight : (baseTex?.height ?? 0);
		const crop = computeFieldImageCropRect(outlineBounds, currentMap.width, currentMap.height, imgW, imgH);

		if (crop && (baseImg || baseTex)) {
			const frame = new Rectangle(crop.srcX, crop.srcY, crop.srcWidth, crop.srcHeight);
			if (baseImg && baseImg.naturalWidth > 0) {
				const localSource = new ImageSource({ resource: baseImg });
				localImageTexture = new Texture({ source: localSource, frame });
				ownsLocalImageSource = true;
			} else if (baseTex) {
				localImageTexture = new Texture({ source: baseTex.source, frame });
				ownsLocalImageSource = false;
			}

			if (localImageTexture) {
				const bgSprite = new Sprite(localImageTexture);
				bgSprite.position.set(crop.worldX, crop.worldY);
				bgSprite.width = crop.worldWidth;
				bgSprite.height = crop.worldHeight;
				baseImageLayer.addChild(bgSprite);

				// 叠加主地图已擦除旧字的修补层
				if (currentMap.source.retouchStrokes?.length) {
					const retouchOverlay = new Graphics();
					renderRetouchStrokesInto(retouchOverlay, currentMap.source.retouchStrokes);
					baseImageLayer.addChild(retouchOverlay);
				}

				// 按 displayOutline 裁剪，使局部原图自然贴合战场六角边界
				if (terrain?.displayOutline?.length) {
					const maskGfx = new Graphics();
					for (const part of terrain.displayOutline) {
						if (!part.outer || part.outer.length < 3) continue;
						maskGfx
							.poly(
								part.outer.flatMap(([x, y]) => [x, y]),
								true,
							)
							.fill({ color: 0xffffff });
						for (const hole of part.holes) {
							if (hole && hole.length >= 3) {
								maskGfx
									.poly(
										hole.flatMap(([x, y]) => [x, y]),
										true,
									)
									.cut();
							}
						}
					}
					viewport.addChild(maskGfx);
					baseImageLayer.mask = maskGfx;
				}

				hasImageBackdrop = true;
			}
		}
	}

	// --- A. cells 绘制 ---
	if (terrain?.cells && !hasImageBackdrop) {
		for (const cell of terrain.cells) {
			if (!cell.polygon || cell.polygon.length < 3) continue;
			const flat = cell.polygon.flatMap(([x, y]) => [x, y]);
			cellsGfx.poly(flat, true).fill({ color: cell.color });
		}
	}

	// --- B. coastBands (带孔多边形) ---
	if (terrain?.coastBands) {
		for (const band of terrain.coastBands) {
			for (const part of band.parts) {
				if (!part.outer || part.outer.length < 3) continue;
				coastBandsGfx
					.poly(
						part.outer.flatMap(([x, y]) => [x, y]),
						true,
					)
					.fill({ color: band.color, alpha: band.alpha });
				for (const hole of part.holes) {
					if (hole && hole.length >= 3) {
						coastBandsGfx
							.poly(
								hole.flatMap(([x, y]) => [x, y]),
								true,
							)
							.cut();
					}
				}
			}
		}
	}

	// --- C. lakes (带孔多边形) ---
	if (terrain?.lakes) {
		for (const lake of terrain.lakes) {
			for (const part of lake.parts) {
				if (!part.outer || part.outer.length < 3) continue;
				lakesGfx
					.poly(
						part.outer.flatMap(([x, y]) => [x, y]),
						true,
					)
					.fill({ color: lake.color });
				for (const hole of part.holes) {
					if (hole && hole.length >= 3) {
						lakesGfx
							.poly(
								hole.flatMap(([x, y]) => [x, y]),
								true,
							)
							.cut();
					}
				}
			}
		}
	}

	// --- D. rivers (带孔多边形) ---
	if (terrain?.rivers) {
		for (const river of terrain.rivers) {
			for (const part of river.parts) {
				if (!part.outer || part.outer.length < 3) continue;
				riversGfx
					.poly(
						part.outer.flatMap(([x, y]) => [x, y]),
						true,
					)
					.fill({ color: river.color, alpha: river.alpha });
				for (const hole of part.holes) {
					if (hole && hole.length >= 3) {
						riversGfx
							.poly(
								hole.flatMap(([x, y]) => [x, y]),
								true,
							)
							.cut();
					}
				}
			}
		}
	}

	// --- E. contours (等高线折线) ---
	if (terrain?.contours) {
		for (const group of terrain.contours) {
			for (const line of group.lines) {
				if (!line.points || line.points.length < 2) continue;
				contoursGfx.moveTo(line.points[0][0], line.points[0][1]);
				for (let i = 1; i < line.points.length; i++) {
					contoursGfx.lineTo(line.points[i][0], line.points[i][1]);
				}
				if (line.closed) {
					contoursGfx.lineTo(line.points[0][0], line.points[0][1]);
				}
			}
			contoursGfx.stroke({
				color: group.style.color,
				width: group.style.width,
				alpha: group.style.alpha,
			});
		}
	}

	// --- F. coastlines (海岸线折线) ---
	if (terrain?.coastlines) {
		for (const group of terrain.coastlines) {
			for (const line of group.lines) {
				if (!line.points || line.points.length < 2) continue;
				coastlinesGfx.moveTo(line.points[0][0], line.points[0][1]);
				for (let i = 1; i < line.points.length; i++) {
					coastlinesGfx.lineTo(line.points[i][0], line.points[i][1]);
				}
				if (line.closed) {
					coastlinesGfx.lineTo(line.points[0][0], line.points[0][1]);
				}
			}
			coastlinesGfx.stroke({
				color: group.style.color,
				width: group.style.width,
				alpha: group.style.alpha,
			});
		}
	}

	// --- G. burgs (快照城市：点与名称) ---
	if (terrain?.burgs) {
		for (const burg of terrain.burgs) {
			const city = new Container();
			city.position.set(burg.x, burg.y);
			const burgsGfx = new Graphics();
			city.addChild(burgsGfx);
			const isCapital = burg.tier === "capital";
			const isProv = burg.tier === "provincial";
			const r = isCapital ? 4 : isProv ? 3 : 2;
			const color = isCapital ? 0xf59e0b : 0xffffff;
			burgsGfx.circle(0, 0, r).fill({ color }).stroke({ width: 1, color: 0x0f172a });

			const label = new Text({
				text: burg.name,
				style: new TextStyle({
					fontFamily: "system-ui, sans-serif",
					fontSize: 10,
					fontWeight: isCapital ? "bold" : "normal",
					fill: "#f8fafc",
					stroke: { color: "#0f172a", width: 2 },
				}),
				resolution: 3,
			});
			label.anchor.set(0.5, 0);
			label.position.set(0, r + 2);
			city.addChild(label);
			burgsContainer.addChild(city);
		}
	}

	const tierPriority = { capital: 0, provincial: 1, city: 2 };
	const rankedCities = burgsContainer.children
		.map((city, index) => ({
			city,
			priority: tierPriority[terrain.burgs[index].tier],
		}))
		.sort((a, b) => a.priority - b.priority);

	let cityLabelScale = 1;
	let cityLabelZoomBoost = false;
	let cityLabelDynamicLod = true;

	// 城市位置使用地图坐标；圆点、文字和间距使用屏幕像素。支持手动城名大小与动态避让/随缩放开关。
	function updateBurgScale(): void {
		const scale = viewport.scale.x;
		const zoomBoost = cityLabelZoomBoost
			? Math.min(2.4, 1 + Math.max(0, (scale - fitScale) / Math.max(fitScale, 1)) * 0.45)
			: 1;
		const effectiveScale = cityLabelScale * zoomBoost;
		const occupied: Rectangle[] = [];
		for (const { city } of rankedCities) {
			city.scale.set(1 / scale);
			const label = city.children[1] as Text;
			label.scale.set(effectiveScale);
			if (!cityLabelDynamicLod) {
				label.visible = true;
				continue;
			}
			const bounds = label.getLocalBounds();
			const w = bounds.width * effectiveScale;
			const h = bounds.height * effectiveScale;
			const box = new Rectangle(
				city.x * scale + label.x + bounds.x * effectiveScale - 4,
				city.y * scale + label.y + bounds.y * effectiveScale - 4,
				w + 8,
				h + 8,
			);
			label.visible = !occupied.some((other) => other.intersects(box));
			if (label.visible) occupied.push(box);
		}
	}
	updateBurgScale();
	viewport.on("zoomed", updateBurgScale);

	// --- H. contextOutline 压暗 (带孔外围遮罩) ---
	if (terrain?.contextOutline) {
		for (const part of terrain.contextOutline) {
			if (!part.outer || part.outer.length < 3) continue;
			contextGfx
				.poly(
					part.outer.flatMap(([x, y]) => [x, y]),
					true,
				)
				.fill({ color: "#090d16", alpha: 0.5 });
			for (const hole of part.holes) {
				if (hole && hole.length >= 3) {
					contextGfx
						.poly(
							hole.flatMap(([x, y]) => [x, y]),
							true,
						)
						.cut();
				}
			}
		}
	}

	// 4. 兵牌渲染与交互状态
	let dragUnitId: string | null = null;
	let dragStartWorld: [number, number] = [0, 0];
	let dragStartAnchor: [number, number] = [0, 0];
	const badges = new FieldBattleBadges(badgesContainer, (id, e) => {
		if (e.button !== 0 || dragUnitId !== null) return;
		const placement = badges.deployment(id)?.placement;
		if (placement?.state !== "known") return;
		e.stopPropagation();
		setInputOwner("fieldbattle");
		badges.select(id);
		hud.updateSelection(badges.selectedUnit);
		dragUnitId = id;
		const world = viewport.toWorld(e.global.x, e.global.y);
		dragStartWorld = [world.x, world.y];
		dragStartAnchor = [...placement.value.anchor];
		viewport.plugins.pause("drag");
	});

	function renderBadges() {
		badges.sync(battle, viewport.scale.x);
		hud.updateSelection(badges.selectedUnit);
	}

	function updateBadgeScale(size?: number) {
		badges.setScale(viewport.scale.x, size);
		hud.updateZoom();
	}

	function deselect() {
		badges.select(null);
		hud.updateSelection();
	}

	viewport.on("pointerdown", () => {
		setInputOwner("fieldbattle");
		if (badges.selectedUnit && dragUnitId === null) deselect();
	});

	// 全局拖拽与释放处理（拖动中只改显示，松手 pointerup 提交 upsert）
	const onPointerMove = (e: PointerEvent) => {
		if (dragUnitId === null) return;
		const canvas = app.canvas;
		const rect = canvas?.getBoundingClientRect() || root?.getBoundingClientRect();
		if (!rect) return;

		const screenX = e.clientX - rect.left;
		const screenY = e.clientY - rect.top;
		const world = viewport.toWorld(screenX, screenY);
		const dx = world.x - dragStartWorld[0];
		const dy = world.y - dragStartWorld[1];

		badges.move(dragUnitId, dragStartAnchor[0] + dx, dragStartAnchor[1] + dy);
	};

	const onPointerUp = (e: PointerEvent) => {
		if (dragUnitId === null) return;
		const id = dragUnitId;
		dragUnitId = null;
		viewport.plugins.resume("drag");

		const canvas = app.canvas;
		const rect = canvas?.getBoundingClientRect() || root?.getBoundingClientRect();
		if (rect) {
			const screenX = e.clientX - rect.left;
			const screenY = e.clientY - rect.top;
			const world = viewport.toWorld(screenX, screenY);
			const dx = world.x - dragStartWorld[0];
			const dy = world.y - dragStartWorld[1];

			if (Math.hypot(dx, dy) >= 1) {
				const dep = badges.deployment(id);
				if (dep && dep.placement.state === "known") {
					const moved = translateDeployment(dep, [dx, dy]);
					const batch: UnitEditBatch = {
						units: { upsert: [], remove: [] },
						deployments: { upsert: [moved], removeByUnitId: [] },
						sources: { upsert: [] },
					};
					applyFieldBattleBatch(battle, batch);
					ctx.onChange("units");
					renderBadges();
					return;
				}
			}
		}
		badges.restorePosition(id);
	};

	const onPointerCancel = () => {
		if (dragUnitId === null) return;
		badges.restorePosition(dragUnitId);
		dragUnitId = null;
		viewport.plugins.resume("drag");
	};

	if (typeof window !== "undefined") {
		window.addEventListener("pointermove", onPointerMove);
		window.addEventListener("pointerup", onPointerUp);
		window.addEventListener("pointercancel", onPointerCancel);
	}

	// 5. 视角手势防抖通知 (moved / zoomed 后 debounce 或 pointerup 写 battle.view 并 emit 'view')
	let viewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	function scheduleViewChange(): void {
		if (viewDebounceTimer) clearTimeout(viewDebounceTimer);
		viewDebounceTimer = setTimeout(() => {
			viewDebounceTimer = null;
			if (Number.isFinite(viewport.scale.x)) {
				battle.view = {
					scale: viewport.scale.x,
					x: viewport.position.x,
					y: viewport.position.y,
				};
				ctx.onChange("view");
			}
		}, 250);
	}

	function flushViewChange(): void {
		if (viewDebounceTimer) {
			clearTimeout(viewDebounceTimer);
			viewDebounceTimer = null;
			if (Number.isFinite(viewport.scale.x)) {
				battle.view = {
					scale: viewport.scale.x,
					x: viewport.position.x,
					y: viewport.position.y,
				};
				ctx.onChange("view");
			}
		}
	}

	viewport.on("moved", scheduleViewChange);
	viewport.on("zoomed", () => {
		updateBadgeScale();
		scheduleViewChange();
	});
	if (typeof window !== "undefined") {
		window.addEventListener("pointerup", flushViewChange);
	}

	// 6. Target 适配器绑定
	const fieldBattleTarget = createFieldBattleTarget(battle, {
		getCameraCenter: () => [viewport.center.x, viewport.center.y],
		onCommit: () => {
			ctx.onChange("units");
			renderBadges();
		},
	});

	// 删除选中单位
	function deleteSelected(): void {
		const unitId = badges.selectedUnit?.id;
		if (!unitId) return;
		onPointerCancel();
		const batch: UnitEditBatch = {
			units: { upsert: [], remove: [unitId] },
			deployments: { upsert: [], removeByUnitId: [unitId] },
			sources: { upsert: [] },
		};
		applyFieldBattleBatch(battle, batch);
		ctx.onChange("units");
		renderBadges();
	}

	function applyHistory(action: typeof undoFieldBattle) {
		onPointerCancel();
		if (action(battle)) {
			ctx.onChange("units");
			renderBadges();
		}
	}
	const undo = () => applyHistory(undoFieldBattle);
	const redo = () => applyHistory(redoFieldBattle);
	const hud = createFieldBattleHud(ctx, {
		target: fieldBattleTarget,
		viewScale: () => viewport.scale.x,
		renderBadges,
		resizeBadges: updateBadgeScale,
		deleteSelected,
		undo,
		redo,
		fit: () => {
			viewport.scale.set(fitScale);
			viewport.moveCenter(
				(outlineBounds.minX + outlineBounds.maxX) / 2,
				(outlineBounds.minY + outlineBounds.maxY) / 2,
			);
			constrainPosition();
			updateBurgScale();
			updateBadgeScale();
			scheduleViewChange();
		},
		updateCities: (scale, boost, dynamic) => {
			cityLabelScale = scale;
			cityLabelZoomBoost = boost;
			cityLabelDynamicLod = dynamic;
			updateBurgScale();
		},
	});
	renderBadges();

	const closeDesignerModal = (designerModal: Element): void => {
		const closeBtn = designerModal.querySelector<HTMLButtonElement>("#modal-close-btn");
		if (closeBtn) closeBtn.click();
		else designerModal.remove();
	};

	const isDesignerModalOpen = (): boolean => {
		if (typeof document === "undefined") return false;
		const modal =
			document.getElementById("garrison-custom-modal") ||
			document.querySelector<HTMLElement>(FIELD_BATTLE_DOM.designer);
		if (!modal) return false;
		if ((modal as HTMLElement).hidden) return false;
		if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
			const style = window.getComputedStyle(modal);
			if (style.display === "none" || style.visibility === "hidden") return false;
		} else if ((modal as HTMLElement).style?.display === "none") {
			return false;
		}
		return true;
	};

	// 8. 键盘交互（Delete, Ctrl+Z/Y, Esc, Space）
	const onKeyDown = (e: KeyboardEvent) => {
		if (!isFieldBattleOwner()) return;
		if (isTextInput(e.target)) return;

		// Esc: 先取消设计器，否则清空选择
		if (e.key === "Escape") {
			const designerModal =
				typeof document !== "undefined"
					? document.getElementById("garrison-custom-modal") ||
						document.querySelector(FIELD_BATTLE_DOM.designer)
					: null;
			if (designerModal) {
				closeDesignerModal(designerModal);
				return;
			}
			onPointerCancel();
			deselect();
			return;
		}

		// Delete / Backspace: 删除选中兵牌（设计器打开且可见时跳过，防止误删背后兵牌）
		if (e.key === "Delete" || e.key === "Backspace") {
			if (isDesignerModalOpen()) return;
			if (badges.selectedUnit) {
				e.preventDefault();
				deleteSelected();
			}
			return;
		}

		// Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y: 独立撤销栈
		const isCtrl = e.ctrlKey || e.metaKey;
		if (isCtrl && (e.key === "z" || e.key === "Z")) {
			e.preventDefault();
			if (e.shiftKey) redo();
			else undo();
			return;
		}
		if (isCtrl && (e.key === "y" || e.key === "Y")) {
			e.preventDefault();
			redo();
			return;
		}

		// Space: 由战场处理，不得触发主地图漫游
		if (e.code === "Space" || e.key === " ") {
			e.preventDefault();
		}
	};

	if (typeof window !== "undefined") {
		window.addEventListener("keydown", onKeyDown);
	}

	const onPointerDownRoot = () => {
		setInputOwner("fieldbattle");
	};
	root?.addEventListener("pointerdown", onPointerDownRoot);

	// 9. 销毁与保存视角句柄
	return {
		destroy(): void {
			app.renderer.off("resize", onResize);
			if (viewDebounceTimer) clearTimeout(viewDebounceTimer);
			if (typeof window !== "undefined") {
				window.removeEventListener("pointermove", onPointerMove);
				window.removeEventListener("pointerup", onPointerUp);
				window.removeEventListener("pointercancel", onPointerCancel);
				window.removeEventListener("pointerup", flushViewChange);
				window.removeEventListener("keydown", onKeyDown);
			}
			root?.removeEventListener("pointerdown", onPointerDownRoot);

			// 关闭设计器（未保存按取消）
			const designerModal =
				typeof document !== "undefined"
					? document.getElementById("garrison-custom-modal") ||
						document.querySelector(FIELD_BATTLE_DOM.designer)
					: null;
			if (designerModal) {
				closeDesignerModal(designerModal);
			}

			// 重置本战场历史撤销栈
			resetFieldBattleHistory(battle.id);

			hud.destroy();
			badges.destroy();

			// 仅销毁本场景自建的裁剪纹理句柄（不销毁主地图共享 TextureSource）
			if (localImageTexture) {
				localImageTexture.destroy(ownsLocalImageSource);
				localImageTexture = null;
			}

			// 从 host 移除并销毁相机容器（释放全部 GraphicsContext，但不销毁主地图共享纹理）
			baseImageLayer.mask = null;
			if (viewport.parent) {
				viewport.parent.removeChild(viewport);
			}
			viewport.destroy({ children: true, texture: false, textureSource: false, context: true });
		},

		saveView(): { scale: number; x: number; y: number } | undefined {
			if (
				Number.isFinite(viewport.scale?.x) &&
				Number.isFinite(viewport.position?.x) &&
				Number.isFinite(viewport.position?.y)
			) {
				return {
					scale: viewport.scale.x,
					x: viewport.position.x,
					y: viewport.position.y,
				};
			}
			return battle.view;
		},
	};
}

// 自动向窗口包注册本场景工场
setFieldBattleSceneFactory(createFieldBattleScene);
