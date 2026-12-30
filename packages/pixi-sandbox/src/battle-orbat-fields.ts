import {
	knownField,
	unknownField,
	type BadgeCultureStyle,
	type CustomBadgeConfig,
	type BattleAssertion,
	type BattleField,
	type BattleUnit,
} from "./battle-contract";
import { collectBattleDescendantIds } from "./battle-orbat";
import { resolveTroopEchelon } from "./military-symbols";

interface TextDraft {
	unknown: boolean;
	value: string;
	reason: string;
}

interface ParentDraft {
	unknown: boolean;
	value: string | null;
	reason: string;
}

interface CountDraft {
	unknown: boolean;
	value: number;
	reason: string;
}

interface CompletenessDraft {
	unknown: boolean;
	value: "complete" | "partial" | "unknown";
	reason: string;
}

interface FieldControl {
	row: HTMLDivElement;
	control: HTMLInputElement | HTMLSelectElement;
	unknown: HTMLInputElement;
	reason: HTMLInputElement;
}

interface CompletenessControl {
	row: HTMLDivElement;
	select: HTMLSelectElement;
	reason: HTMLInputElement;
}

// 详情与新建表单共用同一组用户输入字段。
function createBadgeFields(
	doc: Document,
	form: HTMLFormElement,
	count: HTMLInputElement,
	echelon: FieldControl,
	initial?: CustomBadgeConfig,
) {
	const culture = doc.createElement("select");
	for (const [value, label] of Object.entries({
		universal: "通用分档",
		nato: "现代北约",
		huaxia: "华夏旌旗",
		western: "西式纹章",
		nomad: "草原狼纛",
		arcane: "奇幻奥术",
		custom: "自由定制",
	})) {
		culture.append(option(doc, value, label));
	}
	culture.value = initial?.culture ?? "universal";
	const textColor = doc.createElement("input");
	textColor.type = "color";
	textColor.value = initial?.textColor ?? "#f8fafc";
	const glyph = doc.createElement("input");
	glyph.value = initial?.customGlyph ?? "";
	glyph.maxLength = 4;
	const icon = doc.createElement("input");
	icon.value = initial?.customIconDataUrl ?? "";
	icon.pattern = "data:image/.*";
	icon.placeholder = "可选 data:image/…";
	const auto = button(doc, "按人数自动匹配编制（连~方面军）");
	auto.addEventListener("click", () => {
		if (!count.reportValidity() || count.value === "") return;
		echelon.unknown.checked = false;
		echelon.unknown.dispatchEvent(new Event("change"));
		echelon.control.value = resolveTroopEchelon(Number(count.value)).echelonName;
	});
	form.append(
		auto,
		createPlainField(doc, "兵牌文化", culture),
		createPlainField(doc, "兵牌字体颜色", textColor),
		createPlainField(doc, "中心字/徽记", glyph),
		createPlainField(doc, "自定义兵牌图片", icon),
	);
	return (): CustomBadgeConfig => ({
		culture: culture.value as BadgeCultureStyle,
		textColor: /^#[0-9a-f]{6}$/i.test(textColor.value) ? textColor.value : undefined,
		customGlyph: glyph.value.trim() || undefined,
		customIconDataUrl: icon.value.trim() || undefined,
	});
}

