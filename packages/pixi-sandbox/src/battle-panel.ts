import { Container, Graphics } from "pixi.js";
import { appStore, garrisonContainer } from "./store";
import type { BattleDeployment, BattleLine, BattlePoint } from "./battle-contract";
import {
	applyBattleEdits,
	battleHistoryAvailability,
	getBattleWorkspace,
	redoBattleEdit,
	resetBattleHistory,
	undoBattleEdit,
} from "./battle-actions";
import { BattleEditor, rotateDeployment, translateDeployment } from "./battle-editor";
import { renderBattle } from "./battle-layer";
import { initBattleOrbatEditor, type BattleOrbatEditorHandle } from "./battle-orbat-editor";
import { pointInMultiPolygon } from "./battle-geometry";
import { resolveTroopEchelon, getEchelonSymbol } from "./military-symbols";
import { isFieldBattleOwner, setInputOwner } from "./input-owner";
import { createBattlePanelView } from "./battle-panel-view";
import { applyCanvasBatch, bindBattlePanelActions, type DrawPurpose } from "./battle-panel-actions";

export function initBattlePanel(
	root: HTMLElement,
	canvas: HTMLCanvasElement,
	world: Container,
	toolbar: HTMLElement = root,
): void {
	const layer = new Container();
	layer.label = "battle-runtime";
	layer.visible = false;
	const sketch = new Graphics();
	world.addChild(layer, sketch);

	const view = createBattlePanelView(root, toolbar);
	const { entry, panel, el, select, status, battlefieldSelect, unitSelect, run, button } = view;
	let viewScale = world.scale.x;
	let drawPurpose: DrawPurpose | null = null;
	let points: BattlePoint[] = [];
	let drag: {
		pointerId: number;
		start: BattlePoint;
		rotating: boolean;
		pivot: BattlePoint;
		angle: number;
	} | null = null;
	const editor = new BattleEditor({
		getWorkspace: getBattleWorkspace,
		applyBatch: (batch) => applyCanvasBatch(batch, status),
		onRefresh: () => render(),
		onSelectionChange: (ids) => appStore.emit("selection:unit", ids.length > 0 ? ids[ids.length - 1] : null),
	});
	let orbat: BattleOrbatEditorHandle;
	const mountOrbat = (): void => {
		orbat = initBattleOrbatEditor(el("battle-orbat-mount"), {
			getWorkspace: getBattleWorkspace,
			applyBatch: (batch) => {
				applyBattleEdits(batch);
			},
			allocateUnitId: () => crypto.randomUUID(),
			allocateSourceId: () => crypto.randomUUID(),
			onSelectUnit: (unitId) => {
				editor.selectUnits(unitId === null ? [] : [unitId]);
			},
			onFocusSource: (payload) => appStore.emit("source:focus", payload),
		});
	};
	mountOrbat();

	const ensureBattleLayerActive = (mode: "battle-select" | "battle-draw" = "battle-select"): void => {
		if (panel.hidden) return;
		const needLayerSync = !layer.visible || garrisonContainer.visible;
		const needModeSync = appStore.interactionMode !== mode;
		layer.visible = true;
		garrisonContainer.visible = false;
		if (needModeSync) {
			appStore.interactionMode = mode;
			appStore.emit("tactical-mode-change", mode);
			appStore.emit("brush:changed", mode);
		}
		if (needLayerSync) render();
	};

	function setOptions(
		target: HTMLSelectElement,
		values: [string, string][],
		empty: string | null = null,
	): void {
		const previous = target.value;
		target.replaceChildren(
			...(empty === null ? [] : [new Option(empty, "")]),
			...values.map(([id, label]) => new Option(label, id)),
		);
		if ([...target.options].some((o) => o.value === previous)) target.value = previous;
	}
	function syncSelectedEchelonInfo(workspace = getBattleWorkspace()): void {
		const selectedIds = editor.getSelection();
		const infoEl = el("battle-selected-echelon-info");
		if (!infoEl) return;
		if (selectedIds.length === 1) {
			const u = workspace.garrisons.find((g) => g.id === selectedIds[0]);
			if (u) {
				const troops = u.personnel.count.state === "known" ? u.personnel.count.value : null;
				const tier = resolveTroopEchelon(troops);
				const sym = getEchelonSymbol(u.echelon.state === "known" ? u.echelon.value : undefined, troops);
				infoEl.textContent = `人数：${troops ?? "未定"} ｜ 8档区间：${tier.bracketLabel} ｜ 7档军标：[${sym}] ｜ 匹配编制：${tier.echelonName}`;
				return;
			}
		} else if (selectedIds.length > 1) {
			infoEl.textContent = `已多选 ${selectedIds.length} 个部队`;
			return;
		}
		infoEl.textContent = "未选中部队（在上方选择部队查看 8 档军标）";
	}
	function refresh(): void {
		const workspace = getBattleWorkspace();
		const validIds = new Set(workspace.garrisons.map((g) => g.id));
		for (const id of [...editor.selectedUnitIds]) {
			if (!validIds.has(id)) editor.selectedUnitIds.delete(id);
		}
		setOptions(
			battlefieldSelect,
			workspace.battle.battlefields.map((b) => [
				b.id,
				b.name.state === "known" ? b.name.value : `名称未知 (${b.id})`,
			]),
		);
		const selected = new Set(editor.getSelection());
		unitSelect.replaceChildren(
			...workspace.garrisons.map((unit) => {
				const dep = workspace.battle.deployments.find((d) => d.unitId === unit.id)!;
				const option = new Option(
					`${unit.unitName.state === "known" ? unit.unitName.value : "番号未知"}${dep.placement.state === "unknown" ? " · 未定位" : ""}`,
					unit.id,
				);
				option.selected = selected.has(unit.id);
				return option;
			}),
		);
		setOptions(
			select("battle-reserve"),
			workspace.garrisons.map((u) => [u.id, u.unitName.state === "known" ? u.unitName.value : u.id]),
			"不专属某单位",
		);
		const bf = workspace.battle.battlefields.find((b) => b.id === battlefieldSelect.value);
		setOptions(
			select("battle-feature"),
			bf ? bf.terrain.map((f) => [f.id, f.label.state === "known" ? f.label.value : f.id]) : [],
			"新建对象",
		);
		setOptions(
			select("battle-obstacle"),
			bf
				? bf.terrain
						.filter((f) => f.kind === "obstacle")
						.map((f) => [f.id, f.label.state === "known" ? f.label.value : f.id])
				: [],
			"无关联障碍",
		);
		setOptions(
			select("battle-zone"),
			bf
				? bf.terrain
						.filter((f) => f.kind === "deployment-zone")
						.map((f) => [f.id, f.label.state === "known" ? f.label.value : f.id])
				: [],
			"当前战场边界",
		);
		el("battle-scale").textContent = bf
			? bf.scale.state === "calibrated"
				? `局部已标定：${bf.scale.distanceMeters} 米；仅适用标定范围`
				: `未校准：${bf.scale.reason}`
			: "尚未创建战场";
		syncSelectedEchelonInfo(workspace);
		const history = battleHistoryAvailability();
		el<HTMLButtonElement>("battle-undo").disabled = !history.undo;
		el<HTMLButtonElement>("battle-redo").disabled = !history.redo;
		orbat.refresh();
		render();
	}
	function render(preview?: BattleDeployment[]): void {
		layer.removeChildren().forEach((child) => child.destroy({ children: true, context: true }));
		const workspace = getBattleWorkspace();
		const selected = new Set(editor.getSelection());
		for (const option of unitSelect.options) option.selected = selected.has(option.value);
		syncSelectedEchelonInfo(workspace);
		renderBattle(
			preview ? { ...workspace, battle: { ...workspace.battle, deployments: preview } } : workspace,
			layer,
			{ scale: viewScale, selectedUnitIds: editor.getSelection() },
		);
	}
	const show = (): void => {
		panel.hidden = false;
		layer.visible = true;
		garrisonContainer.visible = false;
		appStore.interactionMode = "battle-select";
		appStore.emit("tactical-mode-change", "battle-select");
		appStore.emit("brush:changed", "battle-select");
		refresh();
	};
	entry.onclick = show;
	appStore.on("battle:open", show);
	button("battle-close", () => {
		panel.hidden = true;
		layer.visible = false;
		garrisonContainer.visible = true;
		cancelDraw();
		drag = null;
		appStore.interactionMode = "pan";
		appStore.emit("tactical-mode-change", "pan");
		appStore.emit("brush:changed", "pan");
	});
	button("battle-tab-map", () => {
		el("battle-controls").hidden = false;
		el("battle-orbat-mount").hidden = true;
		el("battle-tab-map").classList.add("active");
		el("battle-tab-orbat").classList.remove("active");
		ensureBattleLayerActive("battle-select");
	});
	button("battle-tab-orbat", () => {
		el("battle-controls").hidden = true;
		el("battle-orbat-mount").hidden = false;
		el("battle-tab-orbat").classList.add("active");
		el("battle-tab-map").classList.remove("active");
		orbat.refresh();
	});

	battlefieldSelect.addEventListener("change", () => {
		ensureBattleLayerActive("battle-select");
		refresh();
	});
	unitSelect.addEventListener("change", () => {
		ensureBattleLayerActive("battle-select");
		const ids = [...unitSelect.selectedOptions].map((o) => o.value);
		editor.selectUnits(ids);
		orbat.selectUnit(ids.length === 1 ? ids[0] : (ids[ids.length - 1] ?? null));
	});

	const startDraw = (purpose: DrawPurpose): void => {
		drawPurpose = purpose;
		points = [];
		drag = null;
		sketch.clear();
		ensureBattleLayerActive("battle-draw");
		el("battle-draw-controls").hidden = false;
		el("battle-draw-help").textContent = "在地图依次点击顶点，然后点“完成绘制”；取消不会修改地图。";
		status.textContent = "正在绘制；中键/右键可漫游地图";
	};

	const cancelDraw = (): void => {
		if (drawPurpose !== null) appStore.interactionMode = panel.hidden ? "pan" : "battle-select";
		points = [];
		drawPurpose = null;
		sketch.clear();
		el("battle-draw-controls").hidden = true;
	};

	bindBattlePanelActions({
		view,
		editor,
		refresh,
		ensureBattleLayerActive,
		startDraw,
		cancelDraw,
		getDrawing: () => ({ purpose: drawPurpose, points }),
	});

	const mapPoint = (event: PointerEvent): BattlePoint => {
		const rect = canvas.getBoundingClientRect();
		return appStore.toMapCoords(event.clientX - rect.left, event.clientY - rect.top);
	};
	const distanceToSegment = (p: BattlePoint, a: BattlePoint, b: BattlePoint): number => {
		const dx = b[0] - a[0];
		const dy = b[1] - a[1];
		const lengthSquared = dx * dx + dy * dy;
		if (lengthSquared === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
		const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared));
		return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
	};
	const distanceToLine = (p: BattlePoint, line: BattleLine): number => {
		let minimum = Infinity;
		for (let i = 1; i < line.length; i++) {
			minimum = Math.min(minimum, distanceToSegment(p, line[i - 1], line[i]));
		}
		return minimum;
	};
	const rotationDelta = (p: BattlePoint): number => {
		if (drag === null) return 0;
		const raw = ((Math.atan2(p[1] - drag.pivot[1], p[0] - drag.pivot[0]) - drag.angle) * 180) / Math.PI;
		return ((((raw + 180) % 360) + 360) % 360) - 180;
	};
	canvas.addEventListener(
		"pointerdown",
		(event) => {
			if (
				panel.hidden ||
				event.button !== 0 ||
				!["battle-select", "battle-draw"].includes(appStore.interactionMode)
			)
				return;
			setInputOwner("map");
			event.stopImmediatePropagation();
			event.preventDefault();
			run(() => {
				const p = mapPoint(event);
				if (drawPurpose !== null) {
					points.push(p);
					sketch.clear().setStrokeStyle({ width: 2 / viewScale, color: 0xfbbf24 });
					sketch.moveTo(points[0][0], points[0][1]);
					for (const vertex of points) sketch.lineTo(vertex[0], vertex[1]);
					sketch.stroke();
					for (const vertex of points) sketch.circle(vertex[0], vertex[1], 3 / viewScale).fill(0xfbbf24);
					status.textContent = `已选 ${points.length} 个地图点；完成绘制后提交`;
					return;
				}
				const deployments = appStore.battle.deployments;
				const ranked = deployments
					.flatMap((dep) =>
						dep.placement.state === "known"
							? [
									{
										dep,
										distance: Math.hypot(
											dep.placement.value.anchor[0] - p[0],
											dep.placement.value.anchor[1] - p[1],
										),
									},
								]
							: [],
					)
					.sort((a, b) => a.distance - b.distance);
				const near = ranked.find((item) => item.distance <= 45 / viewScale);
				const hit = near
					? near.dep
					: [...deployments].reverse().find((dep) => {
							if (dep.placement.state !== "known") return false;
							const shape = dep.placement.value.shape;
							if (shape.kind === "area") return pointInMultiPolygon(p, shape.area);
							if (shape.kind === "frontage") return distanceToLine(p, shape.line) <= 8 / viewScale;
							return false;
						});
				if (!hit) {
					editor.clearSelection();
					orbat.selectUnit(null);
					refresh();
					return;
				}
				if (event.shiftKey) {
					if (editor.selectedUnitIds.has(hit.unitId)) {
						editor.selectUnits(editor.getSelection().filter((id) => id !== hit.unitId));
					} else {
						editor.selectUnits([hit.unitId], true);
					}
				} else if (!editor.selectedUnitIds.has(hit.unitId)) {
					editor.selectUnits([hit.unitId]);
				}
				const selection = editor.getSelection();
				orbat.selectUnit(selection.includes(hit.unitId) ? hit.unitId : (selection[0] ?? null));
				const anchors = deployments.flatMap((dep) =>
					selection.includes(dep.unitId) && dep.placement.state === "known"
						? [dep.placement.value.anchor]
						: [],
				);
				if (anchors.length === 0) {
					drag = null;
					refresh();
					return;
				}
				const sum = anchors.reduce<BattlePoint>(
					(total, point) => [total[0] + point[0], total[1] + point[1]],
					[0, 0],
				);
				const pivot: BattlePoint = [sum[0] / anchors.length, sum[1] / anchors.length];
				drag = {
					pointerId: event.pointerId,
					start: p,
					rotating: event.altKey,
					pivot,
					angle: Math.atan2(p[1] - pivot[1], p[0] - pivot[0]),
				};
				canvas.setPointerCapture(event.pointerId);
				refresh();
			});
		},
		true,
	);
	canvas.addEventListener("pointermove", (event) => {
		if (drag === null || event.pointerId !== drag.pointerId) return;
		const p = mapPoint(event);
		const delta: BattlePoint = [p[0] - drag.start[0], p[1] - drag.start[1]];
		const rotation = rotationDelta(p);
		render(
			appStore.battle.deployments.map((dep) =>
				editor.selectedUnitIds.has(dep.unitId)
					? drag!.rotating
						? rotateDeployment(dep, rotation, drag!.pivot)
						: translateDeployment(dep, delta)
					: dep,
			),
		);
	});
	canvas.addEventListener("pointerup", (event) => {
		if (drag === null || event.pointerId !== drag.pointerId) return;
		const p = mapPoint(event);
		const delta: BattlePoint = [p[0] - drag.start[0], p[1] - drag.start[1]];
		const rotation = rotationDelta(p);
		const rotating = drag.rotating;
		drag = null;
		run(() => {
			if (rotating) editor.commitRotation(rotation);
			else editor.commitDrag(delta);
			render();
		});
	});
	canvas.addEventListener("pointercancel", () => {
		drag = null;
		render();
	});
	window.addEventListener(
		"keydown",
		(event) => {
			if (isFieldBattleOwner()) return;
			if (
				panel.hidden ||
				!(event.ctrlKey || event.metaKey) ||
				event.key.toLowerCase() !== "z" ||
				["INPUT", "TEXTAREA", "SELECT"].includes((event.target as HTMLElement).tagName)
			)
				return;
			event.preventDefault();
			event.stopImmediatePropagation();
			run(() => {
				ensureBattleLayerActive("battle-select");
				if (event.shiftKey) redoBattleEdit();
				else undoBattleEdit();
			});
		},
		true,
	);
	const handleExternalToolSwitch = (): void => {
		const mode = appStore.interactionMode;
		if (mode === "battle-select" || mode === "battle-draw") return;
		if (drawPurpose !== null || points.length > 0) {
			points = [];
			drawPurpose = null;
			sketch.clear();
			el("battle-draw-controls").hidden = true;
		}
		drag = null;
		if (layer.visible) layer.visible = false;
		if (!garrisonContainer.visible) garrisonContainer.visible = true;
	};
	appStore.on("tactical-mode-change", handleExternalToolSwitch);
	appStore.on("brush:changed", handleExternalToolSwitch);
	appStore.on("battle:changed", refresh);
	appStore.on("viewport:zoom", (scale) => {
		viewScale = scale;
		if (!panel.hidden) render();
	});
	appStore.on("map:loaded", () => {
		drag = null;
		cancelDraw();
		editor.clearSelection();
		resetBattleHistory();
		orbat.destroy();
		mountOrbat();
		layer.visible = !panel.hidden;
		garrisonContainer.visible = panel.hidden;
		appStore.interactionMode = panel.hidden ? "pan" : "battle-select";
		refresh();
	});
	appStore.on("map:cleared", () => {
		drag = null;
		cancelDraw();
		editor.clearSelection();
		resetBattleHistory();
		panel.hidden = true;
		layer.visible = false;
		garrisonContainer.visible = true;
		orbat.destroy();
		mountOrbat();
		refresh();
	});
	appStore.on("theater:leaving", () => {
		drag = null;
		cancelDraw();
		render();
	});
	refresh();
}
