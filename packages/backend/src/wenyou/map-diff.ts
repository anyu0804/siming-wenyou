import type { MapSnapshotDiffResult, MapStateDeltaItem, MapTransferredBurg } from "@percho/shared";
import {
	buildStateNameMap,
	computeCardinalSector,
	findInclusiveParentUnitIds,
	resolveUnitStateId,
	selectTheater,
} from "./map-theater";
import type { NormalizedMapSnapshot, NormalizedTheater } from "./map-types";

function selectTheaterPair(
	fromSnapshot: NormalizedMapSnapshot,
	toSnapshot: NormalizedMapSnapshot,
	theaterId?: string,
): { fromTheater: NormalizedTheater; toTheater: NormalizedTheater } {
	if (theaterId && theaterId.trim().length > 0) {
		return {
			fromTheater: selectTheater(fromSnapshot, theaterId),
			toTheater: selectTheater(toSnapshot, theaterId),
		};
	}
	if (toSnapshot.activeMapId) {
		const fromMatch = fromSnapshot.theaters.find((t) => t.mapId === toSnapshot.activeMapId);
		const toMatch = toSnapshot.theaters.find((t) => t.mapId === toSnapshot.activeMapId);
		if (fromMatch && toMatch) return { fromTheater: fromMatch, toTheater: toMatch };
	}
	for (const toT of toSnapshot.theaters) {
		const fromT = fromSnapshot.theaters.find((t) => t.mapId === toT.mapId);
		if (fromT) return { fromTheater: fromT, toTheater: toT };
	}
	if (fromSnapshot.theaters.length === 1 && toSnapshot.theaters.length === 1) {
		return { fromTheater: selectTheater(fromSnapshot), toTheater: selectTheater(toSnapshot) };
	}
	throw new Error("两份快照之间未找到同 ID 战区，请通过 theaterId 显式指定");
}

function formatSigned(n: number): string {
	return n > 0 ? `+${n}` : String(n);
}

interface DiffSnapshot {
	normalized: string;
	snapshot: NormalizedMapSnapshot;
}

