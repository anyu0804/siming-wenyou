import { Container, Graphics, Text } from "pixi.js";
import { polylineLength } from "./battle-geometry";
import type { TacticalItem } from "./store";
import {
	type Pt,
	ARROW_SCALE,
	clampWidth,
	sanitizePoints,
	resample,
	freehandCenterline,
	pointAtDistance,
	slicePolyline,
	buildRibbonPolygon,
	buildArrowPolygon,
	offsetPolyline,
	normalize,
	labelAnchor,
} from "./tactical-geometry";

interface ItemView {
	shape: Graphics;
	label?: ReturnType<typeof makeLabel>;
	previous?: TacticalItem;
	inv?: number;
}

// 坐标在提交时整体替换，工具栏则原地改样式。保留浅快照以识别两种编辑。
function sameShape(a: TacticalItem | undefined, b: TacticalItem): boolean {
	return (
		!!a &&
		a.points === b.points &&
		a.type === b.type &&
		a.color === b.color &&
		a.width === b.width &&
		a.flipSide === b.flipSide &&
		a.arrowStyle === b.arrowStyle &&
		a.toothStyle === b.toothStyle
	);
}

function place(parent: Container, child: Container, index: number) {
	if (parent.children[index] !== child) parent.addChildAt(child, index);
}

/** 高亮在所有笔画下方，文字在所有笔画上方，拖动时仅同步目标的三个变换。 */
export class TacticalLayer {
	readonly root = new Container();
	private readonly highlight = new Graphics();
	private readonly shapes = new Container();
	private readonly labels = new Container();
	private readonly views = new Map<string, ItemView>();
	private selected: string | null = null;

	constructor() {
		this.root.eventMode = "none";
		this.root.addChild(this.highlight, this.shapes, this.labels);
	}

	sync(items: readonly TacticalItem[], selected: string | null, inv: number) {
		const live = new Set<string>();
		let shapeIndex = 0,
			labelIndex = 0;
		let refreshHighlight = false;
		for (const item of items) {
			if (!item.points || item.points.length < 2) continue;
			live.add(item.id);
			let view = this.views.get(item.id);
			if (!view) {
				view = { shape: new Graphics({ label: item.id }) };
				this.views.set(item.id, view);
			}
			place(this.shapes, view.shape, shapeIndex++);
			const prev = view.previous;
			const redraw = view.inv !== inv || !sameShape(prev, item);
			if (redraw) {
				drawShape(view.shape, item, inv);
				view.inv = inv;
				if (item.id === selected) refreshHighlight = true;
			}
			const label = (item.label ?? "").trim();
			const relabel = prev?.label !== item.label || prev?.color !== item.color;
			if (relabel) {
				view.label?.container.destroy({ children: true, context: true });
				view.label = label ? makeLabel(item, label) : undefined;
				view.label?.select(item.id === selected);
			}
			if (view.label) {
				const { container } = view.label;
				place(this.labels, container, labelIndex++);
				if (redraw || relabel) {
					const { pos, rotation } = labelAnchor(item, inv);
					container.position.set(pos[0] + view.shape.x, pos[1] + view.shape.y);
					container.rotation = rotation;
					container.scale.set(inv);
				}
			}
			if (redraw || relabel) view.previous = { ...item };
		}
		for (const [id, view] of this.views) {
			if (live.has(id)) continue;
			view.shape.destroy({ context: true });
			view.label?.container.destroy({ children: true, context: true });
			this.views.delete(id);
		}
		this.select(selected, refreshHighlight);
	}

	select(id: string | null, refresh = false) {
		const view = id === null ? undefined : this.views.get(id);
		const next = view ? id : null;
		if (this.selected !== next) {
			if (this.selected !== null) this.views.get(this.selected)?.label?.select(false);
			this.selected = next;
			view?.label?.select(true);
		} else if (!refresh) return;
		if (view?.previous && view.inv !== undefined) {
			drawShape(this.highlight, view.previous, view.inv, true);
			this.highlight.position.copyFrom(view.shape.position);
		} else this.highlight.clear();
	}

	translate(id: string, dx: number, dy: number) {
		const view = this.views.get(id);
		if (!view) return;
		const label = view.label?.container;
		if (label) {
			label.x += dx - view.shape.x;
			label.y += dy - view.shape.y;
		}
		view.shape.position.set(dx, dy);
		if (this.selected === id) this.highlight.position.set(dx, dy);
	}
}

