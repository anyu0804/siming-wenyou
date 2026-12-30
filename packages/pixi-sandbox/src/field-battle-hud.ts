import {
	FIELD_BATTLE_DOM,
	type FieldBadgeStyle,
	type FieldBattleSceneContext,
	type UnitEditTarget,
	type FieldUnit,
} from "./field-battle-types";
import { setInputOwner } from "./input-owner";
import { openGarrisonCustomModal } from "./garrison-panel";

function ensureSceneStyles(): void {
	if (typeof document === "undefined") return;
	const styleId = "field-battle-scene-styles";
	if (document.getElementById(styleId)) return;
	const style = document.createElement("style");
	style.id = styleId;
	style.textContent = `
    #field-battle-toolbar {
      position: absolute;
      top: 10px;
      left: 12px;
      max-width: calc(100% - 24px);
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 10px;
      background: rgba(15, 23, 42, 0.88);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid rgba(56, 189, 248, 0.3);
      color: #f1f5f9;
      font-size: 12px;
      user-select: none;
      box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.6), 0 0 16px rgba(56, 189, 248, 0.1);
      box-sizing: border-box;
    }
    .fb-tool-group {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .fb-tool-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.4px;
      color: #94a3b8;
      display: flex;
      align-items: center;
      gap: 5px;
      cursor: default;
    }
    #field-battle-style {
      background: #1e293b;
      color: #f8fafc;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 6px;
      padding: 3px 8px;
      font-size: 12px;
      cursor: pointer;
      outline: none;
      transition: all 0.15s ease;
    }
    #field-battle-style:hover, #field-battle-style:focus {
      border-color: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.3);
    }
    #field-battle-scale, #field-battle-city-scale {
      width: 68px;
      height: 4px;
      accent-color: #38bdf8;
      cursor: pointer;
      vertical-align: middle;
    }
    .fb-check-label {
      font-size: 11px;
      color: #cbd5e1;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      white-space: nowrap;
    }
    .fb-check-label input {
      accent-color: #38bdf8;
      cursor: pointer;
    }
    .fb-scale-badge {
      font-size: 11px;
      color: #38bdf8;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-weight: 600;
      min-width: 34px;
    }
    .fb-divider {
      width: 1px;
      height: 18px;
      background: rgba(148, 163, 184, 0.25);
      margin: 0 2px;
    }
    .fb-btn {
      border: none;
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 12px;
      cursor: pointer;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: all 0.15s ease;
      outline: none;
      line-height: 1.2;
    }
    #field-battle-new-unit {
      background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%);
      color: #ffffff;
      border: 1px solid #38bdf8;
      box-shadow: 0 2px 8px rgba(2, 132, 199, 0.35);
    }
    #field-battle-new-unit:hover {
      background: linear-gradient(135deg, #0369a1 0%, #0284c7 100%);
      box-shadow: 0 0 12px rgba(56, 189, 248, 0.5);
      transform: translateY(-1px);
    }
    #field-battle-new-unit:active {
      transform: translateY(0);
    }
    #field-battle-delete {
      background: linear-gradient(135deg, #991b1b 0%, #7f1d1d 100%);
      color: #ffffff;
      border: 1px solid #f87171;
      box-shadow: 0 2px 8px rgba(185, 28, 28, 0.3);
    }
    #field-battle-delete:hover {
      background: linear-gradient(135deg, #b91c1c 0%, #991b1b 100%);
      box-shadow: 0 0 12px rgba(248, 113, 113, 0.5);
      transform: translateY(-1px);
    }
    #field-battle-delete:active {
      transform: translateY(0);
    }
    .fb-icon-btn {
      background: rgba(30, 41, 59, 0.8);
      color: #cbd5e1;
      border: 1px solid rgba(148, 163, 184, 0.3);
      border-radius: 6px;
      width: 26px;
      height: 26px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 0.15s ease;
      outline: none;
    }
    .fb-icon-btn:hover {
      background: rgba(56, 189, 248, 0.2);
      border-color: #38bdf8;
      color: #ffffff;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.3);
    }
    .fb-icon-btn:active {
      transform: scale(0.95);
    }
    #field-battle-hud {
      position: absolute;
      bottom: 12px;
      left: 12px;
      right: 12px;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      pointer-events: none;
      font-size: 11px;
      color: #94a3b8;
      user-select: none;
    }
    .fb-hud-panel {
      pointer-events: auto;
      background: rgba(15, 23, 42, 0.85);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 6px;
      padding: 5px 12px;
      display: flex;
      align-items: center;
      gap: 10px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
    }
    .fb-hud-badge {
      color: #38bdf8;
      font-weight: 600;
      letter-spacing: 0.3px;
    }
    .fb-key {
      background: rgba(30, 41, 59, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 3px;
      padding: 1px 5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      color: #f1f5f9;
      margin: 0 2px;
    }
  `;
	document.head.appendChild(style);
}

