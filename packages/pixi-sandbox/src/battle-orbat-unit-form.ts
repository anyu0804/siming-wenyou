import {
	knownField,
	unknownField,
	type BattleEdit,
	type BattleEvidence,
	type BattleField,
	type BattleSource,
	type BattleUnit,
	type BattleWorkspace,
	type CustomBadgeConfig,
} from "./battle-contract";
import { createUnplacedBattleDeployment, summarizeBattlePersonnel } from "./battle-orbat";
import type { BattleOrbatEditorOptions } from "./battle-orbat-editor";
import {
	assertionLabel,
	button,
	createPlainField,
	createUnitFields,
	describeChanges,
	el,
	scopeLabel,
	unitNameText,
	validateDrafts,
} from "./battle-orbat-fields";

interface FormContext {
	detailEl: HTMLElement;
	workspace: BattleWorkspace;
	options: BattleOrbatEditorOptions;
	stageEdit: (edit: BattleEdit) => void;
	setNotice: (message: string) => void;
}

function sourceEvidence(source: BattleSource, note: string): BattleEvidence {
	return {
		sourceId: source.id,
		basis: "quoted",
		excerpt: source.text,
		note,
	};
}

function withKnown<T>(old: BattleField<T>, value: T, evidence: BattleEvidence): BattleField<T> {
	if (old.state === "known" && old.value === value) return old;
	return knownField(value, [evidence]);
}

function withUnknown<T>(old: BattleField<T>, reason: string, evidence: BattleEvidence): BattleField<T> {
	if (old.state === "unknown" && old.reason === reason) return old;
	return unknownField(reason, [evidence]);
}

function evidenceLabel(basis: BattleEvidence["basis"]): string {
	if (basis === "quoted") return "引用";
	if (basis === "assumption") return "假设";
	return "推断";
}

function sourceKindLabel(kind: BattleSource["kind"]): string {
	if (kind === "reference") return "文献";
	if (kind === "manual") return "手工";
	if (kind === "ai") return "AI";
	return "旧数据";
}

function renderEvidence(
	container: HTMLElement,
	unit: BattleUnit,
	sources: BattleSource[],
	options: BattleOrbatEditorOptions,
): void {
	const doc = container.ownerDocument;
	const sourceById = new Map(sources.map((source) => [source.id, source]));
	const fields: [string, BattleField<unknown>][] = [
		["名称", unit.unitName],
		["上级", unit.parentUnitId],
		["层级", unit.echelon],
		["兵种", unit.branch],
		["阵营", unit.side],
		["人数", unit.personnel.count],
		["下属完整性", unit.childrenCompleteness],
		["行政归属", unit.provinceId],
		["部队状态", unit.status],
	];
	const details = el(doc, "details", "bob-evidence");
	details.append(el(doc, "summary", undefined, `字段来源（${fields.length} 项）`));
	for (const [label, field] of fields) {
		const row = el(doc, "div", "bob-evidence-row");
		const stateText = field.state === "known" ? "已知" : `未知：${field.reason}`;
		row.append(el(doc, "div", "bob-evidence-label", `${label} · ${stateText}`));
		if (field.evidence.length === 0) {
			row.append(el(doc, "div", "bob-evidence-body", "没有来源记录"));
		}
		for (const evidence of field.evidence) {
			const source = sourceById.get(evidence.sourceId);
			const sourceText = source
				? `${source.title}（${sourceKindLabel(source.kind)}）`
				: `来源 ${evidence.sourceId}（未在本战区 sources 中找到）`;
			const body = el(doc, "div", "bob-evidence-body");
			body.textContent = `${sourceText} · ${evidenceLabel(evidence.basis)} · “${evidence.excerpt}”${evidence.note ? ` · ${evidence.note}` : ""}`;
			if (source?.locator && source.locator.trim() && options.onFocusSource) {
				const locator = source.locator.trim();
				const jump = button(doc, "定位原文", "bob-btn bob-btn-ghost");
				jump.style.marginLeft = "6px";
				jump.addEventListener("click", () => {
					options.onFocusSource?.({
						sourceId: locator,
						...(evidence.excerpt ? { highlightQuote: evidence.excerpt } : {}),
					});
				});
				body.append(jump);
			}
			row.append(body);
		}
		details.append(row);
	}
	container.append(details);
}