export function drawShape(g: Graphics, item: TacticalItem, inv: number, highlight = false) {
	g.clear();
	drawItemInto(
		g,
		item,
		highlight ? 0x38bdf8 : parseColor(item.color),
		highlight ? 0.42 : 1,
		clampWidth(item.width) + (highlight ? 6 : 0),
		inv,
	);
}
function makeLabel(item: TacticalItem, label: string) {
	const fontSize = 12;
	const text = new Text({
		text: label,
		style: {
			fontFamily: '"Microsoft YaHei", "PingFang SC", sans-serif',
			fontSize,
			fontWeight: "600",
			fill: 0xf8fafc,
			stroke: { color: 0x020617, width: 2.5 },
			letterSpacing: 0.4,
		},
	});
	text.anchor.set(0.5);

	const w = Math.max(1, text.width);
	const h = Math.max(1, text.height);
	const padX = 6;
	const padY = 4;
	const radius = 5;
	const plate = new Graphics();
	plate
		.roundRect(-w / 2 - padX, -h / 2 - padY, w + padX * 2, h + padY * 2, radius)
		.fill({ color: 0x0b1220, alpha: 0.76 })
		.rect(-w / 2 - padX, -h / 2 - padY, 2.5, h + padY * 2)
		.fill({ color: parseColor(item.color), alpha: 0.95 });
	const outline = new Graphics();
	outline
		.roundRect(-w / 2 - padX, -h / 2 - padY, w + padX * 2, h + padY * 2, radius)
		.stroke({ width: 1, color: 0x38bdf8, alpha: 0.9 });
	const container = new Container();
	container.addChild(plate, outline, text);
	return {
		container,
		select(selected: boolean) {
			outline.visible = selected;
			text.style.fill = selected ? 0xbae6fd : 0xf8fafc;
		},
	};
}
function drawItemInto(
	g: Graphics,
	item: TacticalItem,
	color: number,
	alpha: number,
	width: number,
	inv: number,
) {
	if (item.type === "frontline") {
		drawFrontline(g, item, color, alpha, width, inv);
	} else {
		drawArrow(g, item, color, alpha, width, inv);
	}
}

function drawFrontline(
	g: Graphics,
	item: TacticalItem,
	color: number,
	alpha: number,
	width: number,
	inv: number,
) {
	const raw = sanitizePoints(item.points);
	if (raw.length < 2) return;

	const pts = resample(
		freehandCenterline(raw, Math.max(4, width * 2) * inv),
		Math.max(3, Math.min(9, width * 0.9)) * inv,
	);
	if (pts.length < 2) return;

	const total = polylineLength(pts);
	const solid = alpha >= 0.99;
	const side = item.flipSide ? -1 : 1;
	// 战线与箭头同为屏幕恒定尺寸：齿距/齿高/线宽随缩放反向补偿
	const spacing = Math.max(7 * inv, width * 3.15 * inv);
	const toothWidth = spacing * 0.62;
	const toothHeight = Math.max(5 * inv, width * 2.15 * inv);
	const dark = darken(color, 0.55);

	// 齿：先统一生成路径，再一次性填充/描边
	const toothMode = item.toothStyle === "semicircle" ? "semicircle" : "sawtooth";
	let hasTooth = false;
	const emitTooth = (s: number) => {
		const at = pointAtDistance(pts, s);
		const n: Pt = [-at.tangent[1] * side, at.tangent[0] * side];
		if (toothMode === "semicircle") {
			const r = toothHeight * 0.56;
			const cx = at.point[0] + n[0] * r * 0.52;
			const cy = at.point[1] + n[1] * r * 0.52;
			g.circle(cx, cy, r);
			hasTooth = true;
		} else {
			const t = at.tangent;
			const halfW = toothWidth / 2;
			const ax = at.point[0] - t[0] * halfW;
			const ay = at.point[1] - t[1] * halfW;
			const bx = at.point[0] + t[0] * halfW;
			const by = at.point[1] + t[1] * halfW;
			const apexX = at.point[0] + n[0] * toothHeight + t[0] * toothWidth * 0.34;
			const apexY = at.point[1] + n[1] * toothHeight + t[1] * toothWidth * 0.34;
			g.poly([ax, ay, apexX, apexY, bx, by]);
			hasTooth = true;
		}
	};

	for (let s = spacing * 0.45; s < total - 1 * inv; s += spacing) {
		emitTooth(s);
	}
	if (!hasTooth && total >= spacing * 0.45) {
		emitTooth(total * 0.5);
	}

	if (hasTooth) {
		g.fill({ color, alpha });
		if (solid) {
			g.stroke({
				width: 0.8 * inv,
				color: dark,
				alpha: 0.95,
				join: "round",
			});
		}
	}

	// 主线：深色包边 + 主色芯线
	strokePolyline(g, pts, (width + (solid ? 2.2 : 0)) * inv, solid ? dark : color, alpha, solid ? 0.9 : 1);
	strokePolyline(g, pts, width * inv, color, alpha, 1);
}

