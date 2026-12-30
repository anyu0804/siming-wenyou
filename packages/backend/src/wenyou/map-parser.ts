import {
	extractSourceStateNeighbors,
	inferDimensions,
	parseBurgsArray,
	parseFmgMapText,
	parseProvincesArray,
	parseStatesArray,
} from "./fmg-parser";
import {
	isRecord,
	MAX_SAFE_CELL_COUNT,
	toFiniteNumber,
	toNonEmptyString,
	unpackCellLayer,
} from "./map-codec";
import type { NormalizedMapSnapshot, NormalizedTheater, NormalizedUnit } from "./map-types";

/**
 * 兼容 wenyou-pixi-app v0.9.1 的 BattleField<T>（{ state: "known", value: T } | { state: "unknown" }）、
 * 仅含 { value: T } 的旧结构以及直出原始值。
 */
function unwrapBattleField(raw: unknown): unknown {
	if (isRecord(raw) && "state" in raw) {
		return raw.state === "known" ? raw.value : undefined;
	}
	if (isRecord(raw) && "value" in raw) return raw.value;
	return raw;
}

function parseDeploymentAnchors(battle: unknown): Map<string, { x: number; y: number }> {
	const anchors = new Map<string, { x: number; y: number }>();
	if (!isRecord(battle) || !Array.isArray(battle.deployments)) return anchors;
	for (const dep of battle.deployments) {
		if (!isRecord(dep)) continue;
		const unitId = toNonEmptyString(unwrapBattleField(dep.unitId));
		if (!unitId) continue;
		const unwrapped = unwrapBattleField(dep.placement);
		const placement = isRecord(unwrapped) ? unwrapped : undefined;
		const anchor = placement && Array.isArray(placement.anchor) ? placement.anchor : undefined;
		if (anchor && anchor.length >= 2) {
			const x = toFiniteNumber(anchor[0]);
			const y = toFiniteNumber(anchor[1]);
			if (x !== undefined && y !== undefined) {
				anchors.set(unitId, { x, y });
			}
		}
	}
	return anchors;
}

function parseUnits(rawGarrisons: unknown, battle: unknown): NormalizedUnit[] {
	if (!Array.isArray(rawGarrisons)) return [];
	const anchors = parseDeploymentAnchors(battle);
	const units: NormalizedUnit[] = [];
	for (let idx = 0; idx < rawGarrisons.length; idx += 1) {
		const entry = rawGarrisons[idx];
		if (!isRecord(entry)) continue;
		if (entry.removed === true) continue;
		const id = toNonEmptyString(entry.id) ?? `unit-${idx + 1}`;
		const name =
			toNonEmptyString(unwrapBattleField(entry.unitName)) ??
			toNonEmptyString(unwrapBattleField(entry.name)) ??
			id;
		const unwrappedPersonnel = unwrapBattleField(entry.personnel);
		const rawPersonnelCount =
			isRecord(unwrappedPersonnel) && "count" in unwrappedPersonnel
				? unwrapBattleField(unwrappedPersonnel.count)
				: unwrappedPersonnel;
		const rawScope = isRecord(unwrappedPersonnel)
			? unwrapBattleField(unwrappedPersonnel.scope)
			: unwrapBattleField(entry.personnelScope);
		const personnelScope: "exclusive" | "inclusive" | undefined =
			rawScope === "inclusive" || rawScope === "exclusive" ? rawScope : undefined;
		const parentUnitId = toNonEmptyString(unwrapBattleField(entry.parentUnitId ?? entry.parentId));
		const personnel =
			toFiniteNumber(rawPersonnelCount) ?? toFiniteNumber(unwrapBattleField(entry.troops)) ?? 0;
		const side = toNonEmptyString(unwrapBattleField(entry.side));
		const branch = toNonEmptyString(unwrapBattleField(entry.branch));
		const echelon = toNonEmptyString(unwrapBattleField(entry.echelon));
		const status = toNonEmptyString(unwrapBattleField(entry.status));
		const stateId = toFiniteNumber(unwrapBattleField(entry.stateId ?? entry.state));
		const provinceId = toFiniteNumber(unwrapBattleField(entry.provinceId));
		const depAnchor = anchors.get(id);
		const x = depAnchor?.x ?? toFiniteNumber(entry.x);
		const y = depAnchor?.y ?? toFiniteNumber(entry.y);
		units.push({
			id,
			name,
			...(stateId !== undefined && stateId > 0 ? { stateId: Math.trunc(stateId) } : {}),
			...(provinceId !== undefined && provinceId > 0 ? { provinceId: Math.trunc(provinceId) } : {}),
			...(side ? { side } : {}),
			...(branch ? { branch } : {}),
			...(echelon ? { echelon } : {}),
			personnel: Math.max(0, Math.round(personnel)),
			...(personnelScope ? { personnelScope } : {}),
			...(parentUnitId ? { parentUnitId } : {}),
			...(status ? { status } : {}),
			...(x !== undefined && y !== undefined ? { x, y } : {}),
		});
	}
	return units;
}

