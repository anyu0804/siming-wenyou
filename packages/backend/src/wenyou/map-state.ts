import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
	type CardinalSector,
	type MapBurgSummary,
	type MapInspectResult,
	type MapSnapshotDiffResult,
	type MapSnapshotSummary,
	type MapStateSummary,
	type MapTheaterBrief,
	type MapUnitSummary,
	WENYOU_ACTIVE_SANDBOX_PATH,
	WENYOU_EMPTY_SANDBOX_CONTENT,
} from "@percho/shared";
import { buildBurgGrid } from "./burg-grid";
import { ParsedFileCache, workspaceQueue } from "./file-cache";
import { compareMapSnapshots } from "./map-diff";
import { parseMapSnapshotContent } from "./map-parser";
import {
	buildKeyDistancesKm,
	buildStateNameMap,
	clamp01,
	computeCardinalSector,
	computeNeighborStateIds,
	findInclusiveParentUnitIds,
	resolveUnitStateId,
	round1,
	round4,
	round6,
	selectTheater,
} from "./map-theater";
import type { MapInspectOptions, NormalizedBurg, NormalizedMapSnapshot } from "./map-types";
import {
	assertPathInsideWorkspace,
	assertRealTargetInsideWorkspace,
	isPrivateVaultPath,
	normalizeVaultPath,
	resolveRealPathInsideWorkspace,
} from "./vault-paths";

export { splitFmgMapLines } from "./fmg-parser";
export { decodeCellLayerRle, encodeCellLayerRle } from "./map-codec";
export { buildOddRHexNeighbors, parseMapSnapshotContent } from "./map-parser";
export { computeCardinalSector } from "./map-theater";
export type { MapInspectOptions, NormalizedMapSnapshot, PackedCellLayerV2 } from "./map-types";

const MAP_SEARCH_ROOTS = ["05-沙盘与图集", "maps", "assets/maps"] as const;
const SNAPSHOT_EXTS = new Set([".json", ".map"]);
const YEAR_LABEL_RE = /(?:^|[-_\s])([^\-_]*?(?:年|春|夏|秋|冬|纪|回合|T\d+)[^\-_]*)/;

async function walkRelativeFiles(root: string, relPrefix = ""): Promise<string[]> {
	const dir = relPrefix ? join(root, relPrefix) : root;
	if (!existsSync(dir)) return [];
	const entries = await readdir(dir, { withFileTypes: true });
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			out.push(...(await walkRelativeFiles(root, rel)));
		} else if (entry.isFile()) {
			out.push(rel);
		}
	}
	return out;
}

async function assertSafeSnapshotReadPath(
	cwd: string,
	relPath: string,
): Promise<{ normalized: string; absPath: string }> {
	const normalized = normalizeVaultPath(relPath);
	if (!normalized || normalized.split("/").includes("..")) {
		throw new Error(`非法地图快照路径：${relPath}`);
	}
	if (isPrivateVaultPath(normalized)) {
		throw new Error("禁止访问 private/ 或 .wenyou/ 受限目录");
	}
	const ext = extname(normalized).toLowerCase();
	if (!SNAPSHOT_EXTS.has(ext)) {
		throw new Error(`仅支持读取 .json 或 .map 地图快照（当前：${ext || "无扩展名"}）`);
	}
	const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
	const realRoot = await realpath(resolve(cwd));
	const realRel = relative(realRoot, realTarget).split(sep).join("/");
	if (isPrivateVaultPath(realRel)) {
		throw new Error("符号链接目标落入受限目录，已拒绝读取");
	}
	const info = await stat(realTarget);
	if (!info.isFile()) {
		throw new Error(`目标不是常规文件：${normalized}`);
	}
	return { normalized: realRel, absPath: realTarget };
}

