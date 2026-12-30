import { polylineLength } from "./battle-geometry";
import { getStrokePoints } from "perfect-freehand";
import type { TacticalItem } from "./store";

export type Pt = [number, number];
export const ARROW_SCALE = 1.05;

export function computeKmPerPixel(mapWidthKm: number | undefined, mapWidthPx: number): number | undefined {
	if (
		typeof mapWidthKm !== "number" ||
		!Number.isFinite(mapWidthKm) ||
		mapWidthKm <= 0 ||
		!Number.isFinite(mapWidthPx) ||
		mapWidthPx <= 0
	) {
		return undefined;
	}
	return mapWidthKm / mapWidthPx;
}

export function formatMeasureDistance(pixelLength: number, kmPerPixel?: number): string {
	const safePx = Number.isFinite(pixelLength) && pixelLength > 0 ? pixelLength : 0;
	if (typeof kmPerPixel === "number" && Number.isFinite(kmPerPixel) && kmPerPixel > 0) {
		return `${(safePx * kmPerPixel).toFixed(1)} km`;
	}
	return `${Math.round(safePx)} px`;
}

export function measurePolyline(
	points: readonly Pt[],
	kmPerPixel?: number,
): { pixels: number; km: number | null; text: string } {
	const pixels = points.length >= 2 ? polylineLength(points as Pt[]) : 0;
	const hasScale = typeof kmPerPixel === "number" && Number.isFinite(kmPerPixel) && kmPerPixel > 0;
	const km = hasScale ? pixels * kmPerPixel : null;
	return {
		pixels,
		km,
		text: formatMeasureDistance(pixels, kmPerPixel),
	};
}

export function clampWidth(width: number): number {
	const n = Number(width);
	if (!Number.isFinite(n)) return 4;
	return Math.max(1, Math.min(20, n));
}

export function sanitizePoints(points: Pt[] | undefined): Pt[] {
	if (!Array.isArray(points)) return [];
	const out: Pt[] = [];
	for (const p of points) {
		if (!p || p.length < 2) continue;
		const x = Number(p[0]);
		const y = Number(p[1]);
		if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
		if (out.length) {
			const last = out[out.length - 1];
			if (Math.hypot(x - last[0], y - last[1]) < 0.01) continue;
		}
		out.push([x, y]);
	}
	return out;
}

function chaikin(points: Pt[], iterations: number): Pt[] {
	let pts = points;
	for (let it = 0; it < iterations; it++) {
		if (pts.length < 3) return pts;
		const out: Pt[] = [pts[0]];
		for (let i = 0; i < pts.length - 1; i++) {
			const a = pts[i];
			const b = pts[i + 1];
			out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
			out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
		}
		out.push(pts[pts.length - 1]);
		pts = out;
		if (pts.length > 1600) break;
	}
	return pts;
}

/**
 * 用 perfect-freehand 的 streamline 算法对鼠标采样点做去抖平滑。
 * 只取中心线，不采用它的变宽笔迹轮廓，保证军事线条宽度可控。
 */
export function freehandCenterline(points: Pt[], size: number): Pt[] {
	if (points.length < 3) return points.slice();
	try {
		const smoothed = getStrokePoints(points, {
			size: Math.max(1e-3, size),
			thinning: 0,
			smoothing: 0.56,
			streamline: 0.52,
			simulatePressure: false,
			last: true,
		});
		if (smoothed.length >= 2) {
			const out = smoothed.map((sp) => [sp.point[0], sp.point[1]] as Pt);
			// 保证首尾与原笔迹一致，避免图形脱离落笔/收笔位置
			out[0] = [points[0][0], points[0][1]];
			out[out.length - 1] = [points[points.length - 1][0], points[points.length - 1][1]];
			return out;
		}
	} catch {
		/* 平滑失败时退回轻量 Chaikin */
	}
	return chaikin(points, 1);
}