function countTacticalItems(raw: unknown): { frontlineCount: number; arrowCount: number } {
	if (!Array.isArray(raw)) return { frontlineCount: 0, arrowCount: 0 };
	let frontlineCount = 0;
	let arrowCount = 0;
	for (const item of raw) {
		if (!isRecord(item)) continue;
		if (item.type === "frontline") frontlineCount += 1;
		else if (item.type === "arrow") arrowCount += 1;
	}
	return { frontlineCount, arrowCount };
}

function parseCellNeighbors(raw: unknown): number[][] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: number[][] = [];
	for (const row of raw) {
		if (!Array.isArray(row)) return undefined;
		const ints: number[] = [];
		for (const v of row) {
			const n = toFiniteNumber(v);
			if (n !== undefined && Number.isInteger(n) && n >= 0) ints.push(n);
		}
		out.push(ints);
	}
	return out;
}

interface ParsedImageBaseSource {
	width?: number;
	height?: number;
	hexRadius?: number;
	imageRelPath?: string;
	kmPerPixel?: number;
	mapWidthKm?: number;
}

function parseImageBaseSource(source: string | undefined): ParsedImageBaseSource | null {
	if (!source) return null;
	const trimmed = source.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const obj = JSON.parse(trimmed) as unknown;
		if (!isRecord(obj) || obj.wenyouImageBase !== 1) return null;
		const width = toFiniteNumber(obj.width);
		const height = toFiniteNumber(obj.height);
		const hexRadius = toFiniteNumber(obj.hexRadius);
		const imageRelPath = toNonEmptyString(obj.imageRelPath);
		const kmPerPixelRaw = toFiniteNumber(obj.kmPerPixel);
		const mapWidthKmRaw = toFiniteNumber(obj.mapWidthKm);
		const validWidth = width !== undefined && width > 0 ? width : undefined;
		const validHeight = height !== undefined && height > 0 ? height : undefined;
		const validHexRadius = hexRadius !== undefined && hexRadius > 0 ? hexRadius : undefined;
		const validKmPerPixel =
			kmPerPixelRaw !== undefined && kmPerPixelRaw > 0
				? kmPerPixelRaw
				: mapWidthKmRaw !== undefined && mapWidthKmRaw > 0 && validWidth
					? mapWidthKmRaw / validWidth
					: undefined;
		const validMapWidthKm =
			mapWidthKmRaw !== undefined && mapWidthKmRaw > 0
				? mapWidthKmRaw
				: validKmPerPixel !== undefined && validWidth
					? validKmPerPixel * validWidth
					: undefined;
		return {
			...(validWidth !== undefined ? { width: validWidth } : {}),
			...(validHeight !== undefined ? { height: validHeight } : {}),
			...(validHexRadius !== undefined ? { hexRadius: validHexRadius } : {}),
			...(imageRelPath ? { imageRelPath } : {}),
			...(validKmPerPixel !== undefined ? { kmPerPixel: validKmPerPixel } : {}),
			...(validMapWidthKm !== undefined ? { mapWidthKm: validMapWidthKm } : {}),
		};
	} catch {
		return null;
	}
}