export function el<K extends keyof HTMLElementTagNameMap>(
	doc: Document,
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = doc.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

export function button(doc: Document, text: string, className = "bob-btn"): HTMLButtonElement {
	const node = el(doc, "button", className, text);
	node.type = "button";
	return node;
}

export function option(doc: Document, value: string, text: string): HTMLOptionElement {
	const node = doc.createElement("option");
	node.value = value;
	node.textContent = text;
	return node;
}

function unitLabel(unit: BattleUnit): string {
	return unit.unitName.state === "known" ? unit.unitName.value : `名称未知（${unit.id}）`;
}

export function unitNameText(unit: BattleUnit): string {
	return unit.unitName.state === "known" ? unit.unitName.value : "名称未知";
}

export function assertionLabel(assertion: BattleAssertion): string {
	return assertion === "reported" ? "记录" : "方案";
}

export function scopeLabel(scope: BattleUnit["personnel"]["scope"]): string {
	if (scope === "own") return "本部";
	if (scope === "inclusive") return "含下属";
	return "旧口径未说明";
}

function createFieldControl(
	doc: Document,
	label: string,
	control: HTMLInputElement | HTMLSelectElement,
	initial: { unknown: boolean; reason: string; requiredWhenKnown: boolean },
): FieldControl {
	const row = el(doc, "div", "bob-field");
	const head = el(doc, "div", "bob-field-head");
	head.append(el(doc, "span", "bob-label", label));
	const unknownLabel = el(doc, "label", "bob-unknown");
	const unknown = doc.createElement("input");
	unknown.type = "checkbox";
	unknown.checked = initial.unknown;
	unknownLabel.append(unknown, doc.createTextNode(" 未知"));
	head.append(unknownLabel);

	const body = el(doc, "div", "bob-field-body");
	control.classList.add("bob-input");
	const reason = doc.createElement("input");
	reason.type = "text";
	reason.className = "bob-input bob-reason";
	reason.placeholder = "未知原因（必填）";
	reason.value = initial.reason;
	body.append(control, reason);
	row.append(head, body);

	const sync = (): void => {
		const checked = unknown.checked;
		control.disabled = checked;
		control.required = !checked && initial.requiredWhenKnown;
		reason.disabled = !checked;
		reason.required = checked;
		row.classList.toggle("bob-is-unknown", checked);
	};
	unknown.addEventListener("change", sync);
	sync();
	return { row, control, unknown, reason };
}

export function createPlainField(
	doc: Document,
	label: string,
	control: HTMLInputElement | HTMLSelectElement,
	hint?: string,
): HTMLDivElement {
	const row = el(doc, "div", "bob-field");
	const head = el(doc, "div", "bob-field-head");
	head.append(el(doc, "span", "bob-label", label));
	const body = el(doc, "div", "bob-field-body");
	control.classList.add("bob-input");
	body.append(control);
	row.append(head, body);
	if (hint) row.append(el(doc, "span", "bob-hint", hint));
	return row;
}

function createCompletenessField(
	doc: Document,
	field: BattleField<"complete" | "partial">,
): CompletenessControl {
	const row = el(doc, "div", "bob-field");
	const head = el(doc, "div", "bob-field-head");
	head.append(el(doc, "span", "bob-label", "下属完整性"));
	const body = el(doc, "div", "bob-field-body");
	const select = doc.createElement("select");
	select.className = "bob-input";
	select.append(
		option(doc, "complete", "完整"),
		option(doc, "partial", "不完整"),
		option(doc, "unknown", "未知"),
	);
	select.value = field.state === "unknown" ? "unknown" : field.value;
	const reason = doc.createElement("input");
	reason.type = "text";
	reason.className = "bob-input bob-reason";
	reason.placeholder = "未知原因（必填）";
	reason.value = field.state === "unknown" ? field.reason : "";
	body.append(select, reason);
	row.append(head, body);

	const sync = (): void => {
		const isUnknown = select.value === "unknown";
		reason.disabled = !isUnknown;
		reason.required = isUnknown;
	};
	select.addEventListener("change", sync);
	sync();
	return { row, select, reason };
}

function fillParentSelect(
	doc: Document,
	select: HTMLSelectElement,
	units: BattleUnit[],
	current: BattleField<string | null>,
	blockedIds: Set<string>,
): void {
	select.append(option(doc, "", "请选择上级"));
	select.append(option(doc, "__root__", "无上级（根）"));
	for (const unit of units) {
		if (blockedIds.has(unit.id)) continue;
		select.append(option(doc, unit.id, `${unitLabel(unit)}（${unit.id}）`));
	}
	if (current.state === "known" && current.value !== null) {
		const exists = Array.from(select.options).some((item) => item.value === current.value);
		if (!exists) {
			select.append(option(doc, current.value, `${current.value}（当前上级，无法挂接）`));
		}
		select.value = current.value;
	} else if (current.state === "known") {
		select.value = "__root__";
	} else {
		select.value = "";
	}
}

function readTextDraft(
	control: HTMLInputElement | HTMLSelectElement,
	unknown: HTMLInputElement,
	reason: HTMLInputElement,
): TextDraft {
	return { unknown: unknown.checked, value: control.value.trim(), reason: reason.value.trim() };
}

function readParentDraft(
	control: HTMLSelectElement,
	unknown: HTMLInputElement,
	reason: HTMLInputElement,
): ParentDraft {
	if (unknown.checked) return { unknown: true, value: null, reason: reason.value.trim() };
	if (control.value === "__root__") return { unknown: false, value: null, reason: "" };
	return { unknown: false, value: control.value, reason: "" };
}

function readCountDraft(
	control: HTMLInputElement,
	unknown: HTMLInputElement,
	reason: HTMLInputElement,
): CountDraft {
	return {
		unknown: unknown.checked,
		value: control.value === "" ? 0 : Number(control.value),
		reason: reason.value.trim(),
	};
}

function readCompletenessDraft(control: CompletenessControl): CompletenessDraft {
	const value = control.select.value as "complete" | "partial" | "unknown";
	if (value === "unknown") {
		return { unknown: true, value: "unknown", reason: control.reason.value.trim() };
	}
	return { unknown: false, value, reason: "" };
}

export function createUnitFields(doc: Document, units: BattleUnit[], unit?: BattleUnit) {
	const form = el(doc, "form", "bob-form");
	function field(label: string, control: HTMLInputElement | HTMLSelectElement, value: BattleField<unknown>) {
		return createFieldControl(doc, label, control, {
			unknown: value.state === "unknown",
			reason: value.state === "unknown" ? value.reason : "",
			requiredWhenKnown: true,
		});
	}
	function textField(label: string, placeholder: string, value: BattleField<string>) {
		const input = doc.createElement("input");
		input.type = "text";
		input.value = value.state === "known" ? value.value : "";
		input.placeholder = placeholder;
		return field(label, input, value);
	}

	const nameField = textField("名称", "单位名称", unit?.unitName ?? knownField("", []));
	const parent = unit?.parentUnitId ?? unknownField<string | null>("新建单位未填写上级", []);
	const parentSelect = doc.createElement("select");
	const blocked = unit ? [unit.id, ...collectBattleDescendantIds(units, unit.id)] : [];
	fillParentSelect(doc, parentSelect, units, parent, new Set(blocked));
	const parentField = field("上级", parentSelect, parent);
	const echelonField = textField(
		"层级",
		"例如：师、团、旅",
		unit?.echelon ?? unknownField("新建单位未填写层级", []),
	);
	const branchField = textField(
		"兵种",
		"例如：步兵、骑兵",
		unit?.branch ?? unknownField("新建单位未填写兵种", []),
	);
	const sideField = textField("阵营", "阵营或政权", unit?.side ?? unknownField("新建单位未填写阵营", []));

	const scopeSelect = doc.createElement("select");
	scopeSelect.required = true;
	if (!unit) scopeSelect.append(option(doc, "", "请选择人数口径"));
	scopeSelect.append(
		option(doc, "own", "本部人数（不含下属）"),
		option(doc, "inclusive", "含下属总人数"),
		option(doc, "legacy-unspecified", "旧数据口径未说明"),
	);
	if (unit) scopeSelect.value = unit.personnel.scope;
	const scopeField = createPlainField(
		doc,
		"人数口径",
		scopeSelect,
		unit ? "own 与下属分别累计；inclusive 不再累计下属；legacy 不并入跨层汇总。" : undefined,
	);

	const countInput = doc.createElement("input");
	countInput.type = "number";
	countInput.min = "0";
	countInput.step = "1";

	const count = unit?.personnel.count ?? unknownField<number>("新建单位未填写人数", []);
	countInput.value = count.state === "known" ? String(count.value) : "";
	countInput.placeholder = "非负整数";
	const countField = field("人数", countInput, count);
	const completenessField = createCompletenessField(
		doc,
		unit?.childrenCompleteness ?? unknownField("新建单位未填写下属完整性", []),
	);

	const assertionSelect = doc.createElement("select");
	assertionSelect.append(option(doc, "plan", "方案（拟议）"), option(doc, "reported", "记录（既有状态）"));
	assertionSelect.value = unit?.assertion ?? "plan";
	const assertionField = createPlainField(doc, "资料属性", assertionSelect);

	form.append(
		nameField.row,
		parentField.row,
		echelonField.row,
		branchField.row,
		sideField.row,
		scopeField,
		countField.row,
		completenessField.row,
		assertionField,
	);

	function readDrafts(): UnitDrafts {
		return {
			name: readTextDraft(nameField.control, nameField.unknown, nameField.reason),
			parent: readParentDraft(parentSelect, parentField.unknown, parentField.reason),
			echelon: readTextDraft(echelonField.control, echelonField.unknown, echelonField.reason),
			branch: readTextDraft(branchField.control, branchField.unknown, branchField.reason),
			side: readTextDraft(sideField.control, sideField.unknown, sideField.reason),
			count: readCountDraft(countInput, countField.unknown, countField.reason),
			completeness: readCompletenessDraft(completenessField),
			assertion: assertionSelect.value as BattleAssertion,
		};
	}
	return {
		form,
		scopeSelect,
		readDrafts,
		appendBadgeFields: () => createBadgeFields(doc, form, countInput, echelonField, unit?.customBadge),
	};
}

interface UnitDrafts {
	name: TextDraft;
	parent: ParentDraft;
	echelon: TextDraft;
	branch: TextDraft;
	side: TextDraft;
	count: CountDraft;
	completeness: CompletenessDraft;
	assertion: BattleAssertion;
}

export function validateDrafts(drafts: UnitDrafts): string | null {
	for (const [label, d] of [
		["名称", drafts.name],
		["层级", drafts.echelon],
		["兵种", drafts.branch],
		["阵营", drafts.side],
	] as const) {
		if (d.unknown ? d.reason === "" : d.value === "") {
			return d.unknown ? `请填写「${label}」的未知原因` : `请填写有效「${label}」`;
		}
	}
	if (drafts.parent.unknown && drafts.parent.reason === "") return "请填写「上级」的未知原因";
	if (drafts.count.unknown && drafts.count.reason === "") return "请填写「人数」的未知原因";
	if (drafts.completeness.unknown && drafts.completeness.reason === "")
		return "请填写「下属完整性」的未知原因";
	return null;
}

export function describeChanges(unit: BattleUnit, drafts: UnitDrafts): string[] {
	const changes: string[] = [];
	const compareText = (label: string, field: BattleField<string>, draft: TextDraft): void => {
		if (draft.unknown) {
			if (field.state !== "unknown" || field.reason !== draft.reason) {
				changes.push(`${label}=未知（${draft.reason}）`);
			}
		} else if (field.state !== "known" || field.value !== draft.value) {
			changes.push(`${label}=${draft.value}`);
		}
	};
	const compareParent = (field: BattleField<string | null>, draft: ParentDraft): void => {
		if (draft.unknown) {
			if (field.state !== "unknown" || field.reason !== draft.reason) {
				changes.push(`上级=未知（${draft.reason}）`);
			}
		} else if (field.state !== "known" || field.value !== draft.value) {
			changes.push(`上级=${draft.value === null ? "无上级" : draft.value}`);
		}
	};
	const compareCount = (field: BattleField<number>, draft: CountDraft): void => {
		if (draft.unknown) {
			if (field.state !== "unknown" || field.reason !== draft.reason) {
				changes.push(`人数=未知（${draft.reason}）`);
			}
		} else if (field.state !== "known" || field.value !== draft.value) {
			changes.push(`人数=${draft.value}`);
		}
	};
	const compareCompleteness = (
		field: BattleField<"complete" | "partial">,
		draft: CompletenessDraft,
	): void => {
		if (draft.unknown) {
			if (field.state !== "unknown" || field.reason !== draft.reason) {
				changes.push(`下属完整性=未知（${draft.reason}）`);
			}
		} else if (field.state !== "known" || field.value !== draft.value) {
			changes.push(`下属完整性=${draft.value}`);
		}
	};

	compareText("名称", unit.unitName, drafts.name);
	compareParent(unit.parentUnitId, drafts.parent);
	compareText("层级", unit.echelon, drafts.echelon);
	compareText("兵种", unit.branch, drafts.branch);
	compareText("阵营", unit.side, drafts.side);
	compareCount(unit.personnel.count, drafts.count);
	compareCompleteness(unit.childrenCompleteness, drafts.completeness);
	if (unit.assertion !== drafts.assertion) changes.push(`资料属性=${assertionLabel(drafts.assertion)}`);
	return changes;
}