export function compareMapSnapshots(
	fromLoaded: DiffSnapshot,
	toLoaded: DiffSnapshot,
	theaterId?: string,
): MapSnapshotDiffResult {
	const { fromTheater, toTheater } = selectTheaterPair(fromLoaded.snapshot, toLoaded.snapshot, theaterId);

	const prevNames = buildStateNameMap(fromTheater);
	const nextNames = buildStateNameMap(toTheater);
	const resolveStateName = (sid: number) =>
		nextNames.get(sid) ?? prevNames.get(sid) ?? (sid === 0 ? "无主/荒地" : `政权#${sid}`);

	// 1. 地块归属差分（仅在两期网格长度一致时按格比对 changedCellCount）
	const prevCells = fromTheater.statesByCell;
	const nextCells = toTheater.statesByCell;
	let changedCellCount = 0;
	const beforeCellsByState = new Map<number, number>();
	const afterCellsByState = new Map<number, number>();
	const gainedByState = new Map<number, number>();
	const lostByState = new Map<number, number>();

	if (prevCells.length === nextCells.length) {
		for (let i = 0; i < prevCells.length; i += 1) {
			const p = prevCells[i] ?? 0;
			const n = nextCells[i] ?? 0;
			if (p > 0) beforeCellsByState.set(p, (beforeCellsByState.get(p) ?? 0) + 1);
			if (n > 0) afterCellsByState.set(n, (afterCellsByState.get(n) ?? 0) + 1);
			if (p !== n) {
				changedCellCount += 1;
				if (p > 0) lostByState.set(p, (lostByState.get(p) ?? 0) + 1);
				if (n > 0) gainedByState.set(n, (gainedByState.get(n) ?? 0) + 1);
			}
		}
	} else {
		for (const p of prevCells) {
			if (p > 0) beforeCellsByState.set(p, (beforeCellsByState.get(p) ?? 0) + 1);
		}
		for (const n of nextCells) {
			if (n > 0) afterCellsByState.set(n, (afterCellsByState.get(n) ?? 0) + 1);
		}
	}

	// 2. 兵力差分（跳过 scope="inclusive" 且已被子单位拆分承载的父编制，避免双倍计数）
	const prevProvMap = new Map(fromTheater.provinces.map((p) => [p.id, p.stateId]));
	const nextProvMap = new Map(toTheater.provinces.map((p) => [p.id, p.stateId]));
	const beforeInclusiveParents = findInclusiveParentUnitIds(fromTheater.units);
	const afterInclusiveParents = findInclusiveParentUnitIds(toTheater.units);
	const beforePersonnelByState = new Map<number, number>();
	const afterPersonnelByState = new Map<number, number>();
	let beforeTotalPersonnel = 0;
	let afterTotalPersonnel = 0;

	for (const u of fromTheater.units) {
		if (beforeInclusiveParents.has(u.id)) continue;
		beforeTotalPersonnel += u.personnel;
		const sid = resolveUnitStateId(u, fromTheater, prevProvMap);
		if (sid !== undefined) {
			beforePersonnelByState.set(sid, (beforePersonnelByState.get(sid) ?? 0) + u.personnel);
		}
	}
	for (const u of toTheater.units) {
		if (afterInclusiveParents.has(u.id)) continue;
		afterTotalPersonnel += u.personnel;
		const sid = resolveUnitStateId(u, toTheater, nextProvMap);
		if (sid !== undefined) {
			afterPersonnelByState.set(sid, (afterPersonnelByState.get(sid) ?? 0) + u.personnel);
		}
	}

	const allStateIds = new Set<number>([
		...fromTheater.states.map((s) => s.id),
		...toTheater.states.map((s) => s.id),
		...beforeCellsByState.keys(),
		...afterCellsByState.keys(),
		...beforePersonnelByState.keys(),
		...afterPersonnelByState.keys(),
	]);
	allStateIds.delete(0);

	const stateDeltas: MapStateDeltaItem[] = [...allStateIds]
		.map((stateId) => {
			const beforeCells = beforeCellsByState.get(stateId) ?? 0;
			const afterCells = afterCellsByState.get(stateId) ?? 0;
			const gainedCells = gainedByState.get(stateId) ?? 0;
			const lostCells = lostByState.get(stateId) ?? 0;
			const beforePersonnel = beforePersonnelByState.get(stateId) ?? 0;
			const afterPersonnel = afterPersonnelByState.get(stateId) ?? 0;
			return {
				stateId,
				stateName: resolveStateName(stateId),
				beforeCells,
				afterCells,
				netCells: afterCells - beforeCells,
				gainedCells,
				lostCells,
				beforePersonnel,
				afterPersonnel,
				netPersonnel: afterPersonnel - beforePersonnel,
			};
		})
		.filter((d) => d.beforeCells > 0 || d.afterCells > 0 || d.beforePersonnel > 0 || d.afterPersonnel > 0)
		.sort(
			(a, b) =>
				Math.abs(b.netCells) - Math.abs(a.netCells) ||
				Math.abs(b.netPersonnel) - Math.abs(a.netPersonnel) ||
				a.stateId - b.stateId,
		);

	// 3. 城邦易手与增减
	const prevBurgs = new Map(fromTheater.burgs.filter((b) => !b.removed).map((b) => [b.id, b]));
	const nextBurgs = new Map(toTheater.burgs.filter((b) => !b.removed).map((b) => [b.id, b]));
	const transferredBurgs: MapTransferredBurg[] = [];
	const addedBurgs: string[] = [];
	const removedBurgs: string[] = [];

	for (const [burgId, nextB] of nextBurgs.entries()) {
		const prevB = prevBurgs.get(burgId);
		if (!prevB) {
			addedBurgs.push(nextB.name);
			continue;
		}
		if (prevB.stateId !== nextB.stateId) {
			transferredBurgs.push({
				burgId,
				burgName: nextB.name,
				isCapital: nextB.isCapital || prevB.isCapital,
				isPort: nextB.isPort,
				fromStateId: prevB.stateId,
				fromStateName: prevNames.get(prevB.stateId) ?? resolveStateName(prevB.stateId),
				toStateId: nextB.stateId,
				toStateName: nextNames.get(nextB.stateId) ?? resolveStateName(nextB.stateId),
				sector: computeCardinalSector(nextB.x, nextB.y, toTheater.width, toTheater.height),
			});
		}
	}
	for (const [burgId, prevB] of prevBurgs.entries()) {
		if (!nextBurgs.has(burgId)) {
			removedBurgs.push(prevB.name);
		}
	}
	transferredBurgs.sort((a, b) => Number(b.isCapital) - Number(a.isCapital) || a.burgId - b.burgId);

	const netTotalPersonnel = afterTotalPersonnel - beforeTotalPersonnel;
	const frontlineDelta = toTheater.frontlineCount - fromTheater.frontlineCount;

	// 4. 拼装精炼中文摘要
	const parts: string[] = [];
	if (changedCellCount > 0) {
		const topMovers = stateDeltas
			.filter((d) => d.netCells !== 0)
			.slice(0, 4)
			.map((d) => `${d.stateName}${formatSigned(d.netCells)}`);
		parts.push(`领土变动 ${changedCellCount} 格${topMovers.length ? `（${topMovers.join("、")}）` : ""}`);
	}
	if (transferredBurgs.length > 0) {
		const preview = transferredBurgs
			.slice(0, 3)
			.map((b) => `${b.burgName}：${b.fromStateName}→${b.toStateName}`)
			.join("；");
		parts.push(
			`易手城池 ${transferredBurgs.length} 座（${preview}${transferredBurgs.length > 3 ? "等" : ""}）`,
		);
	}
	if (addedBurgs.length > 0 || removedBurgs.length > 0) {
		parts.push(`城池新建 ${addedBurgs.length} / 毁弃 ${removedBurgs.length}`);
	}
	if (netTotalPersonnel !== 0 || beforeTotalPersonnel > 0 || afterTotalPersonnel > 0) {
		parts.push(`总兵力 ${beforeTotalPersonnel}→${afterTotalPersonnel}（${formatSigned(netTotalPersonnel)}）`);
	}
	if (frontlineDelta !== 0) {
		parts.push(`战线 ${formatSigned(frontlineDelta)}`);
	}
	const summaryText =
		parts.length > 0
			? `战区「${toTheater.name}」：${parts.join("；")}。`
			: `战区「${toTheater.name}」：领土、城池与兵力均无变化。`;

	return {
		fromRelPath: fromLoaded.normalized,
		toRelPath: toLoaded.normalized,
		theaterId: toTheater.mapId,
		theaterName: toTheater.name,
		changedCellCount,
		stateDeltas,
		transferredBurgs,
		addedBurgs,
		removedBurgs,
		beforeTotalPersonnel,
		afterTotalPersonnel,
		netTotalPersonnel,
		frontlineDelta,
		summaryText,
	};
}
