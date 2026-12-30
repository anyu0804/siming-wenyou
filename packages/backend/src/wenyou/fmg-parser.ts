import { isRecord, toFiniteNumber, toNonEmptyString } from "./map-codec";
import type {
	NormalizedBurg,
	NormalizedMapSnapshot,
	NormalizedProvince,
	NormalizedState,
	NormalizedUnit,
} from "./map-types";

function parseFmgHeaderDimensions(source: string | undefined): {
	width?: number;
	height?: number;
	seed?: string;
	mapIdToken?: string;
} {
	if (!source) return {};
	const firstNewline = source.indexOf("\n");
	const firstLine = (firstNewline === -1 ? source : source.slice(0, firstNewline)).replace(/\r$/, "");
	const parts = firstLine.split("|");
	if (parts.length < 6) return {};
	const width = toFiniteNumber(parts[4]);
	const height = toFiniteNumber(parts[5]);
	const seed = toNonEmptyString(parts[3]);
	const mapIdToken = toNonEmptyString(parts[6]);
	return {
		...(width && width > 0 ? { width } : {}),
		...(height && height > 0 ? { height } : {}),
		...(seed ? { seed } : {}),
		...(mapIdToken ? { mapIdToken } : {}),
	};
}

function parseMapIdDimensions(mapId: string): { width?: number; height?: number } {
	const match = mapId.match(/(\d+)x(\d+)$/);
	if (!match) return {};
	const w = Number(match[1]);
	const h = Number(match[2]);
	return w > 0 && h > 0 ? { width: w, height: h } : {};
}

export function parseStatesArray(raw: unknown): NormalizedState[] {
	if (!Array.isArray(raw)) return [];
	const states: NormalizedState[] = [];
	for (let idx = 0; idx < raw.length; idx += 1) {
		const entry = raw[idx];
		if (!isRecord(entry)) continue;
		const id = toFiniteNumber(entry.i ?? entry.id);
		if (id === undefined || !Number.isInteger(id) || id <= 0) continue;
		if (entry.removed === true) continue;
		const name = toNonEmptyString(entry.name) ?? toNonEmptyString(entry.fullName) ?? `政权#${id}`;
		const color = toNonEmptyString(entry.color);
		const capitalBurgId = toFiniteNumber(entry.capital);
		const rawNeighbors = Array.isArray(entry.neighbors)
			? entry.neighbors
					.map((n) => toFiniteNumber(n))
					.filter((n): n is number => n !== undefined && Number.isInteger(n) && n > 0 && n !== id)
			: undefined;
		states.push({
			id,
			name,
			...(color ? { color } : {}),
			...(rawNeighbors && rawNeighbors.length > 0 ? { neighbors: [...new Set(rawNeighbors)] } : {}),
			...(capitalBurgId !== undefined && capitalBurgId > 0
				? { capitalBurgId: Math.trunc(capitalBurgId) }
				: {}),
		});
	}
	return states;
}

export function parseProvincesArray(raw: unknown): NormalizedProvince[] {
	if (!Array.isArray(raw)) return [];
	const out: NormalizedProvince[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const id = toFiniteNumber(entry.i ?? entry.id);
		const stateId = toFiniteNumber(entry.state ?? entry.stateId);
		if (id !== undefined && id > 0 && stateId !== undefined && stateId >= 0) {
			out.push({ id: Math.trunc(id), stateId: Math.trunc(stateId) });
		}
	}
	return out;
}