function buildSnapshotSummary(
	relPath: string,
	snapshot: NormalizedMapSnapshot,
	sizeBytes: number,
	modifiedAt: number,
): MapSnapshotSummary {
	const ext = extname(relPath);
	const name = basename(relPath, ext);
	const yearMatch = name.match(YEAR_LABEL_RE);
	const theaters: MapTheaterBrief[] = snapshot.theaters.map((t) => ({
		mapId: t.mapId,
		name: t.name,
		stateCount: t.states.length,
		burgCount: t.burgs.filter((b) => !b.removed).length,
		unitCount: t.units.length,
	}));
	return {
		id: relPath,
		name,
		relPath,
		format: snapshot.format,
		...(snapshot.version !== undefined ? { version: snapshot.version } : {}),
		...(yearMatch?.[1] ? { yearLabel: yearMatch[1].trim() } : {}),
		theaters,
		sizeBytes,
		modifiedAt,
	};
}

// A reserved active-file marker, not a loadable map or a user-exportable snapshot.
function buildEmptySandboxSummary(
	relPath: string,
	sizeBytes: number,
	modifiedAt: number,
): MapSnapshotSummary {
	return {
		id: relPath,
		name: basename(relPath, ".json"),
		relPath,
		format: "wenyou-project",
		intentionallyEmpty: true,
		theaters: [],
		sizeBytes,
		modifiedAt,
	};
}

const summaries = new ParsedFileCache<MapSnapshotSummary | null>(256, 16 * 1024 * 1024, true, (value) =>
	value ? JSON.stringify(value).length * 2 : 128,
);

async function cachedSummary(path: string, normalized: string, ext: string) {
	const summary = await summaries.read(
		path,
		(content, info) => {
			if (normalized === WENYOU_ACTIVE_SANDBOX_PATH && content.trim() === WENYOU_EMPTY_SANDBOX_CONTENT) {
				return buildEmptySandboxSummary(normalized, info.size, info.mtimeMs);
			}
			const parsed = parseMapSnapshotContent(content, ext, basename(normalized, ext));
			return parsed ? buildSnapshotSummary(normalized, parsed, info.size, info.mtimeMs) : null;
		},
		{ variant: normalized },
	);
	return summary && structuredClone(summary);
}

/**
 * 扫描工作区 05-沙盘与图集/、maps/、assets/maps/ 下的结构化地图快照（.json / .map），
 * 以及工作区根目录顶层直属 .map 文件（根目录不扫 .json，避免误将 manifest.json/package.json 当快照）。
 * 非地图普通 JSON 静默跳过。
 */
export async function listMapSnapshots(cwd: string): Promise<MapSnapshotSummary[]> {
	const results: MapSnapshotSummary[] = [];
	const seen = new Set<string>();
	for (const root of MAP_SEARCH_ROOTS) {
		const files = await walkRelativeFiles(cwd, root);
		for (const rel of files) {
			const normalized = normalizeVaultPath(rel);
			if (seen.has(normalized) || isPrivateVaultPath(normalized)) continue;
			const ext = extname(normalized).toLowerCase();
			if (!SNAPSHOT_EXTS.has(ext)) continue;
			seen.add(normalized);
			try {
				const abs = assertPathInsideWorkspace(cwd, normalized);
				const summary = await cachedSummary(abs, normalized, ext);
				if (summary) results.push(summary);
			} catch {
				// 跳过无权限或不可读文件
			}
		}
	}

	// 补充扫描工作区根目录顶层直属 .map 文件（非递归，且严禁扫描根目录 .json）
	try {
		const realRoot = await realpath(resolve(cwd));
		const rootEntries = await readdir(cwd, { withFileTypes: true });
		for (const entry of rootEntries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (
				entry.name === "private" ||
				entry.name === ".wenyou" ||
				entry.name === "node_modules" ||
				entry.name === ".git"
			) {
				continue;
			}
			if (entry.isDirectory()) continue;
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const ext = extname(entry.name).toLowerCase();
			if (ext !== ".map") continue;
			const normalized = normalizeVaultPath(entry.name);
			if (!normalized || seen.has(normalized) || isPrivateVaultPath(normalized)) continue;
			seen.add(normalized);
			try {
				const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
				const realRel = normalizeVaultPath(relative(realRoot, realTarget));
				if (isPrivateVaultPath(realRel)) continue;
				const summary = await cachedSummary(realTarget, normalized, ext);
				if (summary) results.push(summary);
			} catch {
				// 跳过越界符号链接或不可读文件
			}
		}
	} catch {
		// 跳过不可读工作区根目录
	}

	const bucketOf = (relPath: string): number => {
		if (relPath.startsWith("05-沙盘与图集/")) return 0;
		if (relPath.startsWith("maps/") || relPath.startsWith("assets/maps/")) return 1;
		return 2;
	};
	return results.sort((a, b) => {
		const diff = bucketOf(a.relPath) - bucketOf(b.relPath);
		return diff !== 0 ? diff : a.relPath.localeCompare(b.relPath);
	});
}

