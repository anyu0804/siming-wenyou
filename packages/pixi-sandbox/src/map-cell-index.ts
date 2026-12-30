import type { MapData } from "./store";
export const BUCKET_SIZE = 32;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

// --- 中心点索引（交互命中与海岸晕染共用同一套分桶规则） -----------------------
interface CenterIndex {
	centers: Float32Array;
	cols: number;
	rows: number;
	width: number;
	height: number;
	buckets: number[][];
	searchRadius: number;
}

/** 根据地图类型与网格密度动态计算最近格命中搜索半径，避免高分/粗网格图片战区出现死区。 */
export function computeCellSearchRadius(data: MapData | null): number {
	if (!data) return 48;
	if (data.source.baseKind === "image") {
		return Math.max(48, Math.ceil((data.source.hexRadius ?? 24) * 2.2));
	}
	const areaPerCell = (data.width * data.height) / Math.max(1, data.cells.count);
	return Math.max(48, Math.ceil(Math.sqrt(areaPerCell) * 1.6));
}

const indices = new WeakMap<MapData, CenterIndex>();
export function centerIndexFor(data: MapData): CenterIndex {
	const cached = indices.get(data);
	if (cached) return cached;
	const count = data.cells.count;
	const centers = new Float32Array(count * 2);
	const cols = Math.max(1, Math.ceil(data.width / BUCKET_SIZE));
	const rows = Math.max(1, Math.ceil(data.height / BUCKET_SIZE));
	const buckets = Array.from({ length: cols * rows }, () => [] as number[]);

	for (let cellId = 0; cellId < count; cellId++) {
		const [x, y] = data.cells.p[cellId];
		centers[cellId * 2] = x;
		centers[cellId * 2 + 1] = y;
		const bx = clamp(Math.floor(x / BUCKET_SIZE), 0, cols - 1);
		const by = clamp(Math.floor(y / BUCKET_SIZE), 0, rows - 1);
		buckets[by * cols + bx].push(cellId);
	}
	const index = {
		centers,
		cols,
		rows,
		width: data.width,
		height: data.height,
		buckets,
		searchRadius: computeCellSearchRadius(data),
	};
	indices.set(data, index);
	return index;
}

export function lookupNearestCell(x: number, y: number, index: CenterIndex): number {
	if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > index.width || y < 0 || y > index.height) {
		return -1;
	}
	const radius = Math.max(48, index.searchRadius);
	const cellSpan = Math.max(1, Math.ceil(radius / BUCKET_SIZE));
	const centerBx = clamp(Math.floor(x / BUCKET_SIZE), 0, index.cols - 1);
	const centerBy = clamp(Math.floor(y / BUCKET_SIZE), 0, index.rows - 1);
	const minBx = clamp(centerBx - cellSpan, 0, index.cols - 1);
	const maxBx = clamp(centerBx + cellSpan, 0, index.cols - 1);
	const minBy = clamp(centerBy - cellSpan, 0, index.rows - 1);
	const maxBy = clamp(centerBy + cellSpan, 0, index.rows - 1);

	let best = -1;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (let by = minBy; by <= maxBy; by++) {
		for (let bx = minBx; bx <= maxBx; bx++) {
			for (const cellId of index.buckets[by * index.cols + bx]) {
				const dx = index.centers[cellId * 2] - x;
				const dy = index.centers[cellId * 2 + 1] - y;
				const distance = dx * dx + dy * dy;
				if (distance < bestDistance) {
					bestDistance = distance;
					best = cellId;
				}
			}
		}
	}
	return bestDistance <= radius * radius ? best : -1;
}

/** 只依赖 MapData 的最近格查询；与交互用 `cellAt` 同一分桶与浮点精度。 */
export function cellLocatorFor(data: MapData): (x: number, y: number) => number {
	const index = centerIndexFor(data);
	return (x, y) => lookupNearestCell(x, y, index);
}