function drawArrow(
	g: Graphics,
	item: TacticalItem,
	color: number,
	alpha: number,
	width: number,
	inv: number,
) {
	const raw = sanitizePoints(item.points);
	if (raw.length < 2) return;

	let pts = resample(
		freehandCenterline(raw, Math.max(4, width * 2) * inv),
		Math.max(2.5, width * 0.45) * inv,
	);
	if (pts.length < 2) return;
	if (item.flipSide) pts = pts.slice().reverse();

	const total = polylineLength(pts);
	if (total < 3 * inv) return;

	const solid = alpha >= 0.99;
	const dark = darken(color, 0.55);
	const style = item.arrowStyle || "solid";
	const half = Math.max(1.2, width * 1.35 * ARROW_SCALE) * inv;
	const headHalf = Math.max(2.4, width * 2.9 * ARROW_SCALE) * inv;
	// 描边跟箭身成比例（约 40%），屏幕下限 0.55px——最小档时头部不能被深边吃掉
	const edge = Math.max(0.55 * inv, Math.min(1.35 * inv, half * 0.4));
	const headLen = Math.min(
		Math.max(Math.max(7, width * 4.8 * ARROW_SCALE) * inv, headHalf * 2.2),
		Math.max(4 * inv, total * 0.55),
	);

	if (style === "double-retreat") {
		const offset = half * 0.98;
		const laneHalf = Math.max(0.5 * inv, half * 0.56);
		const lanes: Pt[][] = [offsetPolyline(pts, offset), offsetPolyline(pts, -offset)];
		for (const lane of lanes) {
			const poly = buildArrowPolygon(
				lane,
				laneHalf,
				Math.max(1.5 * inv, headHalf * 0.62),
				Math.max(4 * inv, headLen * 0.86),
				inv,
			);
			if (poly.length < 6) continue;
			g.poly(poly).fill({ color, alpha });
			if (solid) {
				g.poly(poly).stroke({
					width: Math.max(0.45 * inv, edge * 0.85),
					color: dark,
					alpha: 0.95,
					join: "round",
				});
			}
		}
		return;
	}

	if (style === "dashed") {
		const bodyLen = Math.max(0, total - headLen * 0.9);
		const dash = Math.max(3 * inv, width * 2.3 * ARROW_SCALE * inv);
		const gap = Math.max(2 * inv, width * 1.35 * ARROW_SCALE * inv);
		for (let s = 0; s < bodyLen; s += dash + gap) {
			const e = Math.min(bodyLen, s + dash);
			if (e - s < 1.2 * inv) continue;
			const seg = slicePolyline(pts, s, e);
			const poly = buildRibbonPolygon(seg, half);
			if (poly.length < 6) continue;
			g.poly(poly).fill({ color, alpha });
			if (solid) {
				g.poly(poly).stroke({
					width: Math.max(0.4 * inv, edge * 0.74),
					color: dark,
					alpha: 0.9,
					join: "round",
				});
			}
		}

		const base = pointAtDistance(pts, Math.max(0, total - headLen)).point;
		const tip = pts[pts.length - 1];
		const d = normalize(tip[0] - base[0], tip[1] - base[1]);
		const n: Pt = [-d[1], d[0]];
		const headPoly = [
			base[0] + n[0] * headHalf,
			base[1] + n[1] * headHalf,
			tip[0],
			tip[1],
			base[0] - n[0] * headHalf,
			base[1] - n[1] * headHalf,
		];
		g.poly(headPoly).fill({ color, alpha });
		if (solid) {
			g.poly(headPoly).stroke({
				width: Math.max(0.45 * inv, edge * 0.85),
				color: dark,
				alpha: 0.95,
				join: "round",
			});
		}
		return;
	}

	const poly = buildArrowPolygon(pts, half, headHalf, headLen, inv);
	if (poly.length < 6) return;
	g.poly(poly).fill({ color, alpha });
	if (solid) {
		g.poly(poly).stroke({
			width: edge,
			color: dark,
			alpha: 0.95,
			join: "round",
		});
	}
}

