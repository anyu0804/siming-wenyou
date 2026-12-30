import { appStore, type MapData } from "./store";
import { undoPaint, redoPaint } from "./map-renderer";
import { canUndoRetouch, undoRetouch } from "./retouch-layer";
import { isFieldBattleOwner, isTextInput, setInputOwner } from "./input-owner";
import { closeFormDialog, createEntityActions, validStates, validProvinces } from "./brush-entity-forms";
import {
	buildHeader,
	buildSection,
	buildViewSwitch,
	buildToolSwitch,
	buildBrushControls,
	buildDisplayControls,
	injectStyles,
	TOOLS,
} from "./brush-panel-view";

/**
 * 在线刷政权 / 刷省份 / 城市编辑 的控制面板
 *
 * 只负责界面与 appStore 参数，真正的落笔、重绘、撤销在 map-renderer.ts。
 * v0.5.1（U 包）：下线捏地形与宗教 UI 入口（视图、工具、高度增量滑块、信仰下拉），
 * 底层 cells.h / cells.religion 数据读写与序列化保持原样。
 */

let initialized = false;
const MODEL_KEY = "wenyou-brush-panel";

export function initBrushPanel(rootEl: HTMLElement): void {
	if (initialized) return;
	injectStyles();

	const panel = document.createElement("div");
	panel.id = MODEL_KEY;
	panel.hidden = true;
	initialized = true;
	panel.addEventListener("pointerdown", () => setInputOwner("map"));

	panel.appendChild(buildHeader());

	const summaryEl = document.createElement("div");
	summaryEl.className = "bp-summary";
	summaryEl.textContent = "等待底图…";
	panel.appendChild(summaryEl);

	panel.appendChild(buildSection("视图", buildViewSwitch(syncSelection)));
	panel.appendChild(buildSection("工具", buildToolSwitch(syncSelection)));

	const { element: brush, syncRadius } = buildBrushControls();
	panel.appendChild(buildSection("画笔", brush));
	const { element: display, syncHistoryButtons } = buildDisplayControls(setStatus);
	const { buildEntityActionRow, setEntityActionsEnabled } = createEntityActions(
		setStatus,
		syncSelection,
		syncHistoryButtons,
	);
	const stateSelect = createSelect("势力", () => {
		appStore.activeStateId = Number(stateSelect.value);
		appStore.emit("brush:changed", "state");
	});
	const provinceSelect = createSelect("省份", () => {
		appStore.activeProvinceId = Number(provinceSelect.value);
		appStore.emit("brush:changed", "province");
	});

	const targets = document.createElement("div");
	targets.className = "bp-stack";
	targets.append(
		createSelectRow("势力", stateSelect),
		buildEntityActionRow("state"),
		createSelectRow("省份", provinceSelect),
		buildEntityActionRow("province"),
	);

	panel.appendChild(buildSection("目标", targets));
	const { section, syncRetouchControls, syncAlpha } = buildImageRetouchControls(setStatus, syncSelection);
	panel.appendChild(section);
	panel.appendChild(buildSection("显示与历史", display));
	const statusEl = document.createElement("div");
	statusEl.className = "bp-status";
	statusEl.textContent = "等待底图…";
	panel.appendChild(statusEl);

	const hint = document.createElement("div");
	hint.className = "bp-hint";
	hint.textContent = "左键作画 · 中键/右键/空格拖动地图 · 滚轮缩放 · Ctrl+Z 撤销 · 数字键 1~4 切换工具";
	panel.appendChild(hint);

	rootEl.appendChild(panel);
	setEntityActionsEnabled(false);
	syncSelection();
	bindStoreEvents();
	bindKeyboard();

	// --- 状态同步 --------------------------------------------------------------
	function syncSelection(): void {
		panel.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
			button.classList.toggle("bp-btn-active", button.dataset.view === appStore.viewMode);
		});
		panel.querySelectorAll<HTMLButtonElement>("[data-tool]").forEach((button) => {
			button.classList.toggle("bp-btn-active", button.dataset.tool === appStore.interactionMode);
		});
	}

	function populateTargets(mapData: MapData): void {
		fillSelect(stateSelect, validStates(mapData), appStore.activeStateId);
		fillSelect(provinceSelect, validProvinces(mapData), appStore.activeProvinceId);
	}

	/** 顶部统计行：城市 / 省份 / 国家实时计数，随实体增删改刷新。 */
	function updateSummary(mapData: MapData): void {
		const cities = mapData.burgs.filter((burg) => burg.i > 0 && !burg.removed).length;
		const provinces = validProvinces(mapData).length;
		const states = validStates(mapData).length;
		summaryEl.textContent = `${cities.toLocaleString()} 座城市 · ${provinces} 个省份 · ${states} 个国家`;
	}

	/** `entity:changed` / `brush:targets-changed` 统一入口：刷新下拉框、统计行与工具高亮。 */
	function refreshEntityViews(): void {
		const mapData = appStore.mapData as MapData;
		populateTargets(mapData);
		updateSummary(mapData);
		syncSelection();
	}

	function fillSelect<T extends { i: number; name: string }>(
		select: HTMLSelectElement,
		items: T[],
		activeId: number,
	) {
		select.innerHTML = "";
		if (!items.length) {
			const option = document.createElement("option");
			option.value = "0";
			option.textContent = "（底图无可用项）";
			select.appendChild(option);
			select.disabled = true;
			if (select === stateSelect) appStore.activeStateId = 0;
			else if (select === provinceSelect) appStore.activeProvinceId = 0;
			return;
		}
		select.disabled = false;
		let matched = false;
		for (const item of items) {
			const option = document.createElement("option");
			option.value = String(item.i);
			option.textContent = `${item.i} · ${item.name}`;
			if (item.i === activeId) matched = true;
			select.appendChild(option);
		}
		if (!matched) {
			// 存档里当前默认目标不存在时，回落到第一个可用项并写回 store
			const first = items[0].i;
			select.value = String(first);
			if (select === stateSelect) appStore.activeStateId = first;
			else if (select === provinceSelect) appStore.activeProvinceId = first;
		} else {
			select.value = String(activeId);
		}
	}

	// --- 事件 ------------------------------------------------------------------
	function bindStoreEvents(): void {
		appStore.on("map:loading", () => setStatus("正在解析底图…（首次约 1~2 秒）"));
		appStore.on("map:error", (error: unknown) =>
			setStatus(`底图加载失败：${(error as Error)?.message ?? error}`),
		);
		appStore.on("map:loaded", (mapData: MapData) => {
			populateTargets(mapData);
			updateSummary(mapData);
			setEntityActionsEnabled(true);
			setStatus(
				`已载入 ${mapData.cells.count.toLocaleString()} 个地块 · ${mapData.width}×${mapData.height}\n城市圆点全显；放大可见全部城名。`,
			);
			syncHistoryButtons();
			syncRetouchControls();
			syncSelection();
		});
		appStore.on("map:cleared", () => {
			closeFormDialog();
			fillSelect(stateSelect, [], 0);
			fillSelect(provinceSelect, [], 0);
			setEntityActionsEnabled(false);
			summaryEl.textContent = "等待底图…";
			setStatus("等待底图…");
			syncHistoryButtons();
			syncRetouchControls();
			syncSelection();
		});
		appStore.on("entity:changed", refreshEntityViews);
		appStore.on("brush:targets-changed", refreshEntityViews);
		appStore.on("theater:leaving", closeFormDialog);
		appStore.on("tactical-mode-change", syncSelection);
		appStore.on("brush:changed", () => {
			syncSelection();
			syncRetouchControls();
		});
		appStore.on("retouch:changed", syncRetouchControls);

		appStore.on("overlay:alpha", syncAlpha);
		appStore.on("brush:painted", (payload: { cells: number }) => {
			if (payload && payload.cells) setStatus(`本笔改动 ${payload.cells} 个地块`);
			syncHistoryButtons();
		});
		appStore.on("fieldbattle:visibility", (checked: boolean) => {
			const toggle = document.querySelector<HTMLInputElement>("#view-toggle-field-battles");
			if (toggle && toggle.checked !== checked) {
				toggle.checked = checked;
			}
		});
	}

	function setStatus(text: string): void {
		statusEl.textContent = text;
	}

	function bindKeyboard(): void {
		window.addEventListener("keydown", (event) => {
			if (isTextInput(event.target)) return;

			const ctrl = event.ctrlKey || event.metaKey;
			if (ctrl && event.code === "KeyZ") {
				if (isFieldBattleOwner()) return;
				// Ctrl+Z 只归属当前工具：tactical-* 撤战术，retouch-* 撤底图修补
				if (appStore.interactionMode.startsWith("tactical") || appStore.interactionMode.startsWith("retouch"))
					return;
				event.preventDefault();
				if (event.shiftKey) {
					if (redoPaint()) {
						syncHistoryButtons();
						setStatus("已重做下一笔");
					}
				} else if (undoPaint()) {
					syncHistoryButtons();
					setStatus("已撤销上一笔");
				}
				return;
			}
			if (ctrl && event.code === "KeyY") {
				if (isFieldBattleOwner()) return;
				if (appStore.interactionMode.startsWith("tactical") || appStore.interactionMode.startsWith("retouch"))
					return;
				event.preventDefault();
				if (redoPaint()) {
					syncHistoryButtons();
					setStatus("已重做下一笔");
				}
				return;
			}

			if (event.code === "BracketLeft" || event.code === "BracketRight") {
				if (isFieldBattleOwner() || ctrl || event.altKey) return;
				const step = event.code === "BracketLeft" ? -6 : 6;
				if (appStore.interactionMode === "retouch-erase") {
					appStore.retouchRadius = Math.max(4, Math.min(80, appStore.retouchRadius + step));
					syncRetouchControls();
					appStore.emit("brush:changed", "retouch");
					return;
				}
				appStore.brushRadius = Math.max(6, Math.min(140, appStore.brushRadius + step));
				syncRadius();
				appStore.emit("brush:changed", "radius");
				return;
			}

			const index = Number(event.key);
			if (index >= 1 && index <= TOOLS.length) {
				if (isFieldBattleOwner() || ctrl || event.altKey) return;
				const tool = TOOLS[index - 1];
				appStore.interactionMode = tool.mode;
				appStore.emit("tactical-mode-change", tool.mode);
				appStore.emit("brush:changed", tool.mode);
				syncSelection();
			}
		});

		appStore.on("brush:painted", syncSelection);
	}
}

