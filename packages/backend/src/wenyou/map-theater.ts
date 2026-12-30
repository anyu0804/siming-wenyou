import type { CardinalSector, MapDistancePairKm } from "@percho/shared";
import type { NormalizedBurg, NormalizedMapSnapshot, NormalizedTheater, NormalizedUnit } from "./map-types";

export function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

export function round4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

export function round6(n: number): number {
	return Math.round(n * 1000000) / 1000000;
}

export function clamp01(n: number): number {
	if (!Number.isFinite(n)) return 0.5;
	if (n < 0) return 0;
	if (n > 1) return 1;
	return n;
}

/**
 * 将画布坐标 (x, y) 换算为九宫格方位（Y 轴向下：上北下南、左西右东）。
 */
export function computeCardinalSector(x: number, y: number, width: number, height: number): CardinalSector {
	const normX = width > 0 ? clamp01(x / width) : 0.5;
	const normY = height > 0 ? clamp01(y / height) : 0.5;
	const col = normX < 1 / 3 ? 0 : normX > 2 / 3 ? 2 : 1;
	const row = normY < 1 / 3 ? 0 : normY > 2 / 3 ? 2 : 1;
	const table = [
		["西北", "正北", "东北"],
		["正西", "中枢", "正东"],
		["西南", "正南", "东南"],
	] as const;
	return table[row][col];
}

/** 识别 scope === "inclusive" 且存在活跃子单位的父编制，避免在政权/全图统计中重复叠加兵力 */
export function findInclusiveParentUnitIds(units: readonly NormalizedUnit[]): Set<string> {
	const parentsWithChildren = new Set<string>();
	for (const u of units) {
		if (u.parentUnitId) {
			parentsWithChildren.add(u.parentUnitId);
		}
	}
	const skip = new Set<string>();
	for (const u of units) {
		if (u.personnelScope === "inclusive" && parentsWithChildren.has(u.id)) {
			skip.add(u.id);
		}
	}
	return skip;
}

export function selectTheater(snapshot: NormalizedMapSnapshot, theaterId?: string): NormalizedTheater {
	if (theaterId && theaterId.trim().length > 0) {
		const q = theaterId.trim().toLowerCase();
		const exact = snapshot.theaters.find((t) => t.mapId.toLowerCase() === q || t.name.toLowerCase() === q);
		if (exact) return exact;
		const partial = snapshot.theaters.find(
			(t) => t.mapId.toLowerCase().includes(q) || t.name.toLowerCase().includes(q),
		);
		if (partial) return partial;
		throw new Error(`未在快照中找到战区「${theaterId}」`);
	}
	if (snapshot.activeMapId) {
		const active = snapshot.theaters.find((t) => t.mapId === snapshot.activeMapId);
		if (active) return active;
	}
	const first = snapshot.theaters[0];
	if (!first) throw new Error("快照中没有可用战区");
	return first;
}

export function buildStateNameMap(theater: NormalizedTheater): Map<number, string> {
	const map = new Map<number, string>();
	map.set(0, "无主/荒地");
	for (const st of theater.states) {
		map.set(st.id, st.name);
	}
	return map;
}

export function resolveUnitStateId(
	unit: NormalizedUnit,
	theater: NormalizedTheater,
	provinceToState: ReadonlyMap<number, number>,
): number | undefined {
	if (unit.stateId !== undefined && unit.stateId > 0) return unit.stateId;
	if (unit.provinceId !== undefined) {
		const fromProv = provinceToState.get(unit.provinceId);
		if (fromProv && fromProv > 0) return fromProv;
	}
	if (unit.side) {
		const q = unit.side.trim().toLowerCase();
		const exact = theater.states.find((s) => s.name.trim().toLowerCase() === q);
		if (exact) return exact.id;
		const partial = theater.states.find(
			(s) => s.name.toLowerCase().includes(q) || q.includes(s.name.toLowerCase()),
		);
		if (partial) return partial.id;
	}
	return undefined;
}

export function computeNeighborStateIds(theater: NormalizedTheater): Map<number, Set<number>> {
	const adj = new Map<number, Set<number>>();
	const addEdge = (a: number, b: number) => {
		if (a <= 0 || b <= 0 || a === b) return;
		let setA = adj.get(a);
		if (!setA) {
			setA = new Set<number>();
			adj.set(a, setA);
		}
		setA.add(b);
	};

	// 1. 优先使用显式地块邻接拓扑（最精确，反映最新涂色边界；存在 cellNeighbors 时即使真实接壤为空也不回退陈旧 st.neighbors）
	if (theater.cellNeighbors && theater.cellNeighbors.length > 0 && theater.statesByCell.length > 0) {
		const len = Math.min(theater.cellNeighbors.length, theater.statesByCell.length);
		for (let i = 0; i < len; i += 1) {
			const sid = theater.statesByCell[i] ?? 0;
			if (sid <= 0) continue;
			const neighbors = theater.cellNeighbors[i] ?? [];
			for (const nbCell of neighbors) {
				if (nbCell >= 0 && nbCell < theater.statesByCell.length) {
					const nbState = theater.statesByCell[nbCell] ?? 0;
					if (nbState > 0 && nbState !== sid) {
						addEdge(sid, nbState);
						addEdge(nbState, sid);
					}
				}
			}
		}
		return adj;
	}

	// 2. 次优使用 FMG states 自带的 Voronoi 邻国表（neighbors: number[]）
	for (const st of theater.states) {
		if (!st.neighbors || st.neighbors.length === 0) continue;
		for (const nbId of st.neighbors) {
			addEdge(st.id, nbId);
		}
	}
	return adj;
}

export function buildKeyDistancesKm(
	burgs: readonly NormalizedBurg[],
	kmPerPixel: number,
): MapDistancePairKm[] {
	if (!(kmPerPixel > 0) || burgs.length < 2) return [];
	const topBurgs = [...burgs]
		.sort((a, b) => Number(b.isCapital) - Number(a.isCapital) || b.population - a.population || a.id - b.id)
		.slice(0, 8);
	const pairs: Array<MapDistancePairKm & { bothCapital: boolean }> = [];
	for (const [i, a] of topBurgs.entries()) {
		for (const b of topBurgs.slice(i + 1)) {
			const distKm = round1(Math.hypot(a.x - b.x, a.y - b.y) * kmPerPixel);
			pairs.push({
				from: a.name,
				to: b.name,
				distanceKm: distKm,
				bothCapital: a.isCapital && b.isCapital,
			});
		}
	}
	pairs.sort((a, b) => Number(b.bothCapital) - Number(a.bothCapital) || a.distanceKm - b.distanceKm);
	return pairs.slice(0, 12).map(({ from, to, distanceKm }) => ({ from, to, distanceKm }));
}