export function strokePolyline(
	g: Graphics,
	pts: Pt[],
	width: number,
	color: number,
	alpha: number,
	colorAlpha: number,
) {
	g.moveTo(pts[0][0], pts[0][1]);
	for (let i = 1; i < pts.length; i++) {
		g.lineTo(pts[i][0], pts[i][1]);
	}
	g.stroke({
		width,
		color,
		alpha: alpha * colorAlpha,
		cap: "round",
		join: "round",
	});
}

function parseColor(color: string): number {
	const fallback = 0xef4444;
	if (typeof color !== "string") return fallback;
	const value = color.trim();
	if (value.startsWith("#")) {
		const hex = value.slice(1);
		if (hex.length === 3) {
			return parseInt(
				hex
					.split("")
					.map((c) => c + c)
					.join(""),
				16,
			);
		}
		if (hex.length === 6 || hex.length === 8) {
			return parseInt(hex.slice(0, 6), 16);
		}
	}
	const rgb = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
	if (rgb) {
		return (Number(rgb[1]) << 16) | (Number(rgb[2]) << 8) | Number(rgb[3]);
	}
	return fallback;
}

function darken(color: number, factor: number): number {
	const r = Math.max(0, Math.min(255, Math.round(((color >> 16) & 0xff) * factor)));
	const g = Math.max(0, Math.min(255, Math.round(((color >> 8) & 0xff) * factor)));
	const b = Math.max(0, Math.min(255, Math.round((color & 0xff) * factor)));
	return (r << 16) | (g << 8) | b;
}

/** 同一条测距轨与里程牌在移动和缩放时原位更新，退出工具时由调用方销毁。 */
export class MeasurementView extends Container {
	private readonly line = new Graphics();
	private readonly pill = new Container();
	private readonly plate = new Graphics();
	private readonly distanceText = new Text({
		style: {
			fontFamily: '"Microsoft YaHei", "PingFang SC", ui-monospace, monospace',
			fontSize: 12,
			fontWeight: "700",
			fill: 0xe0f2fe,
			stroke: { color: 0x020617, width: 2.5 },
		},
	});

	constructor() {
		super();
		this.distanceText.anchor.set(0.5);
		this.pill.addChild(this.plate, this.distanceText);
		this.addChild(this.line, this.pill);
	}

	updateDistance(measurePoints: Pt[], result: { text: string; pixels: number }, inv: number) {
		const g = this.line.clear();
		// 深色衬线 + 亮青虚线/实线测距轨
		strokePolyline(g, measurePoints, 4.2 * inv, 0x020617, 0.78, 1);
		strokePolyline(g, measurePoints, 2.2 * inv, 0x38bdf8, 0.96, 1);

		const first = measurePoints[0];
		const last = measurePoints[measurePoints.length - 1];
		g.circle(first[0], first[1], 3.8 * inv)
			.fill({ color: 0x38bdf8, alpha: 0.95 })
			.stroke({ width: 1.4 * inv, color: 0x020617, alpha: 0.9 });
		g.circle(last[0], last[1], 4.4 * inv)
			.fill({ color: 0xf8fafc, alpha: 0.96 })
			.stroke({ width: 1.6 * inv, color: 0x0284c7, alpha: 0.95 });

		// 里程标签锚定在中点或终点上方
		const mid = pointAtDistance(measurePoints, result.pixels * 0.5).point;
		const anchor = result.pixels > 40 * inv ? mid : last;

		if (this.distanceText.text !== result.text) {
			this.distanceText.text = result.text;
			const w = Math.max(1, this.distanceText.width);
			const h = Math.max(1, this.distanceText.height);
			this.plate
				.clear()
				.roundRect(-w / 2 - 7, -h / 2 - 4, w + 14, h + 8, 6)
				.fill({ color: 0x0b1220, alpha: 0.88 })
				.stroke({ width: 1.2, color: 0x38bdf8, alpha: 0.92 });
		}
		this.pill.scale.set(inv);
		this.pill.position.set(anchor[0], anchor[1] - 18 * inv);
	}
}
