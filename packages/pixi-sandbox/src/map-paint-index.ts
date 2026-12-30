import type { BurgItem, StateItem, ProvinceItem, MapData } from "./store";

function append<T>(map: Map<number, T[]>, id: number, item: T) {
	const bucket = map.get(id);
	if (bucket) bucket.push(item);
	else map.set(id, [item]);
}

// 实体编辑可更换数组，也可原地变更位置、首府或 removed；渲染器在 entity:changed 时显式失效。
function buildPaintIndex(data: MapData) {
	const burgsByCell = new Map<number, BurgItem[]>();
	const burgsById = new Map<number, BurgItem>();
	const states = new Map<number, StateItem>();
	const provinces = new Map<number, ProvinceItem>();
	const statesByCapital = new Map<number, StateItem[]>();
	const provincesByCapital = new Map<number, ProvinceItem[]>();
	for (const burg of data.burgs) {
		if (burg.removed) continue;
		append(burgsByCell, burg.cell, burg);
		burgsById.set(burg.i, burg);
	}
	for (const state of data.states) {
		if (!state.removed) states.set(state.i, state);
		if (state.capital) append(statesByCapital, state.capital, state);
	}
	for (const province of data.provinces) {
		if (!province.removed) provinces.set(province.i, province);
		if (province.burg) append(provincesByCapital, province.burg, province);
	}
	return { burgsByCell, burgsById, states, provinces, statesByCapital, provincesByCapital };
}

const indices = new WeakMap<MapData, ReturnType<typeof buildPaintIndex>>();
export function invalidatePaintIndex(data: MapData) {
	indices.delete(data);
}
export function paintIndexFor(data: MapData) {
	let index = indices.get(data);
	if (!index) {
		index = buildPaintIndex(data);
		indices.set(data, index);
	}
	return index;
}

/** 每格可能有多个城池。只更新受影响的归属、首府引用与等级，首都优先于省府。 */
export function syncBurgsForPaintedCells(
	data: MapData,
	cellIds: Iterable<number>,
	field: "state" | "province",
): boolean {
	const { burgsByCell, states, provinces, statesByCapital, provincesByCapital } = paintIndexFor(data);
	let changed = false;
	for (const cell of cellIds) {
		const burgs = burgsByCell.get(cell);
		if (!burgs) continue;
		const stateId = data.cells.state[cell];
		const cellState = states.has(stateId) ? stateId : 0;
		const provinceId = data.cells.province[cell];
		const province = provinceId > 0 ? provinces.get(provinceId) : undefined;
		for (const burg of burgs) {
			let nextState = cellState;
			let nextProv = province?.i ?? 0;
			if (field === "province") {
				if (province && states.has(province.state)) nextState = province.state;
			} else if (province?.state !== nextState) {
				nextProv = burg.province > 0 && provinces.get(burg.province)?.state === nextState ? burg.province : 0;
			}
			const moved = burg.state !== nextState;
			if (!moved && burg.province === nextProv) continue;
			burg.state = nextState;
			burg.province = nextProv;
			const national = statesByCapital.get(burg.i);
			const regional = provincesByCapital.get(burg.i);
			if (moved && national) {
				for (const state of national) if (state.i !== nextState) state.capital = 0;
			}
			if ((moved || field === "province") && regional) {
				for (const prov of regional) if (prov.i !== nextProv) prov.burg = 0;
			}
			burg.capital = national?.some((s) => s.i > 0 && !s.removed && s.capital === burg.i) ? 1 : 0;
			burg.tier = burg.capital
				? "capital"
				: regional?.some((p) => p.i > 0 && !p.removed && p.burg === burg.i)
					? "provincial"
					: "city";
			changed = true;
		}
	}
	return changed;
}