interface HudActions {
	target: UnitEditTarget;
	viewScale: () => number;
	renderBadges: () => void;
	resizeBadges: (size: number) => void;
	deleteSelected: () => void;
	fit: () => void;
	undo: () => void;
	redo: () => void;
	updateCities: (scale: number, zoomBoost: boolean, dynamicLod: boolean) => void;
}
export function createFieldBattleHud(ctx: FieldBattleSceneContext, actions: HudActions) {
	const { battle, root } = ctx;
	const {
		target: fieldBattleTarget,
		viewScale,
		renderBadges,
		deleteSelected,
		fit: onFitClick,
		undo: onUndoClick,
		redo: onRedoClick,
	} = actions;
	let cityLabelScale = 1;
	let cityLabelZoomBoost = false;
	let cityLabelDynamicLod = true;
	const updateBurgScale = () => actions.updateCities(cityLabelScale, cityLabelZoomBoost, cityLabelDynamicLod);
	// 7. 工具栏 DOM 构建与事件监听
	let toolbarEl = root?.querySelector<HTMLElement>(FIELD_BATTLE_DOM.toolbar);
	let toolbarCreatedHere = false;
	let hudEl: HTMLElement | null = null;
	let hudCreatedHere = false;

	if (root && typeof document !== "undefined") {
		ensureSceneStyles();
	}

	if (!toolbarEl && root && typeof document !== "undefined") {
		toolbarCreatedHere = true;
		toolbarEl = document.createElement("div");
		toolbarEl.id = FIELD_BATTLE_DOM.toolbar.slice(1);

		// 样式选择框
		const styleLabel = document.createElement("label");
		styleLabel.className = "fb-tool-label";
		styleLabel.textContent = "样式:";

		const styleSelect = document.createElement("select");
		styleSelect.id = FIELD_BATTLE_DOM.style.slice(1);
		styleSelect.innerHTML = `
      <option value="standard">标准兵牌</option>
      <option value="compact">紧凑微标</option>
      <option value="minimal">纯军标</option>
    `;
		styleSelect.value = battle.badgeStyle || "standard";
		styleLabel.appendChild(styleSelect);

		// 兵牌大小滑块
		const scaleLabel = document.createElement("label");
		scaleLabel.className = "fb-tool-label";
		scaleLabel.textContent = "兵牌:";

		const scaleInput = document.createElement("input");
		scaleInput.id = FIELD_BATTLE_DOM.scale.slice(1);
		scaleInput.type = "range";
		scaleInput.min = "0.35";
		scaleInput.max = "2.4";
		scaleInput.step = "0.05";
		const initScale = battle.badgeScale ?? 1;
		scaleInput.value = String(initScale);

		const scaleBadge = document.createElement("span");
		scaleBadge.className = "fb-scale-badge";
		scaleBadge.textContent = `${Math.round(initScale * 100)}%`;

		scaleLabel.append(scaleInput, scaleBadge);

		// 城市名大小与动态开关
		const divCity = document.createElement("div");
		divCity.className = "fb-divider";

		const cityScaleLabel = document.createElement("label");
		cityScaleLabel.className = "fb-tool-label";
		cityScaleLabel.textContent = "城名:";

		const cityScaleInput = document.createElement("input");
		cityScaleInput.id = "field-battle-city-scale";
		cityScaleInput.type = "range";
		cityScaleInput.min = "0.5";
		cityScaleInput.max = "2.4";
		cityScaleInput.step = "0.05";
		cityScaleInput.value = String(cityLabelScale);

		const cityScaleBadge = document.createElement("span");
		cityScaleBadge.id = "field-battle-city-scale-val";
		cityScaleBadge.className = "fb-scale-badge";
		cityScaleBadge.textContent = `${Math.round(cityLabelScale * 100)}%`;
		cityScaleLabel.append(cityScaleInput, cityScaleBadge);

		const cityZoomLabel = document.createElement("label");
		cityZoomLabel.className = "fb-check-label";
		const cityZoomInput = document.createElement("input");
		cityZoomInput.id = "field-battle-city-zoom";
		cityZoomInput.type = "checkbox";
		cityZoomInput.checked = cityLabelZoomBoost;
		const cityZoomText = document.createElement("span");
		cityZoomText.textContent = "随缩放";
		cityZoomLabel.append(cityZoomInput, cityZoomText);

		const cityLodLabel = document.createElement("label");
		cityLodLabel.className = "fb-check-label";
		const cityLodInput = document.createElement("input");
		cityLodInput.id = "field-battle-city-lod";
		cityLodInput.type = "checkbox";
		cityLodInput.checked = cityLabelDynamicLod;
		const cityLodText = document.createElement("span");
		cityLodText.textContent = "分级避让";
		cityLodLabel.append(cityLodInput, cityLodText);

		// 分隔线
		const div1 = document.createElement("div");
		div1.className = "fb-divider";

		// 新建兵牌按钮
		const newUnitBtn = document.createElement("button");
		newUnitBtn.id = FIELD_BATTLE_DOM.newUnit.slice(1);
		newUnitBtn.type = "button";
		newUnitBtn.className = "fb-btn";
		newUnitBtn.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <line x1="12" y1="5" x2="12" y2="19"></line>
        <line x1="5" y1="12" x2="19" y2="12"></line>
      </svg>
      <span>新建兵牌</span>
    `;

		// 删除选中按钮
		const deleteBtn = document.createElement("button");
		deleteBtn.id = FIELD_BATTLE_DOM.delete.slice(1);
		deleteBtn.type = "button";
		deleteBtn.className = "fb-btn";
		deleteBtn.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
      </svg>
      <span>删除选中</span>
    `;

		// 分隔线
		const div2 = document.createElement("div");
		div2.className = "fb-divider";

		// 视角居中复位
		const fitBtn = document.createElement("button");
		fitBtn.id = "field-battle-fit";
		fitBtn.type = "button";
		fitBtn.className = "fb-icon-btn";
		fitBtn.title = "视角居中复位";
		fitBtn.innerHTML = `
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="22" y1="12" x2="18" y2="12"></line>
        <line x1="6" y1="12" x2="2" y2="12"></line>
        <line x1="12" y1="6" x2="12" y2="2"></line>
        <line x1="12" y1="22" x2="12" y2="18"></line>
      </svg>
    `;

		// 撤销与重做
		const undoBtn = document.createElement("button");
		undoBtn.id = "field-battle-undo";
		undoBtn.type = "button";
		undoBtn.className = "fb-icon-btn";
		undoBtn.title = "撤销 (Ctrl+Z)";
		undoBtn.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="1 4 1 10 7 10"></polyline>
        <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
      </svg>
    `;

		const redoBtn = document.createElement("button");
		redoBtn.id = "field-battle-redo";
		redoBtn.type = "button";
		redoBtn.className = "fb-icon-btn";
		redoBtn.title = "重做 (Ctrl+Y)";
		redoBtn.innerHTML = `
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="23 4 23 10 17 10"></polyline>
        <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
      </svg>
    `;

		toolbarEl.append(
			styleLabel,
			scaleLabel,
			divCity,
			cityScaleLabel,
			cityZoomLabel,
			cityLodLabel,
			div1,
			newUnitBtn,
			deleteBtn,
			div2,
			fitBtn,
			undoBtn,
			redoBtn,
		);
		root.appendChild(toolbarEl);
	}

	// 底部战术 HUD 仪表条构建
	if (root && typeof document !== "undefined") {
		hudCreatedHere = true;
		hudEl = document.createElement("div");
		hudEl.id = "field-battle-hud";
		hudEl.innerHTML = `
      <div class="fb-hud-panel" id="fb-hud-left">
        <span class="fb-hud-badge">⚔️ 态势</span>
        <span id="fb-hud-info">编制: ${battle.units.length} 队</span>
      </div>
      <div class="fb-hud-panel" id="fb-hud-right">
        <span><span class="fb-key">滚轮</span> 缩放 · <span class="fb-key">Space</span> 漫游 · <span class="fb-key">拖拽</span> 部署 · <span class="fb-key">Del</span> 撤编 · <span class="fb-key">Ctrl+Z</span> 撤销</span>
        <span class="fb-divider" style="height: 12px; margin: 0 4px;"></span>
        <span id="fb-hud-zoom" style="color:#38bdf8;font-family:monospace;font-weight:600;">${Math.round(viewScale() * 100)}%</span>
      </div>
    `;
		root.appendChild(hudEl);
	}

	const updateSelection = (found?: FieldUnit) => {
		if (!hudEl) return;
		const infoEl = hudEl.querySelector<HTMLElement>("#fb-hud-info");
		if (infoEl) {
			if (found) {
				const name = found.unitName.state === "known" ? found.unitName.value : found.id;
				const doc = infoEl.ownerDocument ?? document;
				const bold = doc.createElement("b");
				bold.style.color = "#f8fafc";
				bold.textContent = name;
				infoEl.replaceChildren(doc.createTextNode("已选中: "), bold, doc.createTextNode(" (按 Del 撤编)"));
			} else {
				infoEl.textContent = `编制: ${battle.units.length} 队`;
			}
		}
	};
	const updateZoom = () => {
		if (!hudEl) return;
		const zoomEl = hudEl.querySelector<HTMLElement>("#fb-hud-zoom");
		if (zoomEl && Number.isFinite(viewScale())) {
			zoomEl.textContent = `${Math.round(viewScale() * 100)}%`;
		}
	};

	// 绑定工具栏 DOM 事件
	let cleanupToolbarListeners: (() => void) | null = null;
	if (toolbarEl) {
		const onPress = (e: PointerEvent) => {
			e.stopPropagation();
			setInputOwner("fieldbattle");
		};
		toolbarEl.addEventListener("pointerdown", onPress);

		const styleSel = toolbarEl.querySelector<HTMLSelectElement>(FIELD_BATTLE_DOM.style);
		const scaleInp = toolbarEl.querySelector<HTMLInputElement>(FIELD_BATTLE_DOM.scale);
		const scaleBadgeEl = toolbarEl.querySelector<HTMLElement>(".fb-scale-badge");
		const cityScaleInp = toolbarEl.querySelector<HTMLInputElement>("#field-battle-city-scale");
		const cityScaleBadgeEl = toolbarEl.querySelector<HTMLElement>("#field-battle-city-scale-val");
		const cityZoomInp = toolbarEl.querySelector<HTMLInputElement>("#field-battle-city-zoom");
		const cityLodInp = toolbarEl.querySelector<HTMLInputElement>("#field-battle-city-lod");
		const newBtn = toolbarEl.querySelector<HTMLButtonElement>(FIELD_BATTLE_DOM.newUnit);
		const delBtn = toolbarEl.querySelector<HTMLButtonElement>(FIELD_BATTLE_DOM.delete);
		const fitBtnEl = toolbarEl.querySelector<HTMLButtonElement>("#field-battle-fit");
		const undoBtnEl = toolbarEl.querySelector<HTMLButtonElement>("#field-battle-undo");
		const redoBtnEl = toolbarEl.querySelector<HTMLButtonElement>("#field-battle-redo");

		const onStyleChange = () => {
			if (!styleSel) return;
			battle.badgeStyle = styleSel.value as FieldBadgeStyle;
			renderBadges();
			ctx.onChange("style");
		};

		const onScaleInput = () => {
			if (!scaleInp) return;
			const val = Number.parseFloat(scaleInp.value) || 1;

			if (scaleBadgeEl) scaleBadgeEl.textContent = `${Math.round(val * 100)}%`;
			actions.resizeBadges(val);
		};

		const onScaleChange = () => {
			if (!scaleInp) return;

			const val = Number.parseFloat(scaleInp.value) || 1;
			battle.badgeScale = val;
			if (scaleBadgeEl) scaleBadgeEl.textContent = `${Math.round(val * 100)}%`;
			actions.resizeBadges(val);
			ctx.onChange("style"); // change 时写 battle.badgeScale 并 emit 'style'
		};

		const onNewUnitClick = () => openGarrisonCustomModal({ target: fieldBattleTarget });
		const onDeleteClick = deleteSelected;
		const onCityScaleInput = () => {
			if (!cityScaleInp) return;
			const val = Math.max(0.5, Math.min(2.4, Number.parseFloat(cityScaleInp.value) || 1));
			cityLabelScale = val;
			if (cityScaleBadgeEl) cityScaleBadgeEl.textContent = `${Math.round(val * 100)}%`;
			updateBurgScale();
		};

		const onCityZoomChange = () => {
			if (!cityZoomInp) return;
			cityLabelZoomBoost = Boolean(cityZoomInp.checked);
			updateBurgScale();
		};

		const onCityLodChange = () => {
			if (!cityLodInp) return;
			cityLabelDynamicLod = Boolean(cityLodInp.checked);
			updateBurgScale();
		};

		styleSel?.addEventListener("change", onStyleChange);
		scaleInp?.addEventListener("input", onScaleInput);
		scaleInp?.addEventListener("change", onScaleChange);
		cityScaleInp?.addEventListener("input", onCityScaleInput);
		cityZoomInp?.addEventListener("change", onCityZoomChange);
		cityLodInp?.addEventListener("change", onCityLodChange);
		newBtn?.addEventListener("click", onNewUnitClick);
		delBtn?.addEventListener("click", onDeleteClick);
		fitBtnEl?.addEventListener("click", onFitClick);
		undoBtnEl?.addEventListener("click", onUndoClick);
		redoBtnEl?.addEventListener("click", onRedoClick);

		cleanupToolbarListeners = () => {
			toolbarEl?.removeEventListener("pointerdown", onPress);
			styleSel?.removeEventListener("change", onStyleChange);
			scaleInp?.removeEventListener("input", onScaleInput);
			scaleInp?.removeEventListener("change", onScaleChange);
			cityScaleInp?.removeEventListener("input", onCityScaleInput);
			cityZoomInp?.removeEventListener("change", onCityZoomChange);
			cityLodInp?.removeEventListener("change", onCityLodChange);
			newBtn?.removeEventListener("click", onNewUnitClick);
			delBtn?.removeEventListener("click", onDeleteClick);
			fitBtnEl?.removeEventListener("click", onFitClick);
			undoBtnEl?.removeEventListener("click", onUndoClick);
			redoBtnEl?.removeEventListener("click", onRedoClick);
		};
	}

	return {
		updateSelection,
		updateZoom,
		destroy() {
			// 移除工具栏 DOM
			cleanupToolbarListeners?.();
			if (toolbarCreatedHere && toolbarEl?.parentElement) {
				toolbarEl.parentElement.removeChild(toolbarEl);
			}

			// 移除底部战术 HUD DOM
			if (hudCreatedHere && hudEl?.parentElement) {
				hudEl.parentElement.removeChild(hudEl);
			}
		},
	};
}