/**
 * 与 pixi-sandbox image-map-builder 完全一致的 Pointy-top Odd-R 六角网格邻接推导：
 * dx = Math.sqrt(3) * hexRadius, dy = 1.5 * hexRadius,
 * cols = Math.max(2, Math.ceil(width / dx)), rows = Math.max(2, Math.ceil(height / dy))。
 */
export function buildOddRHexNeighbors(width: number, height: number, hexRadius: number): number[][] {
	if (!(width > 0) || !(height > 0) || !(hexRadius > 0)) return [];
	const effectiveRadius = Math.max(4, Math.round(hexRadius));
	const dx = Math.sqrt(3) * effectiveRadius;
	const dy = 1.5 * effectiveRadius;
	const cols = Math.max(2, Math.ceil(width / dx));
	const rows = Math.max(2, Math.ceil(height / dy));
	const count = rows * cols;
	if (count > MAX_SAFE_CELL_COUNT) {
		throw new Error(`六角网格总数（${count}）超出安全上限（${MAX_SAFE_CELL_COUNT}）`);
	}
	const neighbors: number[][] = new Array(count);
	const evenOffsets: readonly (readonly [number, number])[] = [
		[-1, 0],
		[1, 0],
		[-1, -1],
		[0, -1],
		[-1, 1],
		[0, 1],
	];
	const oddOffsets: readonly (readonly [number, number])[] = [
		[-1, 0],
		[1, 0],
		[0, -1],
		[1, -1],
		[0, 1],
		[1, 1],
	];
	for (let row = 0; row < rows; row += 1) {
		const offsets = row % 2 === 1 ? oddOffsets : evenOffsets;
		for (let col = 0; col < cols; col += 1) {
			const idx = row * cols + col;
			const list: number[] = [];
			for (const [dc, dr] of offsets) {
				const nc = col + dc;
				const nr = row + dr;
				if (nc >= 0 && nc < cols && nr >= 0 && nr < rows) {
					list.push(nr * cols + nc);
				}
			}
			neighbors[idx] = list;
		}
	}
	return neighbors;
}