export function resample(points: Pt[], step: number): Pt[] {
	if (points.length < 2 || !(step > 0)) return points.slice();
	const out: Pt[] = [[points[0][0], points[0][1]]];
	let prev: Pt = [points[0][0], points[0][1]];
	for (let i = 1; i < points.length; i++) {
		const curr = points[i];
		let d = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
		while (d >= step) {
			const t = step / d;
			const nx = prev[0] + (curr[0] - prev[0]) * t;
			const ny = prev[1] + (curr[1] - prev[1]) * t;
			out.push([nx, ny]);
			prev = [nx, ny];
			d = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
			if (out.length > 2200) return out;
		}
	}
	const last = points[points.length - 1];
	const tail = out[out.length - 1];
	if (Math.hypot(last[0] - tail[0], last[1] - tail[1]) > 0.01) {
		out.push([last[0], last[1]]);
	}
	return out;
}

export function pointAtDistance(points: Pt[], distance: number): { point: Pt; tangent: Pt } {
	if (points.length === 0) return { point: [0, 0], tangent: [1, 0] };
	if (points.length === 1) return { point: points[0], tangent: [1, 0] };
	let acc = 0;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1];
		const b = points[i];
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len <= 1e-6) continue;
		if (acc + len >= distance) {
			const t = Math.max(0, Math.min(1, (distance - acc) / len));
			return {
				point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
				tangent: [(b[0] - a[0]) / len, (b[1] - a[1]) / len],
			};
		}
		acc += len;
	}
	const n = points.length;
	const a = points[n - 2];
	const b = points[n - 1];
	const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
	return {
		point: [b[0], b[1]],
		tangent: [(b[0] - a[0]) / len, (b[1] - a[1]) / len],
	};
}

export function slicePolyline(points: Pt[], start: number, end: number): Pt[] {
	if (points.length < 2 || end <= start) return [];
	const out: Pt[] = [];
	let acc = 0;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1];
		const b = points[i];
		const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (len <= 1e-6) continue;
		const segStart = acc;
		const segEnd = acc + len;
		if (segEnd >= start && segStart <= end) {
			const t0 = clamp((Math.max(start, segStart) - segStart) / len, 0, 1);
			const t1 = clamp((Math.min(end, segEnd) - segStart) / len, 0, 1);
			const p0: Pt = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
			const p1: Pt = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
			if (!out.length || Math.hypot(p0[0] - out[out.length - 1][0], p0[1] - out[out.length - 1][1]) > 0.01) {
				out.push(p0);
			}
			if (Math.hypot(p1[0] - out[out.length - 1][0], p1[1] - out[out.length - 1][1]) > 0.01) {
				out.push(p1);
			}
		}
		acc = segEnd;
		if (acc >= end) break;
	}
	return out;
}

function tangentAt(points: Pt[], index: number): Pt {
	if (points.length < 2) return [1, 0];
	const a = points[Math.max(0, index - 1)];
	const b = points[Math.min(points.length - 1, index + 1)];
	return normalize(b[0] - a[0], b[1] - a[1]);
}

export function buildRibbonPolygon(points: Pt[], half: number): number[] {
	if (points.length < 2) return [];
	const left: Pt[] = [];
	const right: Pt[] = [];
	for (let i = 0; i < points.length; i++) {
		const t = tangentAt(points, i);
		const nx = -t[1];
		const ny = t[0];
		left.push([points[i][0] + nx * half, points[i][1] + ny * half]);
		right.push([points[i][0] - nx * half, points[i][1] - ny * half]);
	}
	const poly: number[] = [];
	for (const p of left) poly.push(p[0], p[1]);
	for (let i = right.length - 1; i >= 0; i--) {
		poly.push(right[i][0], right[i][1]);
	}
	return poly;
}

