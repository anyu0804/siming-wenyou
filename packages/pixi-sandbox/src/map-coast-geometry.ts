import type { FieldRing, FieldStrokeStyle } from "./field-battle-types";
import type { MapData } from "./store";
import { SEA_LEVEL } from "./map-loader";
import { cellLocatorFor } from "./map-cell-index";

const COAST_LINE = "#21323d";

export interface EdgeRecord {
	i: number;
	j: number;
	ax: number;
	ay: number;
	bx: number;
	by: number;
}

/**
 * 一次性建立无向边表：同一条棱只留一条记录，两侧地块都记下。
 * 结果按 MapData 身份缓存在 WeakMap：棱只来自 `cells.polygons`，同一实例内不变；高度重刷不影响边表。
 */
const edgeRecordCache = new WeakMap<MapData, EdgeRecord[]>();

export function buildEdgeRecords(data: MapData): EdgeRecord[] {
	const cached = edgeRecordCache.get(data);
	if (cached) return cached;

	const records: EdgeRecord[] = [];
	const seen = new Map<string, number>();
	const polygons = data.cells.polygons;

	for (let cellId = 0; cellId < data.cells.count; cellId++) {
		const polygon = polygons[cellId];
		const length = polygon.length;
		if (length < 3) continue;
		for (let k = 0; k < length; k++) {
			const a = polygon[k];
			const b = polygon[(k + 1) % length];
			const key = edgeKey(a, b);
			const found = seen.get(key);
			if (found === undefined) {
				seen.set(key, records.length);
				records.push({ i: cellId, j: -1, ax: a[0], ay: a[1], bx: b[0], by: b[1] });
			} else if (records[found].j === -1) {
				records[found].j = cellId;
			}
		}
	}
	edgeRecordCache.set(data, records);
	return records;
}

const edgeKey = (a: [number, number], b: [number, number]): string => {
	const keyA = `${Math.round(a[0] * 100)},${Math.round(a[1] * 100)}`;
	const keyB = `${Math.round(b[0] * 100)},${Math.round(b[1] * 100)}`;
	return keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
};

// --- 海岸线：链化 + Chaikin 平滑 + 浅海晕染 -----------------------------------
type Pt = [number, number];
interface CoastChain {
	points: Pt[];
	closed: boolean;
}

// 由内到外三层水晕：近岸浓、外缘淡，叠加成连续渐变（羊皮纸观感）
export const COAST_BANDS: Array<{ offset: number; color: string; alpha: number }> = [
	{ offset: 30, color: "#4a90c4", alpha: 0.12 },
	{ offset: 16, color: "#5da5d6", alpha: 0.15 },
	{ offset: 7, color: "#7cc4e8", alpha: 0.17 },
];

export const COAST_LINE_STYLE: FieldStrokeStyle = { color: COAST_LINE, width: 1.25, alpha: 0.9 };

export interface CoastGeometry {
	bands: { polygon: number[]; color: string; alpha: number }[];
	lines: { points: FieldRing; closed: boolean }[];
}

const coastVKey = (x: number, y: number): string => `${Math.round(x * 100)},${Math.round(y * 100)}`;

/** 把离散海岸棱按共享顶点顺序连成折线链（闭合环或开放链），顶点度数 >2 时任取一支继续 */
function chainCoastEdges(coastEdges: EdgeRecord[]): CoastChain[] {
	const openAt = new Map<string, number[]>();
	const used = new Array<boolean>(coastEdges.length).fill(false);
	const enqueue = (key: string, idx: number) => {
		const list = openAt.get(key);
		if (list) list.push(idx);
		else openAt.set(key, [idx]);
	};
	coastEdges.forEach((edge, idx) => {
		enqueue(coastVKey(edge.ax, edge.ay), idx);
		enqueue(coastVKey(edge.bx, edge.by), idx);
	});

	const takeEdgeAt = (key: string): EdgeRecord | null => {
		const list = openAt.get(key);
		while (list && list.length) {
			const idx = list.pop()!;
			if (!used[idx]) {
				used[idx] = true;
				return coastEdges[idx];
			}
		}
		return null;
	};

	const chains: CoastChain[] = [];
	for (let seed = 0; seed < coastEdges.length; seed++) {
		if (used[seed]) continue;
		used[seed] = true;
		const e = coastEdges[seed];
		const pts: Pt[] = [
			[e.ax, e.ay],
			[e.bx, e.by],
		];
		const startKey = coastVKey(e.ax, e.ay);

		// 向尾部生长，长回起点即闭合环
		let tailKey = coastVKey(e.bx, e.by);
		let closed = false;
		while (true) {
			if (tailKey === startKey) {
				closed = true;
				pts.pop();
				break;
			}
			const next = takeEdgeAt(tailKey);
			if (!next) break;
			if (coastVKey(next.bx, next.by) === tailKey) {
				pts.push([next.ax, next.ay]);
				tailKey = coastVKey(next.ax, next.ay);
			} else {
				pts.push([next.bx, next.by]);
				tailKey = coastVKey(next.bx, next.by);
			}
		}

		if (!closed) {
			// 开放链再向头部生长
			let headKey = startKey;
			while (true) {
				const prev = takeEdgeAt(headKey);
				if (!prev) break;
				if (coastVKey(prev.ax, prev.ay) === headKey) {
					pts.unshift([prev.bx, prev.by]);
					headKey = coastVKey(prev.bx, prev.by);
				} else {
					pts.unshift([prev.ax, prev.ay]);
					headKey = coastVKey(prev.ax, prev.ay);
				}
			}
		}
		chains.push({ points: pts, closed });
	}
	return chains;
}

