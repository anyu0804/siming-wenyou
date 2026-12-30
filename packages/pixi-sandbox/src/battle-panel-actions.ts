import { appStore } from "./store";
import type { BattleEditor } from "./battle-editor";
import type { BattlePanelView } from "./battle-panel-view";
import { applyBattleEdits, getBattleWorkspace, undoBattleEdit, redoBattleEdit } from "./battle-actions";
import { knownField, unknownField } from "./battle-contract";
import type {
	BattleEditBatch,
	BattleEdit,
	BattleEvidence,
	BattleLine,
	BattleMultiPolygon,
	BattlePoint,
	Battlefield,
	BattleTerrainFeature,
} from "./battle-contract";
import { calculateBattleDeployment } from "./battle-deployment";
import { normalizeRing } from "./battle-geometry";
import {
	addTerrainFeature,
	updateTerrainFeature,
	removeTerrainFeature,
	setBattlefieldScale,
	setBattlefieldBoundary,
} from "./battle-terrain-editor";
import { exportBattlePng } from "./battle-export";
import { resolveTroopEchelon } from "./military-symbols";
import { openGarrisonCustomModal } from "./garrison-panel";
import { createMapUnitEditTarget } from "./map-unit-edit-target";
import { syntheticWorkspace } from "../work-packages/BATTLE-1/P0/samples/river-valley";

export type DrawPurpose = "boundary" | "terrain" | "front" | "placement" | "calibration";

interface BattleControls {
	view: BattlePanelView;
	editor: BattleEditor;
	refresh: () => void;
	ensureBattleLayerActive: (mode: "battle-draw" | "battle-select") => void;
	startDraw: (purpose: DrawPurpose) => void;
	cancelDraw: () => void;
	getDrawing: () => { purpose: DrawPurpose | null; points: BattlePoint[] };
}

/** 拖动/旋转确实来自手工操作；仅替换被改位置/朝向的依据，不冒称原文精确坐标。 */
export function applyCanvasBatch(batch: BattleEditBatch, status: HTMLElement): void {
	const source = {
		id: crypto.randomUUID(),
		kind: "manual" as const,
		title: batch.label,
		text: `用户在画布手工设置：${batch.label}；位置来自本次操作，不代表原文精确定位。`,
		locator: "战役画布",
	};
	const evidence: BattleEvidence[] = [
		{ sourceId: source.id, basis: "assumption", excerpt: source.text, note: batch.label },
	];
	const edits = batch.edits.map((edit) => {
		if (edit.kind !== "set-deployment") return edit;
		const deployment = structuredClone(edit.deployment);
		const previous = appStore.battle.deployments.find((d) => d.unitId === deployment.unitId)!;
		deployment.assertion = "plan";
		if (deployment.placement.state === "known") deployment.placement.evidence = evidence;
		if (
			deployment.facingDegrees.state === "known" &&
			previous.facingDegrees.state === "known" &&
			deployment.facingDegrees.value !== previous.facingDegrees.value
		)
			deployment.facingDegrees.evidence = evidence;
		return { kind: "set-deployment" as const, deployment };
	});
	applyBattleEdits({ ...batch, edits: [{ kind: "upsert-source", source }, ...edits] });
	status.textContent = `已提交：${batch.label}；位置依据已标为本次手工操作，可撤销`;
}