export function parseBurgsArray(raw: unknown, statesByCell: readonly number[]): NormalizedBurg[] {
	if (!Array.isArray(raw)) return [];
	const burgs: NormalizedBurg[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const id = toFiniteNumber(entry.i ?? entry.id);
		const name = toNonEmptyString(entry.name);
		if (id === undefined || !Number.isInteger(id) || id <= 0 || !name) continue;
		const x = toFiniteNumber(entry.x) ?? 0;
		const y = toFiniteNumber(entry.y) ?? 0;
		const cell = toFiniteNumber(entry.cell);
		const cellInt = cell !== undefined && Number.isInteger(cell) && cell >= 0 ? cell : undefined;
		const explicitState = toFiniteNumber(entry.state ?? entry.stateId);
		const cellState =
			cellInt !== undefined && cellInt < statesByCell.length ? statesByCell[cellInt] : undefined;
		let stateId = 0;
		if (explicitState !== undefined && explicitState > 0) {
			stateId = Math.trunc(explicitState);
		} else if (cellState !== undefined && cellState > 0) {
			stateId = cellState;
		} else if (explicitState !== undefined && explicitState >= 0) {
			stateId = Math.trunc(explicitState);
		}
		const isCapital =
			entry.capital === true ||
			entry.capital === 1 ||
			entry.tier === "capital" ||
			toFiniteNumber(entry.capital) === 1;
		const portNum = toFiniteNumber(entry.port);
		const isPort = entry.port === true || (portNum !== undefined && portNum > 0);
		const population = toFiniteNumber(entry.population) ?? 0;
		burgs.push({
			id,
			name,
			stateId,
			...(cellInt !== undefined ? { cell: cellInt } : {}),
			x,
			y,
			isCapital,
			isPort,
			population,
			removed: entry.removed === true,
		});
	}
	return burgs;
}

export function inferDimensions(
	explicitWidth: number | undefined,
	explicitHeight: number | undefined,
	source: string | undefined,
	mapId: string,
	burgs: readonly NormalizedBurg[],
	units: readonly NormalizedUnit[],
): { width: number; height: number } {
	if (explicitWidth && explicitWidth > 0 && explicitHeight && explicitHeight > 0) {
		return { width: explicitWidth, height: explicitHeight };
	}
	const fromSource = parseFmgHeaderDimensions(source);
	if (fromSource.width && fromSource.height) {
		return { width: fromSource.width, height: fromSource.height };
	}
	const fromId = parseMapIdDimensions(mapId);
	if (fromId.width && fromId.height) {
		return { width: fromId.width, height: fromId.height };
	}
	let maxX = 0;
	let maxY = 0;
	for (const b of burgs) {
		if (!b.removed) {
			if (b.x > maxX) maxX = b.x;
			if (b.y > maxY) maxY = b.y;
		}
	}
	for (const u of units) {
		if (u.x !== undefined && u.x > maxX) maxX = u.x;
		if (u.y !== undefined && u.y > maxY) maxY = u.y;
	}
	if (maxX > 0 && maxY > 0) {
		return { width: Math.ceil(maxX * 1.05), height: Math.ceil(maxY * 1.05) };
	}
	return { width: 1000, height: 1000 };
}