function parseProjectTheater(raw: unknown, idx: number, fallbackName: string): NormalizedTheater | null {
	if (!isRecord(raw) || !isRecord(raw.map)) return null;
	const mapObj = raw.map;
	const source = typeof mapObj.source === "string" ? mapObj.source : undefined;
	const imageBase = parseImageBaseSource(source);
	const baseKind: "fmg" | "image" = imageBase ? "image" : "fmg";
	const mapId = toNonEmptyString(mapObj.mapId) ?? `theater-${idx + 1}`;
	const name = toNonEmptyString(mapObj.name) ?? fallbackName;
	const heights = unpackCellLayer(mapObj.heights, 100);
	const statesByCell = unpackCellLayer(mapObj.statesByCell, 65535);
	const states = parseStatesArray(mapObj.states);
	const sourceNeighbors = imageBase ? new Map<number, number[]>() : extractSourceStateNeighbors(source);
	for (const st of states) {
		if ((!st.neighbors || st.neighbors.length === 0) && sourceNeighbors.has(st.id)) {
			st.neighbors = sourceNeighbors.get(st.id);
		}
	}
	const provinces = parseProvincesArray(mapObj.provinces);
	const burgs = parseBurgsArray(mapObj.burgs, statesByCell);
	const units = parseUnits(raw.garrisons, raw.battle);
	const { frontlineCount, arrowCount } = countTacticalItems(raw.tacticalItems);
	const fieldBattleCount = Array.isArray(raw.fieldBattles) ? raw.fieldBattles.length : 0;
	const { width, height } = inferDimensions(
		toFiniteNumber(mapObj.width) ?? imageBase?.width,
		toFiniteNumber(mapObj.height) ?? imageBase?.height,
		imageBase ? undefined : source,
		mapId,
		burgs,
		units,
	);
	const hexRadius = imageBase?.hexRadius ?? toFiniteNumber(mapObj.hexRadius);
	let cellNeighbors = parseCellNeighbors(mapObj.cellNeighbors ?? mapObj.neighborsByCell);
	if (!cellNeighbors && imageBase && hexRadius && hexRadius > 0) {
		cellNeighbors = buildOddRHexNeighbors(width, height, hexRadius);
	}
	const rawKmPerPixel = imageBase?.kmPerPixel ?? toFiniteNumber(mapObj.kmPerPixel);
	const rawMapWidthKm = imageBase?.mapWidthKm ?? toFiniteNumber(mapObj.mapWidthKm);
	const kmPerPixel =
		rawKmPerPixel !== undefined && rawKmPerPixel > 0
			? rawKmPerPixel
			: rawMapWidthKm !== undefined && rawMapWidthKm > 0 && width > 0
				? rawMapWidthKm / width
				: undefined;
	const mapWidthKm =
		rawMapWidthKm !== undefined && rawMapWidthKm > 0
			? rawMapWidthKm
			: kmPerPixel !== undefined && width > 0
				? kmPerPixel * width
				: undefined;
	return {
		mapId,
		name,
		baseKind,
		...(imageBase?.imageRelPath ? { imageAssetPath: imageBase.imageRelPath } : {}),
		...(hexRadius && hexRadius > 0 ? { hexRadius } : {}),
		...(kmPerPixel !== undefined ? { kmPerPixel } : {}),
		...(mapWidthKm !== undefined ? { mapWidthKm } : {}),
		width,
		height,
		heights,
		statesByCell,
		...(cellNeighbors ? { cellNeighbors } : {}),
		states,
		provinces,
		burgs,
		units,
		frontlineCount,
		arrowCount,
		fieldBattleCount,
	};
}

/**
 * 解析地图快照原文（自动识别 wenyou-project v1-v4 / FMG .map）。
 * 非地图文件返回 null。
 */
export function parseMapSnapshotContent(
	content: string,
	ext: string,
	fallbackName: string,
): NormalizedMapSnapshot | null {
	const lowerExt = ext.toLowerCase();
	if (lowerExt === ".map") {
		return parseFmgMapText(content, fallbackName);
	}
	if (lowerExt !== ".json") return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;

	const isProjectFormat = parsed.format === "wenyou-project";
	const hasLegacySingleMap =
		!isProjectFormat &&
		isRecord(parsed.map) &&
		(Array.isArray(parsed.map.statesByCell) ||
			(isRecord(parsed.map.statesByCell) && parsed.map.statesByCell.encoding === "rle-v1")) &&
		(Array.isArray(parsed.map.states) || Array.isArray(parsed.map.burgs));

	if (isProjectFormat || hasLegacySingleMap) {
		const rawTheaters = Array.isArray(parsed.theaters)
			? parsed.theaters
			: isRecord(parsed.map)
				? [parsed]
				: [];
		if (rawTheaters.length === 0) return null;
		const theaters: NormalizedTheater[] = [];
		for (let i = 0; i < rawTheaters.length; i += 1) {
			const t = parseProjectTheater(rawTheaters[i], i, fallbackName);
			if (!t) return null;
			theaters.push(t);
		}
		const version = toFiniteNumber(parsed.version);
		return {
			format: "wenyou-project",
			...(version !== undefined ? { version: Math.trunc(version) } : {}),
			...(toNonEmptyString(parsed.activeMapId) ? { activeMapId: String(parsed.activeMapId).trim() } : {}),
			theaters,
		};
	}

	return null;
}