async function loadValidatedSnapshot(
	cwd: string,
	relPath: string,
): Promise<{ normalized: string; fileName: string; content: string; snapshot: NormalizedMapSnapshot }> {
	const { normalized, absPath } = await assertSafeSnapshotReadPath(cwd, relPath);
	const content = await readFile(absPath, "utf8");
	const ext = extname(normalized).toLowerCase();
	const snapshot = parseMapSnapshotContent(content, ext, basename(normalized, ext));
	if (!snapshot) {
		throw new Error(`文件不是有效的地图快照（wenyou-project / FMG .map）：${normalized}`);
	}
	return { normalized, fileName: basename(normalized), content, snapshot };
}

/**
 * 读取合法地图快照原文（供桥接导入沙盘用，强制校验工作区边界、非 private/ 与快照格式）。
 */
export async function readMapSnapshotRaw(
	cwd: string,
	relPath: string,
): Promise<{ relPath: string; fileName: string; content: string }> {
	const { normalized, fileName, content } = await loadValidatedSnapshot(cwd, relPath);
	return { relPath: normalized, fileName, content };
}

const withMapWriteLock = workspaceQueue();

/**
 * 将沙盘导出的 wenyou-project JSON 校验后原子落盘至 05-沙盘与图集/。
 * 强制执行工作区互斥锁、父目录与目标文件 realpath 符号链接越界校验，并在异常时清理临时文件。
 * 仅当前自动存档可以覆盖；历史快照重名时分配独立文件。
 */