function createSelect(labelText: string, onChange: () => void): HTMLSelectElement {
	const select = document.createElement("select");
	select.className = "bp-select";
	select.title = `当前${labelText}`;
	select.addEventListener("change", onChange);
	return select;
}

function createSelectRow(labelText: string, select: HTMLSelectElement): HTMLDivElement {
	const row = document.createElement("div");
	row.className = "bp-row bp-row-select";
	const label = document.createElement("span");
	label.textContent = labelText;
	row.append(label, select);
	return row;
}

function buildImageRetouchControls(setStatus: (text: string) => void, syncSelection: () => void) {
	const wrap = document.createElement("div");
	wrap.className = "bp-stack";

	// 1. 疆域遮罩透明度 (0% ~ 85%，默认 38%)
	const alphaRow = document.createElement("div");
	alphaRow.className = "bp-row";
	const alphaTitle = document.createElement("span");
	alphaTitle.textContent = "疆域遮罩透明度";
	const overlayAlphaLabel = document.createElement("span");
	overlayAlphaLabel.className = "bp-value";
	overlayAlphaLabel.textContent = "38%";
	alphaRow.append(alphaTitle, overlayAlphaLabel);

	const alphaInput = document.createElement("input");
	alphaInput.id = "bp-overlay-alpha";
	alphaInput.type = "range";
	alphaInput.min = "0";
	alphaInput.max = "85";
	alphaInput.step = "1";
	alphaInput.value = "38";
	alphaInput.addEventListener("input", () => {
		const pct = Math.max(0, Math.min(85, Number(alphaInput.value) || 0));
		overlayAlphaLabel.textContent = `${pct}%`;
		appStore.emit("overlay:alpha", pct / 100);
	});

	// 2. 修补擦字笔 & 吸取底图色
	const modeRow = document.createElement("div");
	modeRow.className = "bp-buttons";

	const eraseBtn = document.createElement("button");
	eraseBtn.type = "button";
	eraseBtn.className = "bp-btn bp-btn-mini";
	eraseBtn.dataset.tool = "retouch-erase";
	eraseBtn.textContent = "修补擦字笔";
	eraseBtn.title = "左键涂抹覆盖底图旧字 · 按住 Alt+左键可随时吸色";
	eraseBtn.addEventListener("click", () => {
		appStore.interactionMode = "retouch-erase";
		appStore.emit("tactical-mode-change", "retouch-erase");
		appStore.emit("brush:changed", "retouch");
		syncSelection();
		setStatus("修补擦字笔：左键涂抹盖旧字 · 按住 Alt+左键吸取底图色 · Ctrl+Z 撤销");
	});

	const pickBtn = document.createElement("button");
	pickBtn.type = "button";
	pickBtn.className = "bp-btn bp-btn-mini";
	pickBtn.dataset.tool = "retouch-pick";
	pickBtn.textContent = "吸取底图色";
	pickBtn.title = "点击底图吸取颜色（也可在擦字时按 Alt+左键吸色）";
	pickBtn.addEventListener("click", () => {
		appStore.interactionMode = "retouch-pick";
		appStore.emit("tactical-mode-change", "retouch-pick");
		appStore.emit("brush:changed", "retouch");
		syncSelection();
		setStatus("吸色模式：点击底图吸取颜色（也可在擦字时按 Alt+左键吸色）");
	});

	modeRow.append(eraseBtn, pickBtn);

	// 3. 当前修补色
	const colorRow = document.createElement("div");
	colorRow.className = "bp-row";
	const colorTitle = document.createElement("span");
	colorTitle.textContent = "修补色";
	const colorRight = document.createElement("div");
	colorRight.className = "bp-retouch-color-wrap";

	const retouchColorInput = document.createElement("input");
	retouchColorInput.id = "bp-retouch-color";
	retouchColorInput.type = "color";
	retouchColorInput.className = "bp-color-input";
	retouchColorInput.value = appStore.retouchColor;
	retouchColorInput.addEventListener("input", () => {
		appStore.retouchColor = retouchColorInput.value;
		retouchColorHex.textContent = appStore.retouchColor;
		appStore.emit("brush:changed", "retouch");
	});

	const retouchColorHex = document.createElement("span");
	retouchColorHex.className = "bp-value bp-hex";
	retouchColorHex.textContent = appStore.retouchColor;
	colorRight.append(retouchColorInput, retouchColorHex);
	colorRow.append(colorTitle, colorRight);

	// 4. 修补笔半径
	const rRow = document.createElement("div");
	rRow.className = "bp-row";
	const rTitle = document.createElement("span");
	rTitle.textContent = "修补笔粗细";
	const retouchRadiusLabel = document.createElement("span");
	retouchRadiusLabel.className = "bp-value";
	retouchRadiusLabel.textContent = `${appStore.retouchRadius}px`;
	rRow.append(rTitle, retouchRadiusLabel);

	const rInput = document.createElement("input");
	rInput.id = "bp-retouch-radius";
	rInput.type = "range";
	rInput.min = "4";
	rInput.max = "80";
	rInput.step = "1";
	rInput.value = String(appStore.retouchRadius);
	rInput.addEventListener("input", () => {
		const val = Math.max(4, Math.min(80, Number(rInput.value) || 24));
		appStore.retouchRadius = val;
		retouchRadiusLabel.textContent = `${val}px`;
		appStore.emit("brush:changed", "retouch");
	});

	// 5. 撤销修补与提示
	const retouchUndoButton = document.createElement("button");
	retouchUndoButton.id = "bp-retouch-undo";
	retouchUndoButton.type = "button";
	retouchUndoButton.className = "bp-btn bp-btn-mini";
	retouchUndoButton.textContent = "↶ 撤销修补";
	retouchUndoButton.disabled = true;
	retouchUndoButton.addEventListener("click", () => {
		if (undoRetouch()) {
			syncRetouchControls();
			setStatus("已撤销上一笔底图修补");
		}
	});

	const tip = document.createElement("div");
	tip.className = "bp-retouch-tip";
	tip.textContent = "提示：也可在擦字时按 Alt+左键吸色";

	wrap.append(alphaRow, alphaInput, modeRow, colorRow, rRow, rInput, retouchUndoButton, tip);

	const section = buildSection("底图修补与透明度", wrap);
	section.id = "bp-image-retouch-section";
	section.style.display = "none";
	function syncAlpha(alpha: number) {
		const pct = Math.max(0, Math.min(85, Math.round((Number.isFinite(alpha) ? alpha : 0.38) * 100)));
		if (document.activeElement !== alphaInput) {
			alphaInput.value = String(pct);
		}
		overlayAlphaLabel.textContent = `${pct}%`;
	}
	function syncRetouchControls(): void {
		const mapData = appStore.mapData;
		const isImage = mapData?.source.baseKind === "image";

		section.style.display = isImage ? "" : "none";
		if (isImage && mapData) syncAlpha(mapData.source.overlayAlpha ?? 0.38);
		if (document.activeElement !== retouchColorInput) {
			retouchColorInput.value = appStore.retouchColor;
		}
		retouchColorHex.textContent = appStore.retouchColor;
		if (document.activeElement !== rInput) {
			rInput.value = String(appStore.retouchRadius);
		}
		retouchRadiusLabel.textContent = `${appStore.retouchRadius}px`;
		retouchUndoButton.disabled = !canUndoRetouch();
	}

	return { section, syncRetouchControls, syncAlpha };
}