/** 折合 FMG .map 内多行 <svg>...</svg>（含任意层级嵌套国徽 <svg> 与自闭合 <svg .../>）中的裸换行，并优先按 CRLF 拆段对齐 records[0..N] */
export function splitFmgMapLines(content: string): string[] {
	const clean = content.replace(/^\uFEFF/, "");
	const tagRe = /<\/?svg(?=\s|\/?>)(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
	let depth = 0;
	let out = "";
	let lastIdx = 0;
	for (const match of clean.matchAll(tagRe)) {
		const idx = match.index ?? 0;
		const tag = match[0];
		const chunk = clean.slice(lastIdx, idx);
		out += depth > 0 ? chunk.replace(/\r?\n+/g, " ") : chunk;
		const isClosing = tag.startsWith("</");
		const isSelfClosing = !isClosing && /\/\s*>$/.test(tag);
		out += tag.replace(/\r?\n+/g, " ");
		if (isClosing) {
			if (depth > 0) depth -= 1;
		} else if (!isSelfClosing) {
			depth += 1;
		}
		lastIdx = idx + tag.length;
	}
	const tail = clean.slice(lastIdx);
	out += depth > 0 ? tail.replace(/\r?\n+/g, " ") : tail;
	if (out.includes("\r\n")) {
		return out.split("\r\n");
	}
	return out.replace(/\r/g, "\n").split("\n");
}

export function extractSourceStateNeighbors(source: string | undefined): Map<number, number[]> {
	const map = new Map<number, number[]>();
	if (!source) return map;
	const lines = splitFmgMapLines(source);
	if (lines.length <= 14 || !lines[14]) return map;
	try {
		const states = JSON.parse(lines[14]) as unknown;
		for (const st of parseStatesArray(states)) {
			if (st.neighbors && st.neighbors.length > 0) {
				map.set(st.id, st.neighbors);
			}
		}
	} catch {
		// source header/mock without full FMG JSON payload
	}
	return map;
}

function parseCommaIntLine(line: string | undefined, maxVal: number): number[] {
	if (!line) return [];
	const trimmed = line.trim();
	if (!trimmed) return [];
	const parts = trimmed.split(",");
	const out = new Array<number>(parts.length);
	for (let i = 0; i < parts.length; i += 1) {
		const n = Number(parts[i]);
		if (!Number.isInteger(n) || n < 0 || n > maxVal) return [];
		out[i] = n;
	}
	return out;
}

const FMG_KM_PER_DISTANCE_UNIT: Readonly<Record<string, number>> = {
	km: 1,
	mi: 1.609344,
	lg: 4.828032,
	vr: 1.0668,
	nmi: 1.852,
	nlg: 5.556,
};

interface FmgSettingsMeta {
	mapName?: string;
	kmPerPixel?: number;
}

function resolveFmgKmPerPixel(scale: number | undefined, unit: string | undefined): number | undefined {
	if (scale === undefined || !Number.isFinite(scale) || scale <= 0) return undefined;
	const normalizedUnit = (unit ?? "").trim().toLowerCase() || "km";
	const kmFactor = FMG_KM_PER_DISTANCE_UNIT[normalizedUnit];
	if (kmFactor === undefined) return undefined;
	return scale * kmFactor;
}

/** 解析 FMG lines[1]（兼容 v1.152+ options.map JSON 与更早版本管道分隔选项行）提取地图名与比例尺 */
function parseFmgSettingsMeta(line1: string | undefined): FmgSettingsMeta {
	if (!line1) return {};
	const trimmed = line1.trim();
	if (!trimmed) return {};
	if (trimmed.startsWith("{")) {
		try {
			const settings = JSON.parse(trimmed) as unknown;
			if (!isRecord(settings)) return {};
			const lore = isRecord(settings.lore) ? settings.lore : undefined;
			const units = isRecord(settings.units) ? settings.units : undefined;
			const distance = units && isRecord(units.distance) ? units.distance : undefined;
			const mapName = toNonEmptyString(lore?.name);
			const kmPerPixel = resolveFmgKmPerPixel(
				toFiniteNumber(distance?.scale),
				typeof distance?.unit === "string" ? distance.unit : undefined,
			);
			return {
				...(mapName ? { mapName } : {}),
				...(kmPerPixel !== undefined ? { kmPerPixel } : {}),
			};
		} catch {
			return {};
		}
	}
	const parts = line1.split("|");
	const distanceUnit = parts[0]?.trim();
	const distanceScale = toFiniteNumber(parts[1]);
	const kmPerPixel = resolveFmgKmPerPixel(distanceScale, distanceUnit);
	const jsonIdx = parts.findIndex((part) => part.trimStart().startsWith("{"));
	const mapName = toNonEmptyString(jsonIdx >= 0 ? parts[jsonIdx + 1] : parts[20]);
	return {
		...(mapName ? { mapName } : {}),
		...(kmPerPixel !== undefined ? { kmPerPixel } : {}),
	};
}

/**
 * 计算 FMG .map 真实陆地 pack 地块数：
 * 1. 优先读取 lines[16]（pack.cells.biome，与 pack.cells.state 等长；0 恒为 Marine 水域，>0 恒为陆地）；
 * 2. 次优读取 lines[12]（pack.features JSON）汇总所有陆地/岛屿特征的 cells 数；
 * 注：lines[18] 在 FMG 规范中是 pack.cells.conf（河口汇流），不是高程，绝不可误读为高程。
 */
function parseFmgLandCellCount(lines: readonly string[], statesByCellLength: number): number | undefined {
	const biomes = parseCommaIntLine(lines[16], 255);
	if (biomes.length > 0 && (statesByCellLength === 0 || biomes.length === statesByCellLength)) {
		let land = 0;
		for (const biomeId of biomes) {
			if (biomeId > 0) land += 1;
		}
		return land;
	}
	if (lines[12]?.trim()) {
		try {
			const features = JSON.parse(lines[12]) as unknown;
			if (Array.isArray(features)) {
				let land = 0;
				let hasLandCount = false;
				for (const feature of features) {
					if (!isRecord(feature)) continue;
					if (feature.land === true || feature.type === "island") {
						const cells = toFiniteNumber(feature.cells);
						if (cells !== undefined && Number.isInteger(cells) && cells > 0) {
							land += cells;
							hasLandCount = true;
						}
					}
				}
				if (hasLandCount) return land;
			}
		} catch {
			// ignore malformed features JSON
		}
	}
	return undefined;
}

export function parseFmgMapText(content: string, fallbackName: string): NormalizedMapSnapshot | null {
	const lines = splitFmgMapLines(content);
	if (lines.length < 16) return null;
	const headerParts = (lines[0] ?? "").split("|");
	if (headerParts.length < 6 || !/^\d+\.\d+/.test(headerParts[0]?.trim() ?? "")) {
		return null;
	}
	const width = toFiniteNumber(headerParts[4]);
	const height = toFiniteNumber(headerParts[5]);
	if (!width || width <= 0 || !height || height <= 0) return null;

	let rawStates: unknown;
	let rawBurgs: unknown;
	let rawProvinces: unknown;
	try {
		rawStates = lines[14] ? JSON.parse(lines[14]) : [];
		rawBurgs = lines[15] ? JSON.parse(lines[15]) : [];
	} catch {
		return null;
	}
	if (!Array.isArray(rawStates) || !Array.isArray(rawBurgs)) return null;
	if (lines[30]) {
		try {
			rawProvinces = JSON.parse(lines[30]);
		} catch {
			rawProvinces = [];
		}
	}

	const settingsMeta = parseFmgSettingsMeta(lines[1]);
	const statesByCell = parseCommaIntLine(lines[25], 65535);
	const landCellCount = parseFmgLandCellCount(lines, statesByCell.length);
	const kmPerPixel = settingsMeta.kmPerPixel;
	const mapWidthKm = kmPerPixel !== undefined ? kmPerPixel * width : undefined;
	const states = parseStatesArray(rawStates);
	const provinces = parseProvincesArray(rawProvinces);
	const burgs = parseBurgsArray(rawBurgs, statesByCell);
	const seed = toNonEmptyString(headerParts[3]) ?? "fmg";
	const mapToken = toNonEmptyString(headerParts[6]) ?? "0";
	const mapId = `${seed}-${mapToken}-${Math.trunc(width)}x${Math.trunc(height)}`;

	return {
		format: "fmg-map",
		activeMapId: mapId,
		theaters: [
			{
				mapId,
				name: settingsMeta.mapName ?? fallbackName,
				baseKind: "fmg",
				...(kmPerPixel !== undefined ? { kmPerPixel } : {}),
				...(mapWidthKm !== undefined ? { mapWidthKm } : {}),
				width,
				height,
				heights: [],
				...(landCellCount !== undefined ? { landCellCount } : {}),
				statesByCell,
				states,
				provinces,
				burgs,
				units: [],
				frontlineCount: 0,
				arrowCount: 0,
				fieldBattleCount: 0,
			},
		],
	};
}