export function bindBattlePanelActions({
	view,
	editor,
	refresh,
	ensureBattleLayerActive,
	startDraw,
	cancelDraw,
	getDrawing,
}: BattleControls) {
	const { input, select, status, battlefieldSelect, button, numeric } = view;
	let newBattlefield = false;
	const chosenBattlefield = (): Battlefield => {
		const bf = appStore.battle.battlefields.find((b) => b.id === battlefieldSelect.value);
		if (!bf) throw new Error("请先选择或绘制战场");
		return bf;
	};

	const commit = (label: string, build: (evidence: BattleEvidence[]) => BattleEdit[]): void => {
		const note = input("battle-note").value.trim();
		if (note === "") throw new Error("请填写本次设置的来源或假设说明");
		const source = {
			id: crypto.randomUUID(),
			kind: "manual" as const,
			title: label,
			text: note,
			locator: "战役制图",
		};
		const evidence: BattleEvidence[] = [
			{
				sourceId: source.id,
				basis: select("battle-basis").value as BattleEvidence["basis"],
				excerpt: note,
				note: label,
			},
		];
		ensureBattleLayerActive(getDrawing().purpose !== null ? "battle-draw" : "battle-select");
		applyBattleEdits({
			label,
			origin: "manual",
			candidateItemIds: [],
			edits: [{ kind: "upsert-source", source }, ...build(evidence)],
		});
		status.textContent = `已提交：${label}；可撤销`;
	};

	button("battle-undo", () => {
		ensureBattleLayerActive("battle-select");
		undoBattleEdit();
	});
	button("battle-redo", () => {
		ensureBattleLayerActive("battle-select");
		redoBattleEdit();
	});
	button("battle-export", async () => {
		const bf = chosenBattlefield();
		const blob = await exportBattlePng(getBattleWorkspace(), bf.id);
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement("a");
		anchor.href = url;
		anchor.download = `${bf.name.state === "known" ? bf.name.value : bf.id}.png`;
		anchor.click();
		window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
		status.textContent = "战场 PNG 已导出，包含尺度状态和假设说明";
	});

	button("battle-rotate-left", () => {
		ensureBattleLayerActive("battle-select");
		editor.commitRotation(-15);
	});
	button("battle-rotate-right", () => {
		ensureBattleLayerActive("battle-select");
		editor.commitRotation(15);
	});
	button("battle-auto-echelon", () => {
		const selectedIds = editor.getSelection();
		if (selectedIds.length === 0) throw new Error("请先在列表中选择部队");
		const workspace = getBattleWorkspace();
		const source = {
			id: crypto.randomUUID(),
			kind: "manual" as const,
			title: "按人数匹配编制",
			text: "玩家按已知人数匹配编制",
			locator: "战役面板",
		};
		const edits: BattleEdit[] = [{ kind: "upsert-source", source }];
		let matchedCount = 0;
		for (const id of selectedIds) {
			const u = workspace.garrisons.find((g) => g.id === id);
			if (!u) continue;
			if (u.personnel.count.state === "unknown") throw new Error("人数未知，请先填写人数再匹配编制");
			matchedCount++;
			const troops = u.personnel.count.state === "known" ? u.personnel.count.value : null;
			const tier = resolveTroopEchelon(troops);
			const updated = structuredClone(u);
			updated.echelon = {
				state: "known",
				value: tier.echelonName,
				evidence: [
					{
						sourceId: source.id,
						basis: "assumption",
						excerpt: `按人数 (${troops}) 自动匹配 7 档编制为 ${tier.echelonName}`,
						note: `7档军标自动匹配 [${tier.symbol}]`,
					},
				],
			};
			edits.push({ kind: "upsert-unit", unit: updated });
		}
		if (matchedCount === 0) throw new Error("所选部队已不存在，请重新选择");
		const label = `按人数自动匹配 ${matchedCount} 个部队编制`;
		ensureBattleLayerActive("battle-select");
		applyBattleEdits({ label, origin: "manual", candidateItemIds: [], edits });
		status.textContent = `已自动匹配编制：${label}`;
		refresh();
	});
	button("battle-open-custom-badge", () => {
		const selectedIds = editor.getSelection();
		openGarrisonCustomModal({
			target: createMapUnitEditTarget(),
			unitId: selectedIds[0],
			onSaved: () => {
				ensureBattleLayerActive("battle-select");
				refresh();
			},
		});
	});

	button("battlefield-create", () => {
		newBattlefield = true;
		startDraw("boundary");
	});
	button("battlefield-redraw", () => {
		chosenBattlefield();
		newBattlefield = false;
		startDraw("boundary");
	});
	button("battle-feature-draw", () => {
		chosenBattlefield();
		startDraw("terrain");
	});
	button("battle-calibrate", () => {
		chosenBattlefield();
		numeric("battle-distance");
		startDraw("calibration");
	});
	button("battle-place", () => {
		if (editor.getSelection().length !== 1) throw new Error("点击定位请只选择一个部队");
		chosenBattlefield();
		startDraw("placement");
	});
	button("battle-deploy", () => {
		chosenBattlefield();
		if (editor.getSelection().length === 0) throw new Error("请先选择布阵部队");
		startDraw("front");
	});
	button("battle-uncalibrate", () =>
		commit("取消距离标定", (evidence) => [
			{
				kind: "upsert-battlefield",
				battlefield: setBattlefieldScale(chosenBattlefield(), {
					state: "uncalibrated",
					reason: evidence[0].excerpt,
				}),
			},
		]),
	);
	button("battle-feature-remove", () => {
		const id = select("battle-feature").value;
		if (id === "") throw new Error("请选中要删除的地形");
		commit("删除地形", () => [
			{ kind: "upsert-battlefield", battlefield: removeTerrainFeature(chosenBattlefield(), id) },
		]);
	});

	button("battle-draw-cancel", () => {
		cancelDraw();
		status.textContent = "已取消绘制";
	});
	button("battle-draw-finish", () => {
		const { purpose, points } = getDrawing();
		if (purpose === null) throw new Error("没有正在绘制的对象");

		const polygon = (): BattleMultiPolygon => {
			if (points.length < 3) throw new Error("区域至少需要三个顶点");
			const ring: BattleMultiPolygon[0][0] = [points[0], points[1], points[2], [...points[0]]];
			ring.splice(3, 0, ...points.slice(3));
			return [[normalizeRing(ring)]];
		};
		const drawnLine = (): BattleLine => {
			if (points.length < 2) throw new Error("线至少需要两个不同点");
			return [...points] as BattleLine;
		};

		commit("战役地图手工编辑", (evidence) => {
			const assertion = select("battle-assertion").value as "plan" | "reported";
			if (purpose === "boundary") {
				const boundary = knownField(polygon(), evidence);
				if (!newBattlefield)
					return [
						{
							kind: "upsert-battlefield",
							battlefield: setBattlefieldBoundary(chosenBattlefield(), boundary),
						},
					];
				const name = input("battlefield-name").value.trim();
				if (name === "") throw new Error("请填写战场名称");
				const battlefield: Battlefield = {
					id: crypto.randomUUID(),
					mapId: appStore.mapId,
					assertion,
					name: knownField(name, evidence),
					boundary,
					scale: { state: "uncalibrated", reason: "尚未提供局部尺度资料" },
					terrain: [],
				};
				return [{ kind: "upsert-battlefield", battlefield }];
			}
			const battlefield = chosenBattlefield();
			if (purpose === "calibration") {
				if (points.length !== 2) throw new Error("标定需要且只需要两个点");
				if (battlefield.boundary.state === "unknown") throw new Error("战场范围未知，不能确定尺度适用范围");
				return [
					{
						kind: "upsert-battlefield",
						battlefield: setBattlefieldScale(battlefield, {
							state: "calibrated",
							referenceSegment: [points[0], points[1]],
							distanceMeters: numeric("battle-distance"),
							appliesWithin: battlefield.boundary.value,
							evidence,
						}),
					},
				];
			}
			if (purpose === "placement") {
				if (points.length !== 1) throw new Error("点定位只需要一个地图点");
				const id = editor.getSelection()[0];
				const deployment = appStore.battle.deployments.find((d) => d.unitId === id)!;
				return [
					{
						kind: "set-deployment",
						deployment: {
							...deployment,
							assertion,
							battlefieldId: knownField(battlefield.id, evidence),
							placement: knownField({ anchor: points[0], shape: { kind: "point" } }, evidence),
						},
					},
				];
			}
			if (purpose === "terrain") {
				const label = input("battle-feature-name").value.trim();
				if (label === "") throw new Error("请填写地形名称");
				const selectedFeatureId = select("battle-feature").value;
				const id = selectedFeatureId === "" ? crypto.randomUUID() : selectedFeatureId;
				const base = { id, assertion, label: knownField(label, evidence) };
				const kind = select("battle-feature-kind").value;
				let feature: BattleTerrainFeature;
				if (kind === "obstacle" || kind === "deployment-zone")
					feature = { ...base, kind, area: knownField(polygon(), evidence) };
				else if (kind === "passage-line")
					feature = { ...base, kind, line: knownField(drawnLine(), evidence) };
				else {
					if (points.length !== 1) throw new Error("通行口只需要一个地图点");
					const width = input("battle-passage-width").value.trim();
					const obstacleId = select("battle-obstacle").value;
					feature = {
						...base,
						kind: "passage",
						passageKind: kind as "bridge" | "ford" | "pass",
						point: knownField(points[0], evidence),
						obstacleIds: obstacleId === "" ? [] : [obstacleId],
						widthMapUnits:
							width === ""
								? unknownField("未提供通行口宽度", evidence)
								: knownField(numeric("battle-passage-width"), evidence),
					};
				}
				return [
					{
						kind: "upsert-battlefield",
						battlefield:
							select("battle-feature").value === ""
								? addTerrainFeature(battlefield, feature)
								: updateTerrainFeature(battlefield, feature),
					},
				];
			}
			const zoneId = select("battle-zone").value;
			const feature = battlefield.terrain.find((f) => f.id === zoneId && f.kind === "deployment-zone");
			const allowed =
				zoneId === ""
					? battlefield.boundary
					: (feature as Extract<BattleTerrainFeature, { kind: "deployment-zone" }>).area;
			if (allowed.state === "unknown") throw new Error("允许部署区未知，请先补充范围");
			const lineOrder = numeric("battle-line");
			const result = calculateBattleDeployment(getBattleWorkspace(), {
				battlefieldId: battlefield.id,
				assertion,
				facingDegrees: numeric("battle-facing", false),
				deploymentArea: allowed.value,
				lines: [{ order: lineOrder, front: drawnLine() }],
				allocations: editor
					.getSelection()
					.map((unitId) => ({
						unitId,
						lineOrder,
						frontageMapUnits: numeric("battle-frontage"),
						depthMapUnits: numeric("battle-depth"),
						role: select("battle-role").value as "line" | "reserve",
						reserveForUnitId: select("battle-reserve").value === "" ? null : select("battle-reserve").value,
					})),
				evidence,
			});
			if (result.outcome === "conflict")
				throw new Error(result.issues.map((issue) => `${issue.code}：${issue.message}`).join("\n"));
			return result.deployments.map((deployment) => ({ kind: "set-deployment", deployment }));
		});
		cancelDraw();
	});
	button("battle-demo", () => {
		const map = appStore.mapData;
		if (!map) throw new Error("请先导入地图，再添加示例演示");
		if (
			!window.confirm("将合成 3 师 9 团演示添加到当前图幅，保留已有部队。全部是演示假设，可一次撤销。继续？")
		)
			return;
		// 合成样例的固定坐标最远到 (950, 700)，按内容外扩 50px 设门槛
		if (map.width < 1000 || map.height < 750)
			throw new Error("此演示需要至少 1000×750 图幅；当前地图过小，请先手工绘制战场");
		const sample = structuredClone(syntheticWorkspace);
		const suffix = crypto.randomUUID();
		const unitIds = new Map(sample.garrisons.map((u) => [u.id, `${u.id}:${suffix}`]));
		const sourceIds = new Map(sample.battle.sources.map((s) => [s.id, `${s.id}:${suffix}`]));
		const battlefieldIds = new Map(sample.battle.battlefields.map((b) => [b.id, `${b.id}:${suffix}`]));
		const rewriteEvidence = (value: any): void => {
			if (Array.isArray(value)) {
				value.forEach(rewriteEvidence);
				return;
			}
			if (value !== null && typeof value === "object") {
				// 样例的 evidence 数组被多个字段共享；只映射原 ID，避免二次遍历把已映射值变成 undefined。
				if (typeof value.sourceId === "string" && sourceIds.has(value.sourceId))
					value.sourceId = sourceIds.get(value.sourceId)!;
				Object.values(value).forEach(rewriteEvidence);
			}
		};
		rewriteEvidence(sample);
		// structuredClone 保留了样例中部署字段的共享引用；重复映射时保持已替换值，避免二次查表得到 undefined。
		const remapped = (ids: Map<string, string>, value: string): string => ids.get(value) ?? value;
		for (const source of sample.battle.sources) source.id = remapped(sourceIds, source.id);
		for (const unit of sample.garrisons) {
			unit.id = remapped(unitIds, unit.id);
			if (unit.parentUnitId.state === "known" && unit.parentUnitId.value !== null)
				unit.parentUnitId.value = remapped(unitIds, unit.parentUnitId.value);
		}
		for (const bf of sample.battle.battlefields) {
			bf.id = remapped(battlefieldIds, bf.id);
			bf.mapId = appStore.mapId;
		}
		for (const dep of sample.battle.deployments) {
			dep.unitId = remapped(unitIds, dep.unitId);
			if (dep.battlefieldId.state === "known" && dep.battlefieldId.value !== null)
				dep.battlefieldId.value = remapped(battlefieldIds, dep.battlefieldId.value);
			if (dep.reserveForUnitId.state === "known" && dep.reserveForUnitId.value !== null)
				dep.reserveForUnitId.value = remapped(unitIds, dep.reserveForUnitId.value);
		}
		ensureBattleLayerActive("battle-select");
		applyBattleEdits({
			label: "添加合成河谷演示（非世界事实）",
			origin: "manual",
			candidateItemIds: [],
			edits: [
				...sample.battle.sources.map((source) => ({ kind: "upsert-source" as const, source })),
				...sample.garrisons.map((unit) => ({ kind: "upsert-unit" as const, unit })),
				...sample.battle.battlefields.map((battlefield) => ({
					kind: "upsert-battlefield" as const,
					battlefield,
				})),
				...sample.battle.deployments.map((deployment) => ({ kind: "set-deployment" as const, deployment })),
			],
		});
		status.textContent = "已添加合成演示：不是世界事实；三师已知至少 8600 人，第九团人数/位置未知。";
	});
}
