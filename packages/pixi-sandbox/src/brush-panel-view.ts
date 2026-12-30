import { type ToolIcon, toolIcon } from "./tool-icons";
import { appStore, type InteractionMode, type ViewMode } from "./store";
import { canUndo, canRedo, undoPaint, redoPaint } from "./map-renderer";

const VIEWS: Array<{ mode: ViewMode; label: string }> = [
	{ mode: "terrain", label: "地形" },
	{ mode: "biome", label: "群系" },
	{ mode: "state", label: "政权" },
	{ mode: "province", label: "省份" },
];

export const TOOLS: Array<{ mode: InteractionMode; label: string; icon: ToolIcon; hint: string }> = [
	{ mode: "pan", label: "漫游", icon: "pan", hint: "拖动/缩放地图" },
	{ mode: "brush-state", label: "刷政权", icon: "flag", hint: "把地块划给当前势力" },
	{ mode: "brush-province", label: "刷省份", icon: "province", hint: "把地块划给当前省份" },
	{
		mode: "burg-edit",
		label: "城市编辑",
		icon: "city",
		hint: "点击陆地新建城市 · 点击城市编辑属性 · 拖拽城市移位",
	},
];

// --- 布局块 ----------------------------------------------------------------
export function buildHeader(): HTMLDivElement {
	const header = document.createElement("div");
	header.className = "bp-header";

	const title = document.createElement("div");
	title.className = "bp-title";
	title.textContent = "政权与城市画笔";

	const subtitle = document.createElement("div");
	subtitle.className = "bp-subtitle";
	subtitle.textContent = "选择工具后可收起画笔继续作业";

	header.append(title, subtitle);
	return header;
}

export function buildSection(title: string, body: HTMLElement): HTMLDivElement {
	const section = document.createElement("div");
	section.className = "bp-section";

	const heading = document.createElement("div");
	heading.className = "bp-label";
	heading.textContent = title;

	section.append(heading, body);
	return section;
}

export function buildViewSwitch(syncSelection: () => void): HTMLDivElement {
	const wrap = document.createElement("div");
	wrap.className = "bp-stack";

	const btnRow = document.createElement("div");
	btnRow.className = "bp-buttons";
	for (const view of VIEWS) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "bp-btn";
		button.dataset.view = view.mode;
		button.textContent = view.label;
		button.addEventListener("click", () => {
			appStore.viewMode = view.mode;
			appStore.emit("view:changed", view.mode);
			syncSelection();
		});
		btnRow.appendChild(button);
	}

	const toggleRow = document.createElement("label");
	toggleRow.className = "bp-check";
	const check = document.createElement("input");
	check.type = "checkbox";
	check.id = "view-toggle-field-battles";
	check.checked = appStore.showFieldBattles;
	check.addEventListener("change", () => {
		appStore.showFieldBattles = check.checked;
		appStore.emit("fieldbattle:visibility", check.checked);
	});
	const text = document.createElement("span");
	text.textContent = "战场";
	toggleRow.append(check, text);

	wrap.append(btnRow, toggleRow);
	return wrap;
}

export function buildToolSwitch(syncSelection: () => void): HTMLDivElement {
	const wrap = document.createElement("div");
	wrap.className = "bp-buttons bp-buttons-column";
	for (const tool of TOOLS) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "bp-btn bp-btn-tool";
		button.dataset.tool = tool.mode;
		button.title = tool.hint;

		const icon = document.createElement("span");
		icon.className = "bp-icon";
		icon.innerHTML = toolIcon(tool.icon);

		const label = document.createElement("span");
		label.textContent = tool.label;

		button.append(icon, label);
		button.addEventListener("click", () => {
			appStore.interactionMode = tool.mode;
			appStore.emit("tactical-mode-change", tool.mode);
			appStore.emit("brush:changed", tool.mode);
			syncSelection();
		});
		wrap.appendChild(button);
	}
	return wrap;
}