const normalizeBadge = (b?: CustomBadgeConfig) => ({
	culture: b?.culture ?? "universal",
	requirementTag: b?.requirementTag?.trim() || undefined,
	customGlyph: b?.customGlyph?.trim() || undefined,
	customIconDataUrl: b?.customIconDataUrl?.trim() || undefined,
	textColor: (b?.textColor?.trim() || "#f8fafc").toLowerCase(),
});

export function renderUnitDetail(
	{ detailEl, workspace, options, stageEdit, setNotice }: FormContext,
	unit: BattleUnit,
	mergedUnits: BattleUnit[],
	isCycle: boolean,
	renderStaged: () => void,
): void {
	const doc = detailEl.ownerDocument;
	detailEl.replaceChildren();
	const head = el(doc, "div", "bob-detail-head");
	const titleWrap = el(doc, "div");
	titleWrap.append(el(doc, "div", "bob-detail-title", unitNameText(unit)));
	titleWrap.append(
		el(
			doc,
			"div",
			"bob-detail-sub",
			`${unit.id} · ${assertionLabel(unit.assertion)} · ${scopeLabel(unit.personnel.scope)}`,
		),
	);
	head.append(titleWrap);
	detailEl.append(head);

	if (isCycle) {
		detailEl.append(
			el(
				doc,
				"div",
				"bob-summary",
				"编制环引用：该单位与上级无法构成有效树，兵力汇总不作为可用结果；请先修正上级关系。",
			),
		);
	} else {
		const summary = summarizeBattlePersonnel(workspace.garrisons, [unit.id]);
		const totalText =
			summary.total.state === "known"
				? `总人数 ${summary.total.value.toLocaleString("zh-CN")}`
				: `总数未知（已知至少 ${summary.knownMinimum.toLocaleString("zh-CN")}）`;
		const parts = [
			totalText,
			`计入 ${summary.countedUnitIds.length}`,
			`未解 ${summary.unresolvedUnitIds.length}`,
		];
		if (summary.excludedUnitIds.length > 0) parts.push(`上级口径覆盖 ${summary.excludedUnitIds.length}`);
		detailEl.append(el(doc, "div", "bob-summary", parts.join(" · ")));
	}

	const { form, scopeSelect, readDrafts, appendBadgeFields } = createUnitFields(doc, mergedUnits, unit);
	const readBadge = appendBadgeFields();
	const actions = el(doc, "div", "bob-actions");
	const saveButton = button(doc, "加入待提交");
	const deleteButton = button(doc, "删除单位", "bob-btn bob-btn-danger");
	actions.append(saveButton, deleteButton);
	form.append(actions);

	saveButton.addEventListener("click", () => {
		if (!form.reportValidity()) return;
		const drafts = readDrafts();
		if (!drafts.parent.unknown && drafts.parent.value === "") {
			setNotice("请选择上级，或勾选“未知”。");
			return;
		}
		const draftErr = validateDrafts(drafts);
		if (draftErr) {
			setNotice(draftErr);
			return;
		}
		const nextScope = scopeSelect.value as BattleUnit["personnel"]["scope"];
		const changes = describeChanges(unit, drafts);
		const badge = readBadge();
		if (JSON.stringify(normalizeBadge(badge)) !== JSON.stringify(normalizeBadge(unit.customBadge))) {
			changes.push("兵牌文化/需求");
		}
		if (unit.personnel.scope !== nextScope) {
			changes.push(`人数口径=${scopeLabel(nextScope)}`);
		}
		if (changes.length === 0) {
			setNotice("没有改动，未加入待提交。");
			return;
		}

		const source: BattleSource = {
			id: options.allocateSourceId(),
			kind: "manual",
			title: "编制手工编辑",
			text: `单位 ${unit.id}：${changes.join("；")}`,
			locator: "编制编辑器",
		};
		const evidence = sourceEvidence(source, "用户在编制编辑器中提交的修改");
		const next: BattleUnit = {
			...unit,
			customBadge: badge,
			assertion: drafts.assertion,
			unitName: drafts.name.unknown
				? withUnknown(unit.unitName, drafts.name.reason, evidence)
				: withKnown(unit.unitName, drafts.name.value, evidence),
			parentUnitId: drafts.parent.unknown
				? withUnknown(unit.parentUnitId, drafts.parent.reason, evidence)
				: withKnown(unit.parentUnitId, drafts.parent.value, evidence),
			echelon: drafts.echelon.unknown
				? withUnknown(unit.echelon, drafts.echelon.reason, evidence)
				: withKnown(unit.echelon, drafts.echelon.value, evidence),
			branch: drafts.branch.unknown
				? withUnknown(unit.branch, drafts.branch.reason, evidence)
				: withKnown(unit.branch, drafts.branch.value, evidence),
			side: drafts.side.unknown
				? withUnknown(unit.side, drafts.side.reason, evidence)
				: withKnown(unit.side, drafts.side.value, evidence),
			childrenCompleteness: drafts.completeness.unknown
				? withUnknown(unit.childrenCompleteness, drafts.completeness.reason, evidence)
				: withKnown(unit.childrenCompleteness, drafts.completeness.value as "complete" | "partial", evidence),
			personnel: {
				scope: nextScope,
				count: drafts.count.unknown
					? withUnknown(unit.personnel.count, drafts.count.reason, evidence)
					: withKnown(unit.personnel.count, drafts.count.value, evidence),
			},
		};
		stageEdit({ kind: "upsert-source", source });
		stageEdit({ kind: "upsert-unit", unit: next });
		setNotice(`已加入待提交：${unit.id}`);
		renderStaged();
	});

	deleteButton.addEventListener("click", () => {
		const children = workspace.garrisons.filter(
			(item) => item.parentUnitId.state === "known" && item.parentUnitId.value === unit.id,
		);
		const reserveRefs = workspace.battle.deployments.filter(
			(item) =>
				item.unitId !== unit.id &&
				item.reserveForUnitId.state === "known" &&
				item.reserveForUnitId.value === unit.id,
		);
		if (children.length > 0 || reserveRefs.length > 0) {
			const parts: string[] = [];
			if (children.length > 0) parts.push(`下级 ${children.map((item) => item.id).join("、")}`);
			if (reserveRefs.length > 0)
				parts.push(`被部署引用 ${reserveRefs.map((item) => item.unitId).join("、")}`);
			setNotice(`不能删除：请先处理${parts.join("；")}。`);
			return;
		}
		const view = doc.defaultView!;
		if (!view.confirm(`确认删除单位 ${unit.id}（${unitNameText(unit)}）？`)) return;
		stageEdit({ kind: "remove-unit", unitId: unit.id });
		setNotice(`已加入待提交：删除 ${unit.id}`);
		renderStaged();
	});

	detailEl.append(form);
	renderEvidence(detailEl, unit, workspace.battle.sources, options);
}

