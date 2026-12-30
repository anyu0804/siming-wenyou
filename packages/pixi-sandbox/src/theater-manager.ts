import { appStore, type MapData } from "./store";
import {
	buildImageHexMapData,
	createImageBaseSpec,
	probeImageDimensions,
	type ImageGridPreset,
} from "./image-map-builder";
import {
	captureTheater,
	clearAllTheaters,
	deleteTheater,
	listTheaters,
	readActiveTheater,
	readTheater,
	replaceBaseOnNextSave,
	saveTheater,
	saveTheaters,
	type TheaterState,
} from "./theater-cache";
import { serializeProject } from "./project-serializer";
import { emptyBattleState } from "./battle-storage";
import { resetBattleHistory } from "./battle-actions";
import { createTheaterSwitcher, type ImageImportOptions } from "./theater-switcher";
import {
	collectProjectTheaters,
	downloadMap,
	downloadProject,
	newTheater,
	parseBridgeImport,
	readProjectFile,
	readTheaterTarget,
	resolveImageTheater,
} from "./theater-files";

export interface BridgeProjectResult {
	activeMapId: string | null;
	mapName: string | null;
	theaterCount: number;
}

export interface BridgeProjectExportResult extends BridgeProjectResult {
	projectJson: string;
}

export interface BridgeCreateImageTheaterPayload {
	name: string;
	imageUrl: string;
	imageRelPath?: string;
	gridPreset?: ImageGridPreset;
	mapWidthKm?: number;
	width?: number;
	height?: number;
}

export interface BridgeImageTheaterResult {
	activeMapId: string;
	mapName: string;
	cellCount: number;
	kmPerPixel?: number;
	theaterCount: number;
}

interface SwitcherHooks {
	waitSaving: () => Promise<void>;
	clearSaveTimer: () => void;
	markSaved: () => void;
	setBusy: (busy: boolean) => void;
	refreshUi: (statusText?: string) => Promise<void>;
}

let switcherHooks: SwitcherHooks | null = null;

function ensureValidActiveState(mapData: MapData): void {
	const hasCurrent = mapData.states.some(
		(state) => state.i === appStore.activeStateId && state.i > 0 && !state.removed,
	);
	if (hasCurrent) return;
	const fallback = mapData.states.find((state) => state.i > 0 && !state.removed);
	appStore.activeStateId = fallback ? fallback.i : 0;
}

function publishTheater(state: TheaterState): void {
	appStore.mapData = state.mapData;
	appStore.mapId = state.mapData.source.mapId;
	appStore.garrisons = state.garrisons;
	appStore.battle = state.battle;
	appStore.fieldBattles = state.fieldBattles;
	resetBattleHistory();
	appStore.tacticalItems = state.tacticalItems;
	appStore.selectedTacticalId = null;
	appStore.selectedBurgId = null;
	appStore.interactionMode = "pan";
	ensureValidActiveState(state.mapData);
	// 数据全部就位后才通知渲染器。旧显示对象可释放，业务数据已持久化。
	appStore.emit("map:loaded", state.mapData);
	appStore.emit("tactical-mode-change");
	appStore.emit("brush:changed");
	appStore.emit("tactical-change");
}

function publishEmptySandbox(): void {
	appStore.mapData = null;
	appStore.mapId = "";
	appStore.garrisons = [];
	appStore.battle = emptyBattleState();
	appStore.fieldBattles = [];
	resetBattleHistory();
	appStore.tacticalItems = [];
	appStore.selectedTacticalId = null;
	appStore.selectedBurgId = null;
	appStore.interactionMode = "pan";
	appStore.emit("map:cleared");
	appStore.emit("tactical-mode-change");
	appStore.emit("brush:changed");
	appStore.emit("tactical-change");
}

