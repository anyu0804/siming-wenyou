export interface AABB {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
	ownerId?: number;
	isCityMarker?: boolean;
}

export interface CandidateSlot {
	name: string;
	offsetX: number;
	offsetY: number;
	hasLeader: boolean;
}

export class SpatialGrid {
	private cellSize: number;
	private grid = new Map<string, AABB[]>();

	constructor(cellSize = 80) {
		this.cellSize = cellSize;
	}

	clear(): void {
		this.grid.clear();
	}

	insert(box: AABB): void {
		const minCx = Math.floor(box.minX / this.cellSize);
		const maxCx = Math.floor(box.maxX / this.cellSize);
		const minCy = Math.floor(box.minY / this.cellSize);
		const maxCy = Math.floor(box.maxY / this.cellSize);

		for (let cy = minCy; cy <= maxCy; cy++) {
			for (let cx = minCx; cx <= maxCx; cx++) {
				const key = `${cx},${cy}`;
				const list = this.grid.get(key);
				if (list) {
					list.push(box);
				} else {
					this.grid.set(key, [box]);
				}
			}
		}
	}

	collides(box: AABB, ignoreOwnerId?: number, ignoreCityMarkers = false): boolean {
		const minCx = Math.floor(box.minX / this.cellSize);
		const maxCx = Math.floor(box.maxX / this.cellSize);
		const minCy = Math.floor(box.minY / this.cellSize);
		const maxCy = Math.floor(box.maxY / this.cellSize);

		for (let cy = minCy; cy <= maxCy; cy++) {
			for (let cx = minCx; cx <= maxCx; cx++) {
				const list = this.grid.get(`${cx},${cy}`);
				if (!list) continue;
				for (let i = 0; i < list.length; i++) {
					const other = list[i];
					if (ignoreCityMarkers && other.isCityMarker) {
						continue;
					}
					if (ignoreOwnerId !== undefined && other.ownerId !== undefined && other.ownerId === ignoreOwnerId) {
						continue;
					}
					if (
						box.minX < other.maxX &&
						box.maxX > other.minX &&
						box.minY < other.maxY &&
						box.maxY > other.minY
					) {
						return true;
					}
				}
			}
		}
		return false;
	}
}

// 围绕圆点的 12 个候选槽位（8 个第一圈 + 4 个第二圈）
export function getCandidateSlots(width: number, height: number, markerRadius: number): CandidateSlot[] {
	const gap1 = markerRadius + 3.5;
	const gap2 = markerRadius + 11.0;
	const diag = gap1 * 0.7071;
	const hw = width * 0.5;
	const hh = height * 0.5;

	return [
		// 1. 正上 N (默认首选，无引线)
		{ name: "N", offsetX: 0, offsetY: -(gap1 + hh), hasLeader: false },
		// 2. 正下 S (无引线)
		{ name: "S", offsetX: 0, offsetY: +(gap1 + hh), hasLeader: false },
		// 3. 正右 E (无引线)
		{ name: "E", offsetX: +(gap1 + hw), offsetY: 0, hasLeader: false },
		// 4. 正左 W (无引线)
		{ name: "W", offsetX: -(gap1 + hw), offsetY: 0, hasLeader: false },
		// 5. 右上 NE (无引线)
		{ name: "NE", offsetX: +(diag + hw), offsetY: -(diag + hh), hasLeader: false },
		// 6. 左上 NW (无引线)
		{ name: "NW", offsetX: -(diag + hw), offsetY: -(diag + hh), hasLeader: false },
		// 7. 右下 SE (无引线)
		{ name: "SE", offsetX: +(diag + hw), offsetY: +(diag + hh), hasLeader: false },
		// 8. 左下 SW (无引线)
		{ name: "SW", offsetX: -(diag + hw), offsetY: +(diag + hh), hasLeader: false },
		// 9. 远上 N2 (带短引线)
		{ name: "N2", offsetX: 0, offsetY: -(gap2 + hh), hasLeader: true },
		// 10. 远下 S2 (带短引线)
		{ name: "S2", offsetX: 0, offsetY: +(gap2 + hh), hasLeader: true },
		// 11. 远右 E2 (带短引线)
		{ name: "E2", offsetX: +(gap2 + hw), offsetY: 0, hasLeader: true },
		// 12. 远左 W2 (带短引线)
		{ name: "W2", offsetX: -(gap2 + hw), offsetY: 0, hasLeader: true },
	];
}

// 国名/省名避让候选偏移（以 18px、32px 步长及多方位探测）
export const REGION_OFFSETS: [number, number][] = [
	[0, 0],
	[0, 18],
	[0, -18],
	[18, 0],
	[-18, 0],
	[0, 32],
	[0, -32],
	[32, 0],
	[-32, 0],
	[0, 48],
	[0, -48],
	[48, 0],
	[-48, 0],
	[0, 64],
	[0, -64],
	[64, 0],
	[-64, 0],
	[18, 18],
	[-18, 18],
	[18, -18],
	[-18, -18],
	[32, 32],
	[-32, 32],
	[32, -32],
	[-32, -32],
	[48, 32],
	[-48, 32],
	[48, -32],
	[-48, -32],
	[0, 80],
	[0, -80],
	[80, 0],
	[-80, 0],
];

export function estimateTextDimensions(
	text: string,
	fontSize: number,
	letterSpacing = 0,
	strokeWidth = 0,
): { width: number; height: number } {
	let width = 0;
	let count = 0;
	for (const character of text) {
		count++;
		const code = character.codePointAt(0)!;
		if (code >= 0x2e80 || (code >= 0x2000 && code <= 0x206f)) {
			width += fontSize;
		} else {
			width += fontSize * 0.58;
		}
	}
	if (count > 1) {
		width += (count - 1) * letterSpacing;
	}
	width += strokeWidth;
	const height = fontSize * 1.25 + strokeWidth;
	return { width: Math.max(width, fontSize), height };
}

/** 桶边长取保护距离。只查相邻九桶，边界仍按严格小于距离的平方判定。 */
export class CityCenterGrid {
	private readonly rows = new Map<number, Map<number, number[]>>();
	private readonly distanceSq: number;
	constructor(private readonly distance: number) {
		this.distanceSq = distance * distance;
	}

	insert(x: number, y: number) {
		const row = Math.floor(y / this.distance),
			col = Math.floor(x / this.distance);
		let buckets = this.rows.get(row);
		if (!buckets) this.rows.set(row, (buckets = new Map()));
		const centers = buckets.get(col);
		if (centers) centers.push(x, y);
		else buckets.set(col, [x, y]);
	}

	tooClose(x: number, y: number): boolean {
		const row = Math.floor(y / this.distance),
			col = Math.floor(x / this.distance);
		for (let j = -1; j <= 1; j++) {
			const buckets = this.rows.get(row + j);
			if (!buckets) continue;
			for (let i = -1; i <= 1; i++) {
				const centers = buckets.get(col + i);
				if (!centers) continue;
				for (let k = 0; k < centers.length; k += 2) {
					const dx = x - centers[k],
						dy = y - centers[k + 1];
					if (dx * dx + dy * dy < this.distanceSq) return true;
				}
			}
		}
		return false;
	}
}