export function buildBrushControls() {
	const wrap = document.createElement("div");
	wrap.className = "bp-stack";

	const radiusRow = document.createElement("div");
	radiusRow.className = "bp-row";
	const radiusTitle = document.createElement("span");
	radiusTitle.textContent = "半径";
	const radiusLabel = document.createElement("span");
	radiusLabel.className = "bp-value";
	radiusLabel.textContent = String(appStore.brushRadius);
	radiusRow.append(radiusTitle, radiusLabel);

	const radius = document.createElement("input");
	radius.type = "range";
	radius.min = "6";
	radius.max = "140";
	radius.step = "1";
	radius.value = String(appStore.brushRadius);
	radius.addEventListener("input", () => {
		appStore.brushRadius = Number(radius.value);
		radiusLabel.textContent = radius.value;
		appStore.emit("brush:changed", "radius");
	});

	wrap.append(radiusRow, radius);

	function syncRadius() {
		radiusLabel.textContent = String(appStore.brushRadius);
		radius.value = String(appStore.brushRadius);
	}
	return { element: wrap, syncRadius };
}

export function buildDisplayControls(setStatus: (text: string) => void) {
	const wrap = document.createElement("div");
	wrap.className = "bp-stack";

	const gridRow = document.createElement("label");
	gridRow.className = "bp-check";
	const grid = document.createElement("input");
	grid.type = "checkbox";
	grid.checked = appStore.showCiv4Grid;
	grid.addEventListener("change", () => {
		appStore.showCiv4Grid = grid.checked;
		appStore.emit("grid:changed", grid.checked);
	});
	const gridText = document.createElement("span");
	gridText.textContent = "显示经纬网";
	gridRow.append(grid, gridText);

	const hillshadeRow = buildToggle("立体坡度光影", appStore.showHillshade, (checked) => {
		appStore.showHillshade = checked;
		appStore.emit("terrain:style", "hillshade");
	});

	const contourRow = buildToggle("海拔等高线", appStore.showContours, (checked) => {
		appStore.showContours = checked;
		appStore.emit("terrain:style", "contours");
	});

	const cityScaleRow = document.createElement("div");
	cityScaleRow.className = "bp-row";
	const cityScaleTitle = document.createElement("span");
	cityScaleTitle.textContent = "城市名大小";
	const cityScaleVal = document.createElement("span");
	cityScaleVal.id = "city-label-scale-val";
	cityScaleVal.className = "bp-value";
	cityScaleVal.textContent = `${Math.round(appStore.cityLabelScale * 100)}%`;
	cityScaleRow.append(cityScaleTitle, cityScaleVal);

	const cityScaleInput = document.createElement("input");
	cityScaleInput.id = "city-label-scale";
	cityScaleInput.type = "range";
	cityScaleInput.min = "0.5";
	cityScaleInput.max = "2.4";
	cityScaleInput.step = "0.05";
	cityScaleInput.value = String(appStore.cityLabelScale);
	cityScaleInput.setAttribute("aria-label", "城市名大小");
	cityScaleInput.addEventListener("input", () => {
		const val = Number(cityScaleInput.value) || 1;
		appStore.cityLabelScale = val;
		cityScaleVal.textContent = `${Math.round(val * 100)}%`;
		appStore.emit("labels:style");
	});

	const cityZoomRow = buildToggle("城市名随缩放变大", appStore.cityLabelZoomBoost, (checked) => {
		appStore.cityLabelZoomBoost = checked;
		appStore.emit("labels:style");
	});
	cityZoomRow.querySelector("input")!.id = "city-label-zoom-boost";

	const cityLodRow = buildToggle("城市名按缩放分级显示", appStore.cityLabelDynamicLod, (checked) => {
		appStore.cityLabelDynamicLod = checked;
		appStore.emit("labels:style");
	});
	cityLodRow.querySelector("input")!.id = "city-label-dynamic-lod";

	const historyRow = document.createElement("div");
	historyRow.className = "bp-buttons";

	const undoButton = document.createElement("button");
	undoButton.type = "button";
	undoButton.className = "bp-btn";
	undoButton.textContent = "↶ 撤销";
	undoButton.addEventListener("click", () => {
		if (undoPaint()) {
			syncHistoryButtons();
			setStatus("已撤销上一笔");
		}
	});

	const redoButton = document.createElement("button");
	redoButton.type = "button";
	redoButton.className = "bp-btn";
	redoButton.textContent = "↷ 重做";
	redoButton.addEventListener("click", () => {
		if (redoPaint()) {
			syncHistoryButtons();
			setStatus("已重做下一笔");
		}
	});

	historyRow.append(undoButton, redoButton);
	wrap.append(
		gridRow,
		hillshadeRow,
		contourRow,
		cityScaleRow,
		cityScaleInput,
		cityZoomRow,
		cityLodRow,
		historyRow,
	);

	function syncHistoryButtons(): void {
		undoButton.disabled = !canUndo();
		redoButton.disabled = !canRedo();
	}
	syncHistoryButtons();
	return { element: wrap, syncHistoryButtons };
}