// 启动不加载任何底图：无已存战区时进入空沙盘，用户导入 .map 后才建区。
export async function restoreInitialTheater(ignoreCache = false): Promise<void> {
	const activeId = await readActiveTheater();
	if (activeId === undefined) return; // 空沙盘：战区栏提示导入，画布保持空白
	if (ignoreCache) {
		// 用户选择忽略损坏缓存：标记该战区，重新导入同一张图时重建缓存，原记录在此之前保持原样
		replaceBaseOnNextSave(activeId);
		return;
	}
	const saved = await readTheater(activeId);
	if (saved === undefined) throw new Error("上次打开战区的缓存不存在，请先导出原始缓存");
	publishTheater(saved);
}

/** 供宿主桥接重置为空沙盘：清空当前工作区隔离缓存并恢复空态。 */
export async function resetSandboxFromBridge(): Promise<void> {
	if (appStore.isSwitchingMap) {
		throw new Error("正在切换战区，请稍后再重置沙盘");
	}
	appStore.isSwitchingMap = true;
	switcherHooks?.setBusy(true);
	try {
		appStore.emit("theater:leaving");
		switcherHooks?.clearSaveTimer();
		await switcherHooks?.waitSaving();
		await clearAllTheaters();
		publishEmptySandbox();
		switcherHooks?.markSaved();
		await switcherHooks?.refreshUi("空沙盘 · 导入地图建区，或直接拖入图片、地图与工程文件");
	} finally {
		appStore.isSwitchingMap = false;
		switcherHooks?.setBusy(false);
	}
}

/** 供宿主桥接无弹窗导入推演工程 JSON 或 Azgaar `.map`；共用切换锁与自动暂存边界。 */
export async function importProjectFromBridge(
	rawContent: string,
	options?: { fileName?: string; forceOverwrite?: boolean; notifyHost?: boolean },
): Promise<BridgeProjectResult> {
	if (appStore.isSwitchingMap) {
		throw new Error("正在切换战区，请稍后再导入推演工程");
	}
	const forceOverwrite = options?.forceOverwrite !== false;
	const shouldNotifyHost = options?.notifyHost === true;
	const { next, theatersToSave, activeMapId, isSingleMapImport } = parseBridgeImport(
		rawContent,
		options?.fileName,
	);

	appStore.isSwitchingMap = true;
	switcherHooks?.setBusy(true);
	let previous: TheaterState | undefined;
	let publishing = false;
	let succeeded = false;
	try {
		appStore.emit("theater:leaving");
		switcherHooks?.clearSaveTimer();
		await switcherHooks?.waitSaving();
		if (!forceOverwrite) {
			const existing = await listTheaters();
			const conflicts = existing.filter((entry) =>
				theatersToSave.some((state) => state.mapData.source.mapId === entry.mapId),
			);
			if (conflicts.length > 0) {
				throw new Error(`目标战区已存在且未允许覆盖：${conflicts.map((entry) => entry.name).join("、")}`);
			}
		}
		if (appStore.mapData !== null) {
			previous = captureTheater();
			await saveTheater(previous);
			switcherHooks?.markSaved();
		}
		if (isSingleMapImport) {
			replaceBaseOnNextSave(activeMapId);
			await saveTheater(next);
		} else {
			await saveTheaters(theatersToSave, activeMapId);
		}
		appStore.emit("map:loading");
		publishing = true;
		publishTheater(next);
		switcherHooks?.markSaved();
		const theaters = await listTheaters();
		await switcherHooks?.refreshUi(
			isSingleMapImport ? `已从宿主载入 .map 地图「${next.mapData.source.name}」` : "已从宿主载入推演工程",
		);
		succeeded = true;
		return {
			activeMapId: appStore.mapId || null,
			mapName: appStore.mapData?.source.name ?? null,
			theaterCount: theaters.length,
		};
	} catch (error) {
		if (publishing && previous !== undefined) publishTheater(previous);
		throw error;
	} finally {
		appStore.isSwitchingMap = false;
		switcherHooks?.setBusy(false);
		if (succeeded && shouldNotifyHost && appStore.mapData !== null) {
			appStore.emit("project:autosaved");
		}
	}
}

