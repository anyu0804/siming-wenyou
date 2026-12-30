interface Point {
	x: number;
	y: number;
	name: string;
}

interface Band<T> {
	min: number;
	max: number;
	items: T[];
}

// Partition each axis into equal-width bands. Store only occupied bands and
// their actual extrema, so pruning is exact even at floating-point boundaries.
function partition<T>(points: T[], coordinate: (point: T) => number, count: number) {
	let min = Infinity;
	let max = -Infinity;
	for (const point of points) {
		const v = coordinate(point);
		min = Math.min(min, v);
		max = Math.max(max, v);
	}
	const width = (max - min) / count || 1;
	const bands = new Map<number, Band<T>>();
	for (const point of points) {
		const v = coordinate(point);
		const index = Math.floor((v - min) / width);
		let band = bands.get(index);
		if (!band) {
			band = { min: v, max: v, items: [] };
			bands.set(index, band);
		}
		band.min = Math.min(band.min, v);
		band.max = Math.max(band.max, v);
		band.items.push(point);
	}
	return [...bands.values()].sort((a, b) => a.min - b.min);
}

// Walk outwards from the query, nearest lower bound first. The caller can
// stop as soon as this bound exceeds the best squared distance so far.
function* nearby<T>(bands: Band<T>[], v: number) {
	let lo = 0;
	let hi = bands.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (bands[mid]!.max < v) lo = mid + 1;
		else hi = mid;
	}
	let left = lo - 1;
	let right = lo;
	while (left >= 0 || right < bands.length) {
		const a = left >= 0 ? v - bands[left]!.max : Infinity;
		const b = right < bands.length ? Math.max(0, bands[right]!.min - v) : Infinity;
		const band = left >= 0 && (right === bands.length || a < b) ? bands[left--]! : bands[right++]!;
		const distance = Math.min(a, b);
		yield { items: band.items, squared: distance * distance };
	}
}

export function buildBurgGrid(burgs: readonly Point[]) {
	const side = Math.max(1, Math.ceil(Math.sqrt(burgs.length / 8)));
	const points = burgs.map((burg, order) => ({ burg, order }));
	const columns = partition(points, (point) => point.burg.x, side).map(({ min, max, items }) => ({
		min,
		max,
		items: partition(items, (point) => point.burg.y, side),
	}));
	return (x: number, y: number) => {
		let bestDistSq = Infinity;
		let bestOrder = Infinity;
		let name: string | undefined;
		for (const column of nearby(columns, x)) {
			if (column.squared > bestDistSq) break;
			for (const cell of nearby(column.items, y)) {
				if (column.squared + cell.squared > bestDistSq) break;
				for (const { burg, order } of cell.items) {
					const dx = burg.x - x;
					const dy = burg.y - y;
					const distSq = dx * dx + dy * dy;
					if (distSq < bestDistSq || (distSq === bestDistSq && order < bestOrder)) {
						bestDistSq = distSq;
						bestOrder = order;
						name = burg.name;
					}
				}
			}
		}
		return name && Number.isFinite(bestDistSq) ? { name, distancePx: Math.sqrt(bestDistSq) } : undefined;
	};
}