export async function saveMapSnapshot(
	cwd: string,
	fileName: string,
	content: string,
): Promise<MapSnapshotSummary> {
	const rawName = fileName.trim();
	if (
		!rawName ||
		rawName.includes("..") ||
		rawName.includes("/") ||
		rawName.includes("\\") ||
		rawName.includes("\0")
	) {
		throw new Error(`非法快照文件名（禁止路径穿越或包含目录分隔符）：${fileName}`);
	}
	const stemRaw = rawName.toLowerCase().endsWith(".json") ? rawName.slice(0, -5) : rawName;
	const safeStem = stemRaw
		.replace(/[:*?"<>|]+/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
	if (!safeStem || safeStem === "." || safeStem === "..") {
		throw new Error(`非法快照文件名：${fileName}`);
	}
	const requestedPath = normalizeVaultPath(`05-沙盘与图集/${safeStem}.json`);
	const isAutosave = requestedPath === WENYOU_ACTIVE_SANDBOX_PATH;
	const intentionallyEmpty = isAutosave && content.trim() === WENYOU_EMPTY_SANDBOX_CONTENT;
	const parsed = intentionallyEmpty
		? null
		: parseMapSnapshotContent(content, ".json", basename(rawName, ".json"));
	if (!intentionallyEmpty && parsed?.format !== "wenyou-project") {
		throw new Error("保存失败：content 必须是合法的 wenyou-project JSON");
	}
	if (isPrivateVaultPath(requestedPath)) {
		throw new Error("快照写入路径不得落入受限目录");
	}
	return withMapWriteLock(cwd, async () => {
		for (let suffix = 1; suffix <= (isAutosave ? 1 : 999); suffix++) {
			const relPath =
				suffix === 1 ? requestedPath : normalizeVaultPath(`05-沙盘与图集/${safeStem}-${suffix}.json`);
			const checked = await assertRealTargetInsideWorkspace(cwd, relPath);
			if (!checked.realRelPath.startsWith("05-沙盘与图集/") || isPrivateVaultPath(checked.realRelPath)) {
				throw new Error("快照写入路径越界或落入受限目录，已拒绝写入");
			}
			const absPath = checked.absPath;
			try {
				const existingStat = await lstat(absPath);
				if (existingStat.isSymbolicLink()) {
					throw new Error("符号链接目标禁止覆盖写入，已拒绝保存快照");
				}
				if (!existingStat.isFile()) throw new Error("目标快照路径不是常规文件");
				if (!isAutosave) continue;
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
			}
			await mkdir(dirname(absPath), { recursive: true });
			const verifiedAfterMkdir = await assertRealTargetInsideWorkspace(cwd, relPath);
			if (
				!verifiedAfterMkdir.realRelPath.startsWith("05-沙盘与图集/") ||
				isPrivateVaultPath(verifiedAfterMkdir.realRelPath)
			) {
				throw new Error("快照写入路径越界或落入受限目录，已拒绝写入");
			}
			const tmpPath = `${absPath}.tmp-${randomUUID()}`;
			let reserved = false;
			try {
				await writeFile(tmpPath, content, "utf8");
				if (!isAutosave) {
					// 先独占占位；即使另一进程在检查后抢先写入，也绝不覆盖其历史快照。
					try {
						await writeFile(absPath, "", { flag: "wx" });
						reserved = true;
					} catch (err) {
						if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
						throw err;
					}
				}
				await rename(tmpPath, absPath);
				summaries.invalidate(absPath);
				reserved = false;
			} finally {
				await unlink(tmpPath).catch(() => undefined);
				if (reserved) await unlink(absPath).catch(() => undefined);
			}
			const info = await stat(absPath);
			return parsed
				? buildSnapshotSummary(relPath, parsed, info.size, info.mtimeMs)
				: buildEmptySandboxSummary(relPath, info.size, info.mtimeMs);
		}
		throw new Error("同名历史快照过多，请更换快照名");
	});
}

/**
 * 检视单份地图快照的政权、邻国、城邦方位/海港与部队兵力部署。
 */
export async function inspectMapSnapshot(
	cwd: string,
	relPath: string,
	opts?: MapInspectOptions,
): Promise<MapInspectResult> {
	const { normalized, snapshot } = await loadValidatedSnapshot(cwd, relPath);
	const theater = selectTheater(snapshot, opts?.theaterId);
	const stateNameById = buildStateNameMap(theater);
	const provinceToState = new Map(theater.provinces.map((p) => [p.id, p.stateId]));
	const activeBurgs = theater.burgs.filter((b) => !b.removed);
	const findNearestBurg = buildBurgGrid(activeBurgs);

	// 1. 统计各国地块数
	const cellsByState = new Map<number, number>();
	for (const sid of theater.statesByCell) {
		if (sid > 0) {
			cellsByState.set(sid, (cellsByState.get(sid) ?? 0) + 1);
		}
	}

	// 2. 统计城邦归属、人口、首都与重心坐标
	const burgsByState = new Map<number, NormalizedBurg[]>();
	for (const b of activeBurgs) {
		const list = burgsByState.get(b.stateId) ?? [];
		list.push(b);
		burgsByState.set(b.stateId, list);
	}

	// 3. 统计部队兵力与位置（若配置了比例尺 kmPerPixel，一并计算距最近城邦直线公里数）
	const kmPerPixel =
		theater.kmPerPixel !== undefined && theater.kmPerPixel > 0
			? theater.kmPerPixel
			: theater.mapWidthKm !== undefined && theater.mapWidthKm > 0 && theater.width > 0
				? theater.mapWidthKm / theater.width
				: undefined;
	const mapWidthKm =
		theater.mapWidthKm !== undefined && theater.mapWidthKm > 0
			? round1(theater.mapWidthKm)
			: kmPerPixel !== undefined && theater.width > 0
				? round1(kmPerPixel * theater.width)
				: undefined;

	const personnelByState = new Map<number, number>();
	const unitCountByState = new Map<number, number>();
	const inclusiveParents = findInclusiveParentUnitIds(theater.units);
	const unitSummariesAll: Array<MapUnitSummary & { matchedStateId?: number }> = [];
	for (const u of theater.units) {
		const matchedStateId = resolveUnitStateId(u, theater, provinceToState);
		if (matchedStateId !== undefined) {
			if (!inclusiveParents.has(u.id)) {
				personnelByState.set(matchedStateId, (personnelByState.get(matchedStateId) ?? 0) + u.personnel);
			}
			unitCountByState.set(matchedStateId, (unitCountByState.get(matchedStateId) ?? 0) + 1);
		}
		const sector =
			u.x !== undefined && u.y !== undefined
				? computeCardinalSector(u.x, u.y, theater.width, theater.height)
				: undefined;
		const nearestBurg = u.x !== undefined && u.y !== undefined ? findNearestBurg(u.x, u.y) : undefined;
		const nearestBurgDistanceKm =
			nearestBurg && kmPerPixel !== undefined ? round1(nearestBurg.distancePx * kmPerPixel) : undefined;
		unitSummariesAll.push({
			unitId: u.id,
			name: u.name,
			...(u.side ? { side: u.side } : {}),
			...(u.branch ? { branch: u.branch } : {}),
			...(u.echelon ? { echelon: u.echelon } : {}),
			personnel: u.personnel,
			...(u.status ? { status: u.status } : {}),
			...(u.x !== undefined && u.y !== undefined ? { x: round4(u.x), y: round4(u.y) } : {}),
			...(sector ? { sector } : {}),
			...(nearestBurg ? { nearestBurgName: nearestBurg.name } : {}),
			...(nearestBurgDistanceKm !== undefined ? { nearestBurgDistanceKm } : {}),
			...(matchedStateId !== undefined ? { matchedStateId } : {}),
		});
	}

	// 4. 构造政权摘要与邻国表
	const neighborMap = computeNeighborStateIds(theater);
	const allStateIds = new Set<number>([
		...theater.states.map((s) => s.id),
		...cellsByState.keys(),
		...burgsByState.keys(),
		...unitCountByState.keys(),
	]);
	allStateIds.delete(0);

	const stateMetaById = new Map(theater.states.map((s) => [s.id, s]));
	let stateSummaries: MapStateSummary[] = [...allStateIds].map((stateId) => {
		const meta = stateMetaById.get(stateId);
		const stBurgs = burgsByState.get(stateId) ?? [];
		const capital =
			stBurgs.find((b) => b.isCapital) ??
			(meta?.capitalBurgId ? stBurgs.find((b) => b.id === meta.capitalBurgId) : undefined);
		const totalPopulation = round4(stBurgs.reduce((sum, b) => sum + b.population, 0));
		let sector: CardinalSector | undefined;
		if (stBurgs.length > 0) {
			const avgX = stBurgs.reduce((sum, b) => sum + b.x, 0) / stBurgs.length;
			const avgY = stBurgs.reduce((sum, b) => sum + b.y, 0) / stBurgs.length;
			sector = computeCardinalSector(avgX, avgY, theater.width, theater.height);
		}
		const neighborIds = neighborMap.get(stateId);
		const neighborStateNames = neighborIds
			? [...neighborIds]
					.sort((a, b) => a - b)
					.map((nid) => stateNameById.get(nid))
					.filter((n): n is string => Boolean(n))
			: [];
		return {
			stateId,
			name: meta?.name ?? `政权#${stateId}`,
			...(meta?.color ? { color: meta.color } : {}),
			cellCount: cellsByState.get(stateId) ?? 0,
			burgCount: stBurgs.length,
			...(capital ? { capitalName: capital.name } : {}),
			totalPopulation,
			totalPersonnel: personnelByState.get(stateId) ?? 0,
			unitCount: unitCountByState.get(stateId) ?? 0,
			...(sector ? { sector } : {}),
			neighborStateNames,
		};
	});
	stateSummaries.sort(
		(a, b) => b.cellCount - a.cellCount || b.burgCount - a.burgCount || a.stateId - b.stateId,
	);

	// 5. 构造城邦摘要
	let burgSummaries: MapBurgSummary[] = activeBurgs.map((b) => {
		const normX = round4(theater.width > 0 ? clamp01(b.x / theater.width) : 0.5);
		const normY = round4(theater.height > 0 ? clamp01(b.y / theater.height) : 0.5);
		return {
			burgId: b.id,
			name: b.name,
			stateId: b.stateId,
			stateName: stateNameById.get(b.stateId) ?? `政权#${b.stateId}`,
			isCapital: b.isCapital,
			isPort: b.isPort,
			population: round4(b.population),
			x: round4(b.x),
			y: round4(b.y),
			normX,
			normY,
			sector: computeCardinalSector(b.x, b.y, theater.width, theater.height),
		};
	});
	burgSummaries.sort(
		(a, b) => Number(b.isCapital) - Number(a.isCapital) || b.population - a.population || a.burgId - b.burgId,
	);

	// 6. 按 factionQuery 过滤（若提供）
	let filteredUnits = unitSummariesAll;
	const factionQuery = opts?.factionQuery?.trim().toLowerCase();
	if (factionQuery) {
		const matchedStateIds = new Set<number>();
		stateSummaries = stateSummaries.filter((s) => {
			const hit = s.name.toLowerCase().includes(factionQuery) || String(s.stateId) === factionQuery;
			if (hit) matchedStateIds.add(s.stateId);
			return hit;
		});
		burgSummaries = burgSummaries.filter(
			(b) => matchedStateIds.has(b.stateId) || b.name.toLowerCase().includes(factionQuery),
		);
		filteredUnits = unitSummariesAll.filter(
			(u) =>
				(u.matchedStateId !== undefined && matchedStateIds.has(u.matchedStateId)) ||
				(u.side?.toLowerCase().includes(factionQuery) ?? false) ||
				u.name.toLowerCase().includes(factionQuery),
		);
	}

	const maxBurgs = opts?.maxBurgs ?? 50;
	if (maxBurgs >= 0 && burgSummaries.length > maxBurgs) {
		burgSummaries = burgSummaries.slice(0, maxBurgs);
	}

	const units: MapUnitSummary[] = filteredUnits
		.sort((a, b) => b.personnel - a.personnel || a.unitId.localeCompare(b.unitId))
		.map(({ matchedStateId: _ignored, ...rest }) => rest);

	const totalLandCells =
		theater.landCellCount !== undefined
			? theater.landCellCount
			: theater.heights.length > 0
				? theater.heights.reduce((sum, h) => sum + (h >= 20 ? 1 : 0), 0)
				: theater.statesByCell.reduce((sum, s) => sum + (s > 0 ? 1 : 0), 0);

	const keyDistancesKm = kmPerPixel !== undefined ? buildKeyDistancesKm(activeBurgs, kmPerPixel) : [];

	return {
		relPath: normalized,
		format: snapshot.format,
		...(theater.baseKind ? { baseKind: theater.baseKind } : {}),
		...(theater.imageAssetPath ? { imageAssetPath: theater.imageAssetPath } : {}),
		...(kmPerPixel !== undefined ? { kmPerPixel: round6(kmPerPixel) } : {}),
		...(mapWidthKm !== undefined ? { mapWidthKm } : {}),
		theaterId: theater.mapId,
		theaterName: theater.name,
		availableTheaters: snapshot.theaters.map((t) => ({ mapId: t.mapId, name: t.name })),
		width: theater.width,
		height: theater.height,
		totalLandCells,
		states: stateSummaries,
		burgs: burgSummaries,
		units,
		...(keyDistancesKm.length > 0 ? { keyDistancesKm } : {}),
		frontlineCount: theater.frontlineCount,
		arrowCount: theater.arrowCount,
		fieldBattleCount: theater.fieldBattleCount,
	};
}

/**
 * 对比两份地图快照（支持 wenyou-project / FMG .map 任意组合），
 * 计算各国领土增减、易手城邦、新建/毁灭城邦、兵力与战线变动。
 */
export async function diffMapSnapshots(
	cwd: string,
	fromRelPath: string,
	toRelPath: string,
	theaterId?: string,
): Promise<MapSnapshotDiffResult> {
	const [fromLoaded, toLoaded] = await Promise.all([
		loadValidatedSnapshot(cwd, fromRelPath),
		loadValidatedSnapshot(cwd, toRelPath),
	]);

	return compareMapSnapshots(fromLoaded, toLoaded, theaterId);
}