export function renderCreateForm(
	{ detailEl, workspace, options, stageEdit, setNotice }: FormContext,
	isStaged: (id: string) => boolean,
	finish: (created: boolean) => void,
): void {
	const doc = detailEl.ownerDocument;
	detailEl.replaceChildren();
	const head = el(doc, "div", "bob-detail-head");
	const titleWrap = el(doc, "div");
	titleWrap.append(el(doc, "div", "bob-detail-title", "新建单位"));
	titleWrap.append(
		el(doc, "div", "bob-detail-sub", "提交前不会出现在树中；层级关系可在批量录入中一次建立。"),
	);
	head.append(titleWrap);
	detailEl.append(head);

	const { form, scopeSelect, readDrafts, appendBadgeFields } = createUnitFields(doc, workspace.garrisons);
	const colorInput = doc.createElement("input");
	colorInput.type = "color";
	colorInput.value = "#3b82f6";
	const colorField = createPlainField(doc, "显示颜色", colorInput);
	form.append(colorField);
	const actions = el(doc, "div", "bob-actions");
	const saveButton = button(doc, "加入待提交");
	const readBadge = appendBadgeFields();
	const cancelButton = button(doc, "取消", "bob-btn bob-btn-ghost");
	actions.append(saveButton, cancelButton);
	form.append(actions);

	saveButton.addEventListener("click", () => {
		if (!form.reportValidity()) return;

		const drafts = readDrafts();
		const { name, parent, echelon, branch, side, count, completeness: completenessDraft, assertion } = drafts;
		if (!parent.unknown && parent.value === "") {
			setNotice("请选择上级，或勾选“未知”。");
			return;
		}
		if (scopeSelect.value === "") {
			setNotice("请选择人数口径。");
			return;
		}
		const unitId = options.allocateUnitId();
		const duplicated = workspace.garrisons.some((item) => item.id === unitId) || isStaged(unitId);
		if (duplicated) {
			setNotice(`单位 ID 重复：${unitId}`);
			return;
		}

		const draftErr = validateDrafts(drafts);
		if (draftErr) {
			setNotice(draftErr);
			return;
		}
		const source: BattleSource = {
			id: options.allocateSourceId(),
			kind: "manual",
			title: "新建编制单位",
			text: `新建单位 ${name.unknown ? "名称未知" : name.value}；上级=${parent.unknown ? "未知" : parent.value === null ? "无上级" : parent.value}；人数口径=${scopeLabel(scopeSelect.value as BattleUnit["personnel"]["scope"])}；人数=${count.unknown ? "未知" : count.value}；下属完整性=${completenessDraft.unknown ? "未知" : completenessDraft.value}；部署未知。`,
			locator: "编制编辑器",
		};
		const evidence = sourceEvidence(source, "用户在编制编辑器中新建单位");
		const unit: BattleUnit = {
			id: unitId,
			customBadge: readBadge(),
			color: colorInput.value,
			assertion,
			unitName: name.unknown ? unknownField(name.reason, [evidence]) : knownField(name.value, [evidence]),
			provinceId: unknownField("新建单位未填写行政归属", [evidence]),
			status: unknownField("新建单位未填写部队状态", [evidence]),
			parentUnitId: parent.unknown
				? unknownField(parent.reason, [evidence])
				: knownField(parent.value, [evidence]),
			echelon: echelon.unknown
				? unknownField(echelon.reason, [evidence])
				: knownField(echelon.value, [evidence]),
			branch: branch.unknown ? unknownField(branch.reason, [evidence]) : knownField(branch.value, [evidence]),
			side: side.unknown ? unknownField(side.reason, [evidence]) : knownField(side.value, [evidence]),
			childrenCompleteness: completenessDraft.unknown
				? unknownField(completenessDraft.reason, [evidence])
				: knownField(completenessDraft.value as "complete" | "partial", [evidence]),
			personnel: {
				scope: scopeSelect.value as BattleUnit["personnel"]["scope"],
				count: count.unknown ? unknownField(count.reason, [evidence]) : knownField(count.value, [evidence]),
			},
		};
		stageEdit({ kind: "upsert-source", source });
		stageEdit({ kind: "upsert-unit", unit });
		stageEdit({
			kind: "set-deployment",
			deployment: createUnplacedBattleDeployment(unitId, assertion, [evidence], "新建单位尚未部署"),
		});

		setNotice(`已加入待提交：新建 ${unitId}（提交后出现在树中）`);
		finish(true);
	});
	cancelButton.addEventListener("click", () => finish(false));
	detailEl.append(form);
}