function buildToggle(
	labelText: string,
	checked: boolean,
	onChange: (checked: boolean) => void,
): HTMLLabelElement {
	const row = document.createElement("label");
	row.className = "bp-check";
	const input = document.createElement("input");
	input.type = "checkbox";
	input.checked = checked;
	input.addEventListener("change", () => onChange(input.checked));
	const text = document.createElement("span");
	text.textContent = labelText;
	row.append(input, text);
	return row;
}

// --- 样式 ------------------------------------------------------------------
export function injectStyles(): void {
	if (document.getElementById("wenyou-brush-panel-style")) return;
	const style = document.createElement("style");
	style.id = "wenyou-brush-panel-style";
	style.textContent = `
  #wenyou-brush-panel {
    position: fixed; left: 16px; top: 16px; width: 252px;
    max-height: calc(100vh - 32px); overflow-y: auto;
    background: rgba(41, 38, 32, 0.92);
    border: 1px solid rgba(202, 185, 156, 0.28);
    border-radius: 14px; padding: 14px 14px 12px;
    color: var(--ink-text); font-size: 12px; line-height: 1.45;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(8px); z-index: 30;
  }
  #wenyou-brush-panel .bp-header { margin-bottom: 6px; }
  #wenyou-brush-panel .bp-title { font-family: var(--map-title); font-size: 15px; font-weight: 700; letter-spacing: .5px; color: var(--parchment); }
  #wenyou-brush-panel .bp-subtitle { font-size: 10px; color: var(--ink-subtle); letter-spacing: .4px; }
  #wenyou-brush-panel .bp-summary { font-size: 11px; color: var(--ink-highlight); font-variant-numeric: tabular-nums; padding: 2px 0 8px; border-bottom: 1px solid rgba(202, 185, 156,.18); margin-bottom: 10px; }
  #wenyou-brush-panel .bp-section { margin-bottom: 12px; }
  #wenyou-brush-panel .bp-label { font-size: 10px; letter-spacing: 1.5px; text-transform: uppercase; color: var(--ink-subtle); margin-bottom: 6px; }
  #wenyou-brush-panel .bp-buttons { display: flex; gap: 6px; flex-wrap: wrap; }
  #wenyou-brush-panel .bp-buttons-column { display: grid; grid-template-columns: 1fr 1fr; }
  #wenyou-brush-panel .bp-btn {
    flex: 1 1 auto; min-width: 52px; padding: 6px 8px; cursor: pointer;
    background: transparent; color: var(--ink-text);
    border: none; border-radius: 5px;
    font-family: inherit; font-size: 12px; transition: all .12s ease;
  }
  #wenyou-brush-panel .bp-btn:hover { background: rgba(94, 85, 72, 0.75); color: var(--parchment); }
  #wenyou-brush-panel .bp-btn:disabled { opacity: .4; cursor: default; }
  #wenyou-brush-panel .bp-btn-active { background: var(--ink-control); color: var(--ink-highlight); }
  #wenyou-brush-panel .bp-btn-tool { display: flex; align-items: center; gap: 8px; text-align: left; }
  #wenyou-brush-panel .bp-icon { font-size: 13px; opacity: .9; }
  #wenyou-brush-panel .bp-actions { display: flex; gap: 4px; margin: 0 0 6px; }
  #wenyou-brush-panel .bp-btn-mini { min-width: 0; padding: 4px 4px; font-size: 10.5px; border-radius: 6px; }
  #wenyou-brush-panel .bp-btn-mini[data-entity-action]:last-child:hover { background: rgba(153, 27, 27, .78); border-color: rgba(248,113,113,.55); color: #fee2e2; }
  #wenyou-brush-panel .bp-stack { display: flex; flex-direction: column; gap: 6px; }
  #wenyou-brush-panel .bp-row { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--ink-subtle); }
  #wenyou-brush-panel .bp-row-select { gap: 8px; }
  #wenyou-brush-panel .bp-value { color: var(--parchment); font-variant-numeric: tabular-nums; }
  #wenyou-brush-panel input[type="range"] { width: 100%; accent-color: var(--ink-accent); }
  #wenyou-brush-panel .bp-select {
    flex: 1; min-width: 0; background: rgba(77, 69, 58, 0.9); color: var(--ink-text);
    border: 1px solid rgba(202, 185, 156, 0.25); border-radius: 6px;
    font-family: inherit; font-size: 11px; padding: 3px 4px; outline: none;
  }
  #wenyou-brush-panel .bp-check { display: flex; align-items: center; gap: 6px; color: var(--ink-subtle); font-size: 11px; cursor: pointer; }
  #wenyou-brush-panel .bp-check input { accent-color: var(--ink-accent); }
  #wenyou-brush-panel .bp-retouch-color-wrap { display: flex; align-items: center; gap: 6px; }
  #wenyou-brush-panel .bp-color-input { width: 28px; height: 22px; padding: 0; border: 1px solid rgba(202, 185, 156,.35); border-radius: 5px; background: transparent; cursor: pointer; }
  #wenyou-brush-panel .bp-hex { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; }
  #wenyou-brush-panel .bp-retouch-tip { font-size: 10px; color: var(--ink-subtle); line-height: 1.4; }
  #wenyou-brush-panel .bp-status { margin-top: 4px; padding-top: 8px; border-top: 1px solid rgba(202, 185, 156,.18); font-size: 11px; color: var(--ink-subtle); white-space: pre-line; }
  #wenyou-brush-panel .bp-hint { margin-top: 4px; font-size: 10px; color: var(--ink-subtle); line-height: 1.5; }

  .bp-modal-overlay {
    position: fixed; inset: 0; z-index: 80; display: flex; align-items: center; justify-content: center;
    background: rgba(2, 6, 23, 0.62); backdrop-filter: blur(3px);
  }
  .bp-modal {
    width: 320px; max-width: calc(100vw - 48px); outline: none;
    background: rgba(41, 38, 32, 0.98); border: 1px solid rgba(202, 185, 156, 0.32);
    border-radius: 14px; padding: 16px; color: var(--ink-text);
    font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 12px;
    box-shadow: 0 24px 56px rgba(0, 0, 0, 0.6);
  }
  .bp-modal .bp-modal-title { font-size: 13px; font-weight: 700; color: var(--parchment); margin-bottom: 12px; }
  .bp-modal .bp-modal-form { display: flex; flex-direction: column; gap: 8px; }
  .bp-modal .bp-modal-row { display: flex; align-items: center; gap: 10px; font-size: 11px; color: var(--ink-subtle); }
  .bp-modal .bp-modal-row > span { flex: 0 0 68px; }
  .bp-modal .bp-select,
  .bp-modal .bp-modal-input {
    flex: 1; min-width: 0; background: rgba(77, 69, 58, 0.95); color: var(--ink-text);
    border: 1px solid rgba(202, 185, 156, 0.28); border-radius: 6px;
    font-family: inherit; font-size: 11px; padding: 4px 5px; outline: none;
  }
  .bp-modal .bp-modal-input[type="color"] { height: 24px; padding: 1px 2px; cursor: pointer; }
  .bp-modal .bp-modal-error { min-height: 14px; margin-top: 8px; font-size: 10.5px; color: #fca5a5; }
  .bp-modal .bp-modal-actions { display: flex; gap: 8px; margin-top: 6px; }
  .bp-modal .bp-btn {
    flex: 1; padding: 6px 8px; cursor: pointer;
    background: rgba(77, 69, 58, 0.6); color: var(--ink-text);
    border: 1px solid rgba(202, 185, 156, 0.24); border-radius: 8px;
    font-family: inherit; font-size: 12px;
  }
  .bp-modal .bp-btn:hover { background: rgba(94, 85, 72, 0.8); color: var(--parchment); }
  .bp-modal .bp-btn-primary { background: var(--ink-accent); border-color: var(--ink-accent); color: var(--parchment); }
  .bp-modal .bp-btn-primary:hover { background: #8b3021; }
  `;
	document.head.appendChild(style);
}