/** 供宿主桥接导出全部战区的推演工程 JSON（先完成当前战区落盘）。 */
export async function exportProjectForBridge(): Promise<BridgeProjectExportResult> {
	if (appStore.isSwitchingMap) {
		throw new Error("正在切换战区，请稍后再导出推演工程");
	}
	if (appStore.mapData === null) {
		throw new Error("尚未导入地图，没有可导出的推演工程");
	}
	appStore.isSwitchingMap = true;
	switcherHooks?.setBusy(true);
	try {
		appStore.emit("brush:finish");
		switcherHooks?.clearSaveTimer();
		await switcherHooks?.waitSaving();
		const current = captureTheater();
		await saveTheater(current);
		switcherHooks?.markSaved();
		const theaters = await collectProjectTheaters(current, current.mapData.source.mapId);
		const projectJson = serializeProject(theaters, current.mapData.source.mapId);
		await switcherHooks?.refreshUi("已向 Wenyou 宿主回传推演工程");
		return {
			projectJson,
			activeMapId: current.mapData.source.mapId,
			mapName: current.mapData.source.name,
			theaterCount: theaters.length,
		};
	} finally {
		appStore.isSwitchingMap = false;
		switcherHooks?.setBusy(false);
	}
}

/** 供宿主桥接无弹窗从图片底图创建/打开战区，共用切换锁与自动暂存边界。 */
export async function createImageTheaterFromBridge(
	payload: BridgeCreateImageTheaterPayload,
): Promise<BridgeImageTheaterResult> {
	if (appStore.isSwitchingMap) {
		throw new Error("正在切换战区，请稍后再创建图片战区");
	}
	if (!payload || typeof payload.imageUrl !== "string" || !payload.imageUrl.trim()) {
		throw new Error("create_image_theater 缺少有效的 imageUrl");
	}

	// 在异步探测图片尺寸前立即加锁，杜绝探测期间并发重入切换临界区（TOCTOU）
	appStore.isSwitchingMap = true;
	switcherHooks?.setBusy(true);
	let previous: TheaterState | undefined;
	let publishing = false;
	let succeeded = false;
	try {
		const hasExplicitSize =
			typeof payload.width === "number" &&
			Number.isFinite(payload.width) &&
			payload.width > 0 &&
			typeof payload.height === "number" &&
			Number.isFinite(payload.height) &&
			payload.height > 0;
		const dims = hasExplicitSize
			? { width: Math.round(payload.width!), height: Math.round(payload.height!) }
			: await probeImageDimensions(payload.imageUrl);

		const spec = createImageBaseSpec({
			name: payload.name || "图片战区",
			width: dims.width,
			height: dims.height,
			imageUrl: payload.imageUrl,
			imageRelPath: payload.imageRelPath,
			gridPreset: payload.gridPreset ?? "standard",
			mapWidthKm: payload.mapWidthKm,
		});
		const builtMap = buildImageHexMapData(spec);

		appStore.emit("theater:leaving");
		switcherHooks?.clearSaveTimer();
		await switcherHooks?.waitSaving();
		if (appStore.mapData !== null) {
			previous = captureTheater();
			await saveTheater(previous);
			switcherHooks?.markSaved();
		}
		const next = await resolveImageTheater(builtMap);
		await saveTheater(next);
		appStore.emit("map:loading");
		publishing = true;
		publishTheater(next);
		switcherHooks?.markSaved();
		const theaters = await listTheaters();
		await switcherHooks?.refreshUi(
			`已从图片底图载入战区「${next.mapData.source.name}」（${next.mapData.cells.count} 格）`,
		);
		succeeded = true;
		return {
			activeMapId: next.mapData.source.mapId,
			mapName: next.mapData.source.name,
			cellCount: next.mapData.cells.count,
			...(next.mapData.source.kmPerPixel !== undefined ? { kmPerPixel: next.mapData.source.kmPerPixel } : {}),
			theaterCount: theaters.length,
		};
	} catch (error) {
		if (publishing && previous !== undefined) publishTheater(previous);
		throw error;
	} finally {
		appStore.isSwitchingMap = false;
		switcherHooks?.setBusy(false);
		if (succeeded && appStore.mapData !== null) {
			appStore.emit("project:autosaved");
		}
	}
}