/** Chaikin 切角平滑；开放链保留首尾端点，闭合链整体切角成环 */
function chaikinSmoothChain(points: Pt[], iterations: number, closed: boolean): Pt[] {
	let pts = points.slice();
	if (pts.length > 3000) {
		// 超长海岸环先等距抽稀，控制两轮切角后的顶点规模
		const step = Math.ceil(pts.length / 3000);
		pts = pts.filter((_, i) => i % step === 0);
		if (closed) pts.push(pts[0]);
	}
	for (let it = 0; it < iterations; it++) {
		if (closed) {
			if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) {
				// 已含重复首点
			} else {
				pts.push(pts[0]);
			}
		}
		if (pts.length < 3) return points.slice();
		const n = pts.length;
		const out: Pt[] = [];
		for (let i = 0; i < n - 1; i++) {
			const a = pts[i];
			const b = pts[i + 1];
			out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
			out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
		}
		if (!closed) {
			out.unshift(pts[0]);
			out.push(pts[n - 1]);
		}
		pts = out;
	}
	return pts;
}

function offsetChain(points: Pt[], dist: number): Pt[] {
	const out: Pt[] = [];
	for (let i = 0; i < points.length; i++) {
		const a = points[Math.max(0, i - 1)];
		const b = points[Math.min(points.length - 1, i + 1)];
		let tx = b[0] - a[0];
		let ty = b[1] - a[1];
		const len = Math.hypot(tx, ty) || 1;
		tx /= len;
		ty /= len;
		out.push([points[i][0] - ty * dist, points[i][1] + tx * dist]);
	}
	return out;
}

/**
 * 平滑海岸链 -> 海域一侧的带状晕染多边形。
 * 偏移方向不依赖链绕向：两侧候选各采样数点，用最近格的水陆属性投票取水侧。
 */
function buildCoastBandPoly(
	smooth: Pt[],
	dist: number,
	isWater: (id: number) => boolean,
	locate: (x: number, y: number) => number,
): number[] {
	if (smooth.length < 2) return [];
	const sideA = offsetChain(smooth, dist);
	const sideB = offsetChain(smooth, -dist);

	let votesA = 0;
	let votesB = 0;
	const samples = Math.min(9, smooth.length);
	for (let s = 0; s < samples; s++) {
		const idx = Math.floor(((s + 0.5) / samples) * smooth.length);
		const cellA = locate(sideA[idx][0], sideA[idx][1]);
		if (cellA >= 0 && isWater(cellA)) votesA++;
		const cellB = locate(sideB[idx][0], sideB[idx][1]);
		if (cellB >= 0 && isWater(cellB)) votesB++;
	}
	const outer = votesA >= votesB ? sideA : sideB;

	const poly: number[] = [];
	for (const p of outer) poly.push(p[0], p[1]);
	for (let i = smooth.length - 1; i >= 0; i--) poly.push(smooth[i][0], smooth[i][1]);
	return poly;
}

/**
 * 由一段平滑海岸折线生成某一层晕染多边形；水侧投票与主地图一致。
 * 供战场快照对已裁剪到展示范围的中心线片段复用。
 */
export function buildCoastBandPolygon(data: MapData, points: FieldRing, offset: number): number[] {
	const { cells } = data;
	const isWater = (cellId: number) => cellId < 0 || cells.h[cellId] < SEA_LEVEL;
	return buildCoastBandPoly(points, offset, isWater, cellLocatorFor(data));
}

/**
 * 海岸晕染带与海岸线本体（主地图绘制与战场快照同源）。
 * 只依赖 MapData 与边表；陆地/水域判定用 `cells.h < SEA_LEVEL`，与 `drawBorders` 一致。
 */
export function collectCoastGeometry(data: MapData, edgeRecords: EdgeRecord[]): CoastGeometry {
	const { cells } = data;
	const isWater = (cellId: number) => cellId < 0 || cells.h[cellId] < SEA_LEVEL;

	const coastEdges: EdgeRecord[] = [];
	for (const edge of edgeRecords) {
		const waterI = isWater(edge.i);
		const waterJ = edge.j < 0 ? true : isWater(edge.j);
		if (waterI !== waterJ) coastEdges.push(edge);
	}

	const locate = cellLocatorFor(data);
	const lines: { points: FieldRing; closed: boolean }[] = [];
	const smoothChains: Pt[][] = [];
	for (const chain of chainCoastEdges(coastEdges)) {
		if (chain.points.length < 2) continue;
		const smooth = chaikinSmoothChain(chain.points, 2, chain.closed);
		smoothChains.push(smooth);
		lines.push({ points: smooth, closed: chain.closed });
	}

	const bands: CoastGeometry["bands"] = [];
	for (const band of COAST_BANDS) {
		for (const smooth of smoothChains) {
			const polygon = buildCoastBandPoly(smooth, band.offset, isWater, locate);
			if (polygon.length >= 6) bands.push({ polygon, color: band.color, alpha: band.alpha });
		}
	}
	return { bands, lines };
}