export function buildArrowPolygon(
	points: Pt[],
	half: number,
	headHalf: number,
	headLen: number,
	inv = 1,
): number[] {
	const total = polylineLength(points);
	if (total < 1 * inv) return [];
	const hLen = Math.min(headLen, Math.max(3 * inv, total * 0.6));
	const shaftLen = Math.max(0, total - hLen);
	const shaft = slicePolyline(points, 0, shaftLen);

	if (shaft.length < 2) {
		const a = points[0];
		const b = points[points.length - 1];
		const d = normalize(b[0] - a[0], b[1] - a[1]);
		const n: Pt = [-d[1], d[0]];
		const base: Pt = [b[0] - d[0] * hLen, b[1] - d[1] * hLen];
		return [
			base[0] + n[0] * headHalf,
			base[1] + n[1] * headHalf,
			b[0],
			b[1],
			base[0] - n[0] * headHalf,
			base[1] - n[1] * headHalf,
		];
	}

	const left: Pt[] = [];
	const right: Pt[] = [];
	for (let i = 0; i < shaft.length; i++) {
		const t = tangentAt(shaft, i);
		const nx = -t[1];
		const ny = t[0];
		left.push([shaft[i][0] + nx * half, shaft[i][1] + ny * half]);
		right.push([shaft[i][0] - nx * half, shaft[i][1] - ny * half]);
	}

	const base = shaft[shaft.length - 1];
	const tip = points[points.length - 1];
	const d = normalize(tip[0] - base[0], tip[1] - base[1]);
	const n: Pt = [-d[1], d[0]];

	const poly: number[] = [];
	for (const p of left) poly.push(p[0], p[1]);
	poly.push(base[0] + n[0] * headHalf, base[1] + n[1] * headHalf);
	poly.push(tip[0], tip[1]);
	poly.push(base[0] - n[0] * headHalf, base[1] - n[1] * headHalf);
	for (let i = right.length - 1; i >= 0; i--) {
		poly.push(right[i][0], right[i][1]);
	}
	return poly;
}

export function offsetPolyline(points: Pt[], offset: number): Pt[] {
	const out: Pt[] = [];
	for (let i = 0; i < points.length; i++) {
		const t = tangentAt(points, i);
		out.push([points[i][0] - t[1] * offset, points[i][1] + t[0] * offset]);
	}
	return out;
}

export function distanceToItem(point: Pt, item: TacticalItem): number {
	const pts = sanitizePoints(item.points);
	if (pts.length < 2) return Infinity;
	let best = Infinity;
	for (let i = 1; i < pts.length; i++) {
		best = Math.min(best, distanceToSegment(point, pts[i - 1], pts[i]));
	}
	return best;
}

function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const len2 = dx * dx + dy * dy;
	if (len2 < 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
	let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
	t = Math.max(0, Math.min(1, t));
	const x = a[0] + dx * t;
	const y = a[1] + dy * t;
	return Math.hypot(p[0] - x, p[1] - y);
}

export function normalize(x: number, y: number): Pt {
	const len = Math.hypot(x, y);
	if (len < 1e-6) return [1, 0];
	return [x / len, y / len];
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

export function labelAnchor(
	item: TacticalItem,
	inv: number,
): {
	pos: Pt;
	rotation: number;
} {
	const raw = sanitizePoints(item.points);
	const step = (item.type === "arrow" ? 4 : 5) * inv;
	const pts = resample(freehandCenterline(raw, Math.max(4, clampWidth(item.width) * 2) * inv), step);
	if (pts.length < 2) {
		return { pos: raw[0] ?? [0, 0], rotation: 0 };
	}
	const total = polylineLength(pts);
	const fraction = item.type === "arrow" ? 0.46 : 0.5;
	const at = pointAtDistance(pts, total * fraction);
	const n: Pt = [-at.tangent[1], at.tangent[0]];
	const width = clampWidth(item.width);
	let offset: number;
	let side: number;
	if (item.type === "frontline") {
		side = item.flipSide ? 1 : -1; // 标注放在齿的另一侧
		offset = Math.max(20, width * 3.3) * inv;
	} else {
		side = 1;
		offset = Math.max(20, width * 3.3 * ARROW_SCALE) * inv;
	}
	const pos: Pt = [at.point[0] + n[0] * offset * side, at.point[1] + n[1] * offset * side];

	let rotation = Math.atan2(at.tangent[1], at.tangent[0]);
	if (rotation > Math.PI / 2 || rotation < -Math.PI / 2) {
		rotation += Math.PI;
	}
	return { pos, rotation };
}

export function hitTest(items: readonly TacticalItem[], point: Pt, inv: number): TacticalItem | null {
	let best: TacticalItem | null = null;
	let bestDist = Infinity;
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		const threshold =
			item.type === "arrow"
				? Math.max(10, item.width * 3.3 * ARROW_SCALE) * inv
				: Math.max(12, item.width * 3.0) * inv;
		const d = distanceToItem(point, item);
		if (d <= threshold && d < bestDist) {
			best = item;
			bestDist = d;
		}
	}

	return best;
}
