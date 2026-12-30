import type { MapData } from "./store";
import { parseWorkingMap } from "./map-loader";
import { serializeImageBaseSpecFromMap } from "./image-map-builder";
import {
	isBaseReplacementPending,
	listTheaters,
	readTheater,
	replaceBaseOnNextSave,
	type TheaterState,
} from "./theater-cache";
import { downloadText, serializeMap } from "./map-serializer";
import { parseProject, serializeProject } from "./project-serializer";
import { emptyBattleState } from "./battle-storage";

export function newTheater(mapData: MapData): TheaterState {
	return {
		version: 4,
		mapData,
		garrisons: [],
		battle: emptyBattleState(),
		fieldBattles: [],
		tacticalItems: [],
	};
}

export function parseBridgeImport(rawContent: string, fileName?: string) {
	const trimmedStart = rawContent.trimStart();
	const isFmgMap = Boolean(fileName?.toLowerCase().endsWith(".map")) || !trimmedStart.startsWith("{");
	const fileStem = fileName ? fileName.replace(/\.map$/i, "").trim() : undefined;

	if (isFmgMap) {
		const mapData = parseWorkingMap(rawContent, fileStem);
		if (fileStem) {
			mapData.source.name = fileStem;
		}
		const next = newTheater(mapData);
		return { next, theatersToSave: [next], activeMapId: mapData.source.mapId, isSingleMapImport: true };
	}
	const { theaters, activeMapId } = parseProject(rawContent);
	const next = theaters.find((state) => state.mapData.source.mapId === activeMapId)!;
	return { next, theatersToSave: theaters, activeMapId, isSingleMapImport: false };
}

/** 当前战区已完成暂存。导出时排在首位，其余按目录顺序读取。 */
export async function collectProjectTheaters(
	current: TheaterState,
	activeMapId: string,
): Promise<TheaterState[]> {
	const theaters = [current];
	for (const entry of await listTheaters()) {
		if (entry.mapId === activeMapId) continue;
		const saved = await readTheater(entry.mapId);
		if (saved === undefined) throw new Error(`战区 ${entry.name} 缺失，工程未导出`);
		theaters.push(saved);
	}
	return theaters;
}

export function downloadMap(previous: TheaterState | undefined): void {
	if (previous === undefined) throw new Error("尚未导入地图，没有可下载的 .map");
	downloadText(
		serializeMap(previous.mapData),
		`${previous.mapData.source.name}.map`,
		"text/plain;charset=utf-8",
	);
}
export async function downloadProject(
	previous: TheaterState | undefined,
	activeMapId: string,
): Promise<void> {
	if (previous === undefined) throw new Error("尚未导入地图，没有可导出的工程");
	const theaters = await collectProjectTheaters(previous, activeMapId);
	downloadText(
		serializeProject(theaters, activeMapId),
		`${previous.mapData.source.name}-推演工程.json`,
		"application/json;charset=utf-8",
	);
}

export async function readProjectFile(target: File) {
	const project = parseProject(await target.text());
	const existing = await listTheaters();
	const overwritten = existing.filter((entry) =>
		project.theaters.some((state) => state.mapData.source.mapId === entry.mapId),
	);
	if (
		overwritten.length > 0 &&
		!window.confirm(
			`导入工程将覆盖以下战区的当前编辑：\n${overwritten.map((entry) => `${entry.name} (${entry.mapId})`).join("\n")}\n\n是否继续？`,
		)
	) {
		return null;
	}
	const next = project.theaters.find((state) => state.mapData.source.mapId === project.activeMapId)!;

	return { project, next };
}

export async function readTheaterTarget(target: string | File) {
	let overwroteSameMap = false;
	let next: TheaterState;
	if (typeof target === "string") {
		const saved = await readTheater(target);
		if (saved === undefined) throw new Error("所选战区的缓存不存在，请重新导入其 .map");
		next = saved;
	} else {
		const map = parseWorkingMap(await target.text());
		const fileName = target.name.replace(/\.map$/i, "");
		// 忽略损坏缓存后重新导入同图：跳过损坏记录，按全新导入重建
		const rebuild = isBaseReplacementPending(map.source.mapId);
		const saved = rebuild ? undefined : await readTheater(map.source.mapId);
		if (saved === undefined) {
			next = newTheater(map);
			next.mapData.source.name = fileName;
		} else {
			const overwrite = window.confirm(
				`浏览器中已有同身份战区「${saved.mapData.source.name}」（${map.source.mapId}）。\n\n` +
					`点击「确定」：用新导入的 .map 覆盖更新该战区（原编辑、兵牌、战线与战场将被替换，如需保留请先导出推演工程）；\n` +
					`点击「取消」：保留已有缓存并切换到原战区。`,
			);
			if (overwrite) {
				replaceBaseOnNextSave(map.source.mapId);
				next = newTheater(map);
				next.mapData.source.name = fileName;
				overwroteSameMap = true;
			} else {
				next = saved;
				if (next.mapData.source.originalMap === undefined && map.source.originalMap !== undefined) {
					next.mapData.source.originalMap = map.source.originalMap;
					replaceBaseOnNextSave(next.mapData.source.mapId);
				}
			}
		}
	}

	return { next, overwroteSameMap };
}

export async function resolveImageTheater(builtMap: MapData): Promise<TheaterState> {
	const existing = await readTheater(builtMap.source.mapId).catch(() => undefined);
	let next: TheaterState;
	if (existing && existing.mapData.source.baseKind === "image") {
		next = existing;
		next.mapData.source.imageUrl = builtMap.source.imageUrl;
		if (builtMap.source.imageRelPath !== undefined) {
			next.mapData.source.imageRelPath = builtMap.source.imageRelPath;
		}
		if (builtMap.source.mapWidthKm !== undefined) {
			next.mapData.source.mapWidthKm = builtMap.source.mapWidthKm;
			next.mapData.source.kmPerPixel = builtMap.source.kmPerPixel;
		}
		next.mapData.source.originalMap = serializeImageBaseSpecFromMap(next.mapData);
		replaceBaseOnNextSave(next.mapData.source.mapId);
	} else {
		next = newTheater(builtMap);
	}

	return next;
}