// 让落盘防抖与桥接片段失效共用同一份编辑事件清单。视角变动也更新快照版本。
export function observeTheaterEdits(onEdit: (notifyHost: boolean) => void): () => void {
	const events = [
		"brush:painted",
		"entity:changed",
		"tactical-change",
		"garrisons-change",
		"battle:changed",
		"retouch:changed",
		"overlay:alpha",
		"scale:changed",
	] as const;
	const changed = () => onEdit(true);
	const fieldChanged = (payload: { kind: string }) => onEdit(payload?.kind !== "view");
	for (const event of events) appStore.on(event, changed);
	appStore.on("fieldbattle:changed", fieldChanged);
	return () => {
		for (const event of events) appStore.off(event, changed);
		appStore.off("fieldbattle:changed", fieldChanged);
	};
}

export function initTheaterSwitcher(root: HTMLElement): HTMLElement {
	let saveTimer: number | null = null;
	let pendingHostAutosave = false;
	let revision = 0;
	let savedRevision = 0;
	let saving: Promise<void> | null = null;

	const { tools, blocker, status, syncSelect, refresh } = createTheaterSwitcher(
		root,
		transition,
		commitImageTheater,
	);

	// 三个入口共用同一切换边界：select、file input、window drop。
	async function transition(target: string | File): Promise<void> {
		if (appStore.isSwitchingMap) {
			syncSelect();
			return;
		}
		if (target === appStore.mapId) return;
		// 取消删除时保留当前编辑和防抖计时，确认后再进入切换流程。
		if (
			target === "delete-theater" &&
			appStore.mapData !== null &&
			!window.confirm(
				`确认删除当前战区「${appStore.mapData.source.name}」？\n\n该战区的地图、兵牌、战线与战场记录将从浏览器缓存永久移除；如需保留请先点击「导出推演工程」。`,
			)
		) {
			status.textContent = "已取消删除，当前战区已保留";
			return;
		}
		appStore.isSwitchingMap = true;
		blocker.style.display = "block";
		root.inert = true;
		let previous: TheaterState | undefined; // 空沙盘首次导入时没有可收尾的战区
		let publishing = false;
		let overwroteSameMap = false;
		let deletedToEmpty = false;
		const hadPendingDebounce = saveTimer !== null && pendingHostAutosave;
		let shouldNotifyHost = false;
		try {
			if (typeof target !== "string" && !/\.(map|json)$/i.test(target.name))
				throw new Error("请选择 FMG .map 文件或工程 .json 文件");
			appStore.emit("theater:leaving"); // 收尾当前编辑和视口动画
			await saving; // 正在提交的旧快照先完成，再保存收尾后的状态。
			const hasTheater = appStore.mapData !== null;
			if (target === "delete-theater") {
				if (!hasTheater) throw new Error("尚未导入地图，没有可删除的战区");
				const currentName = appStore.mapData!.source.name;
				const deletingId = appStore.mapId;
				previous = captureTheater();
				const nextId = await deleteTheater(deletingId);
				savedRevision = revision;
				publishing = true;
				if (nextId !== undefined) {
					const next = await readTheater(nextId);
					if (next === undefined) {
						publishEmptySandbox();
						deletedToEmpty = true;
					} else {
						publishTheater(next);
					}
				} else {
					publishEmptySandbox();
					deletedToEmpty = true;
				}
				await refresh();
				shouldNotifyHost = !deletedToEmpty;
				status.textContent = deletedToEmpty
					? `已删除战区「${currentName}」，回到空沙盘：点击「导入 .map」或拖入 .map 文件开始`
					: `已删除战区「${currentName}」，并切换到另一战区`;
				return;
			}
			if (hasTheater) {
				previous = captureTheater();
				status.textContent = "正在暂存当前战区…";
				await saveTheater(previous); // 必须等 IndexedDB transaction complete
				savedRevision = revision;
			}
			if (target === "download-map") {
				downloadMap(previous);
				if (hadPendingDebounce) shouldNotifyHost = true;
			} else if (target === "export-project") {
				await downloadProject(previous, appStore.mapId);
				if (hadPendingDebounce) shouldNotifyHost = true;
			} else if (target instanceof File && /\.json$/i.test(target.name)) {
				const imported = await readProjectFile(target);
				if (!imported) {
					status.textContent = "已取消工程导入，当前编辑已保留";
					return;
				}

				const { project, next } = imported;
				await saveTheaters(project.theaters, project.activeMapId);
				appStore.emit("map:loading");
				publishing = true;
				publishTheater(next);
				shouldNotifyHost = true;
			} else if (target !== "save") {
				appStore.emit("map:loading");
				const resolved = await readTheaterTarget(target);
				const { next } = resolved;
				overwroteSameMap = resolved.overwroteSameMap;
				// 先登记新大陆，成功后才替换当前可编辑状态。
				await saveTheater(next);
				publishing = true;
				publishTheater(next);
				shouldNotifyHost = true;
			} else if (previous !== undefined) {
				shouldNotifyHost = true;
			}
			await refresh();
			status.textContent =
				target === "save"
					? previous === undefined
						? "尚未导入地图，没有可暂存的战区"
						: "当前战区已暂存"
					: target === "download-map"
						? "已下载 .map（城市、国家、省份和归属；兵牌与战线请导出工程）"
						: target === "export-project"
							? "全部战区已导出为推演工程"
							: target instanceof File && /\.json$/i.test(target.name)
								? "工程已导入并恢复全部战区"
								: overwroteSameMap
									? "已用新版 .map 覆盖并重建战区"
									: "已切换并恢复战区";
		} catch (error) {
			// 输入/IndexedDB/渲染的统一 UI 边界，显示原始失败；不清空、不删除缓存。
			if (publishing && previous !== undefined) publishTheater(previous);
			console.error("[theater-manager] 切换或暂存失败", error);
			status.textContent = `操作失败：${String(error)}；${appStore.mapData === null ? "空沙盘保持不变" : "当前战区已保留"}`;
			appStore.emit("map:error", error);
		} finally {
			syncSelect();
			appStore.isSwitchingMap = false;
			root.inert = false;
			blocker.style.display = "none";
			if (shouldNotifyHost && appStore.mapData !== null) {
				pendingHostAutosave = false;
				appStore.emit("project:autosaved");
			}
		}
	}

	async function commitImageTheater(options: ImageImportOptions): Promise<void> {
		if (appStore.isSwitchingMap) return;
		appStore.isSwitchingMap = true;
		blocker.style.display = "block";
		root.inert = true;
		let previous: TheaterState | undefined;
		let publishing = false;
		let succeeded = false;
		try {
			appStore.emit("theater:leaving");
			if (saveTimer !== null) {
				window.clearTimeout(saveTimer);
				saveTimer = null;
			}
			await saving;
			if (appStore.mapData !== null) {
				previous = captureTheater();
				status.textContent = "正在暂存当前战区…";
				await saveTheater(previous);
				savedRevision = revision;
			}
			const spec = createImageBaseSpec({
				name: options.name,
				width: options.width,
				height: options.height,
				imageUrl: options.imageUrl,
				gridPreset: options.gridPreset,
				mapWidthKm: options.mapWidthKm,
			});
			const builtMap = buildImageHexMapData(spec);
			const next = newTheater(builtMap);
			replaceBaseOnNextSave(builtMap.source.mapId);
			await saveTheater(next);
			appStore.emit("map:loading");
			publishing = true;
			publishTheater(next);
			savedRevision = revision;
			await refresh();
			succeeded = true;
			status.textContent = `已从图片底图创建战区「${builtMap.source.name}」（${builtMap.cells.count} 格）`;
		} catch (error) {
			if (publishing && previous !== undefined) publishTheater(previous);
			console.error("[theater-manager] 创建图片战区失败", error);
			status.textContent = `图片建图失败：${String(error)}；${appStore.mapData === null ? "空沙盘保持不变" : "当前战区已保留"}`;
			appStore.emit("map:error", error);
		} finally {
			syncSelect();
			appStore.isSwitchingMap = false;
			root.inert = false;
			blocker.style.display = "none";
			if (succeeded && appStore.mapData !== null) {
				pendingHostAutosave = false;
				appStore.emit("project:autosaved");
			}
		}
	}

	// 沿用逐笔编辑合并保存的 500ms 间隔，直接保存当前战区，不再生成历史快照。
	function flushAutosave(): void {
		if (saveTimer !== null) {
			window.clearTimeout(saveTimer);
			saveTimer = null;
		}
		if (appStore.isSwitchingMap || appStore.mapData === null || saving !== null || revision === savedRevision)
			return;
		const writingRevision = revision;
		saving = saveTheater(captureTheater())
			.then(
				() => {
					savedRevision = writingRevision;
					status.textContent = revision === savedRevision ? "当前战区已自动暂存" : "正在自动暂存…";
					// 旧版本提交或写入失败时保留通知，直到最新版本落盘。
					if (pendingHostAutosave && revision === savedRevision) {
						pendingHostAutosave = false;
						appStore.emit("project:autosaved");
					}
				},
				(error) => {
					console.error("[theater-manager] 自动暂存失败", error);
					status.textContent = `自动暂存失败：${String(error)}；请导出工程保存当前编辑`;
				},
			)
			.finally(() => {
				saving = null;
				// 写入期间发生了新的编辑，立即提交新一份；同一失败版本不自动重试。
				if (revision !== writingRevision && revision !== savedRevision) flushAutosave();
			});
	}
	const scheduleAutosave = (notifyHost: boolean): void => {
		if (appStore.isSwitchingMap || appStore.mapData === null) return;
		if (notifyHost) pendingHostAutosave = true;
		revision++;
		if (saveTimer !== null) window.clearTimeout(saveTimer);
		if (notifyHost) status.textContent = "正在自动暂存…";
		saveTimer = window.setTimeout(flushAutosave, 500);
	};
	observeTheaterEdits(scheduleAutosave);
	appStore.on("theater:leaving", () => {
		if (saveTimer !== null) {
			window.clearTimeout(saveTimer);
			saveTimer = null;
			if (
				!appStore.isSwitchingMap &&
				appStore.mapData !== null &&
				saving === null &&
				revision !== savedRevision
			) {
				flushAutosave();
			}
		}
	});
	window.addEventListener("beforeunload", (event) => {
		appStore.emit("brush:finish");
		if (revision !== savedRevision || saving !== null || appStore.isSwitchingMap) {
			event.preventDefault();
			event.returnValue = "";
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			appStore.emit("brush:finish");
			flushAutosave();
		}
	});
	switcherHooks = {
		waitSaving: async () => {
			await saving;
		},
		clearSaveTimer: () => {
			if (saveTimer !== null) {
				window.clearTimeout(saveTimer);
				saveTimer = null;
			}
		},
		markSaved: () => {
			savedRevision = revision;
			pendingHostAutosave = false;
		},
		setBusy: (busy) => {
			blocker.style.display = busy ? "block" : "none";
			root.inert = busy;
			if (!busy) syncSelect();
		},
		refreshUi: async (statusText?: string) => {
			await refresh();
			syncSelect();
			if (statusText !== undefined) status.textContent = statusText;
		},
	};
	return tools;
}
