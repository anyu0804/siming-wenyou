import type {
	BattleAssertion,
	BattleEdit,
	BattleEditBatch,
	BattleUnit,
	BattleWorkspace,
} from "./battle-contract";
import {
	buildBattleOrbat,
	flattenBattleOrbat,
	parseBattleOrbatBatch,
	summarizeBattlePersonnel,
	type BattleOrbat,
	type BattleOrbatBatchIssue,
	type BattleOrbatNode,
	type BattleOrbatUnattached,
} from "./battle-orbat";
import { button, createPlainField, el, option, scopeLabel, unitNameText } from "./battle-orbat-fields";
import { renderUnitDetail, renderCreateForm } from "./battle-orbat-unit-form";

/**
 * O 包：编制编辑面板。
 *
 * 面板不直接引用 appStore：P0 通过 getWorkspace 提供当前 BattleWorkspace，
 * 通过 applyBatch 调用唯一提交入口；提交后由 P0 在 battle:changed 时调用 refresh。
 * 面板本身不保存业务状态，所有改动以 BattleEditBatch 交给 P0。
 */

export interface BattleOrbatEditorOptions {
	getWorkspace: () => BattleWorkspace;
	applyBatch: (batch: BattleEditBatch) => void;
	allocateUnitId: () => string;
	allocateSourceId: () => string;
	/** 树中点选时通知宿主；宿主据此同步地图选择。 */
	onSelectUnit?: (unitId: string | null) => void;
	/** 点击证据定位原文时通知宿主（桥接宿主原文抽屉）。 */
	onFocusSource?: (payload: { sourceId: string; highlightQuote?: string }) => void;
}

export interface BattleOrbatEditorHandle {
	refresh: () => void;
	destroy: () => void;
	/** 宿主把地图选择同步到树；不会再次触发 onSelectUnit。 */
	selectUnit: (unitId: string | null) => void;
}

type EditorMode = "detail" | "create" | "batch";

interface EditorState {
	collapsedUnitIds: string[];
	selectedUnitId: string | null;
	mode: EditorMode;
	staged: BattleEdit[];
	notice: string | null;
	batchText: string;
	batchAssertion: BattleAssertion;
	batchIssues: BattleOrbatBatchIssue[];
}

const STYLE_ID = "battle-orbat-editor-style";

function personnelText(unit: BattleUnit): string {
	const count = unit.personnel.count;
	if (count.state === "unknown") return "人数未知";
	return `${scopeLabel(unit.personnel.scope)} ${count.value.toLocaleString("zh-CN")} 人`;
}

function completenessWarning(unit: BattleUnit): string | null {
	if (unit.childrenCompleteness.state === "unknown") return "下属完整性未知";
	if (unit.childrenCompleteness.value === "partial") return "下属不完整";
	return null;
}

function unattachedReasonLabel(reason: BattleOrbatUnattached["reason"]): string {
	if (reason === "parent-unknown") return "上级资料未给出";
	if (reason === "parent-missing") return "上级 ID 不在本战区";
	return "编制环引用，无法挂接";
}

function injectStyles(doc: Document): void {
	if (doc.getElementById(STYLE_ID)) return;
	const style = doc.createElement("style");
	style.id = STYLE_ID;
	style.textContent = `
.bob-root {
  display: flex; flex-direction: column; height: 100%; min-height: 0;
  background: #101922; color: #dbe7f0; font: 12px/1.5 "Segoe UI", "Microsoft YaHei", sans-serif;
  border: 1px solid #263746; border-radius: 10px; overflow: hidden;
}
.bob-header { display: flex; align-items: baseline; gap: 10px; padding: 12px 14px 8px; }
.bob-title { font-size: 15px; font-weight: 700; letter-spacing: .04em; }
.bob-stats { color: #8fa9bd; font-size: 11px; }
.bob-toolbar { display: flex; align-items: center; gap: 8px; padding: 0 14px 10px; border-bottom: 1px solid #1f2d39; }
.bob-notice { color: #67d4c3; font-size: 11px; margin-left: auto; text-align: right; }
.bob-body { display: grid; grid-template-columns: minmax(250px, 1.05fr) minmax(300px, 1.3fr); min-height: 0; flex: 1; }
@media (max-width: 760px) { .bob-body { grid-template-columns: 1fr; } }
.bob-tree { min-height: 0; overflow: auto; padding: 8px; border-right: 1px solid #1f2d39; }
.bob-detail { min-height: 0; overflow: auto; padding: 10px 12px 14px; }
.bob-group-title { color: #8fa9bd; font-size: 11px; margin: 10px 4px 4px; }
.bob-node { display: block; }
.bob-children { padding-left: 12px; border-left: 1px dashed #243441; margin-left: 8px; }
.bob-row { display: flex; align-items: center; flex-wrap: wrap; row-gap: 3px; column-gap: 5px; padding: 5px 6px; border-radius: 6px; cursor: pointer; }
.bob-row:hover { background: #182633; }
.bob-row.selected { background: #1d3a4d; outline: 1px solid #2f6c88; }
.bob-row.unattached { border-left: 2px solid #b58a3e; }
.bob-toggle { width: 18px; height: 18px; flex: 0 0 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: #8fa9bd; cursor: pointer; }
.bob-toggle:hover { background: #243441; color: #dbe7f0; }
.bob-toggle-spacer { width: 18px; flex: 0 0 18px; }
.bob-name { font-weight: 600; min-width: 76px; flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bob-name.unknown { color: #7f93a5; font-weight: 500; }
.bob-chip { color: #92a9bb; background: #182633; border: 1px solid #243441; border-radius: 999px; padding: 0 6px; font-size: 10px; white-space: nowrap; }
.bob-warn { color: #e0b25c; font-size: 10px; white-space: nowrap; }
.bob-reason-badge { color: #d6a95c; font-size: 10px; white-space: nowrap; }
.bob-detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
.bob-detail-title { font-size: 14px; font-weight: 700; }
.bob-detail-sub { color: #8fa9bd; font-size: 11px; margin-top: 2px; }
.bob-summary { background: #0c151d; border: 1px solid #22313d; border-radius: 7px; padding: 7px 9px; margin: 8px 0 10px; color: #a9c0d1; font-size: 11px; }
.bob-form { display: flex; flex-direction: column; gap: 7px; }
.bob-field { border: 1px solid #1f2d39; border-radius: 7px; padding: 6px 8px; background: #0d1720; }
.bob-field-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.bob-label { color: #9fb7c8; font-size: 11px; }
.bob-unknown { color: #8fa9bd; font-size: 10px; user-select: none; }
.bob-field-body { display: flex; gap: 6px; align-items: center; margin-top: 4px; }
.bob-input { flex: 1; min-width: 0; background: #101b25; color: #dbe7f0; border: 1px solid #2a3d4c; border-radius: 5px; padding: 4px 6px; font: inherit; }
.bob-input:disabled { opacity: .45; }
.bob-input:focus { outline: 1px solid #3d87a8; border-color: #3d87a8; }
.bob-field.bob-is-unknown .bob-input:not(.bob-reason) { opacity: .45; }
.bob-reason { flex: 1.1; }
.bob-reason:disabled { display: none; }
.bob-hint { display: block; margin-top: 4px; color: #7f93a5; font-size: 10px; line-height: 1.4; }
.bob-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 9px; }
.bob-btn { background: #1d3a4d; color: #dbe7f0; border: 1px solid #2f6c88; border-radius: 6px; padding: 4px 9px; font: inherit; cursor: pointer; }
.bob-btn:hover { background: #245068; }
.bob-btn:disabled { opacity: .45; cursor: default; }
.bob-btn-ghost { background: transparent; border-color: #2a3d4c; color: #a9c0d1; }
.bob-btn-danger { background: #3a1f24; border-color: #7a3542; color: #f0b7c0; }
.bob-btn-danger:hover { background: #4c2830; }
.bob-evidence { margin-top: 12px; border-top: 1px solid #1f2d39; padding-top: 8px; }
.bob-evidence summary { color: #a9c0d1; cursor: pointer; font-size: 11px; }
.bob-evidence-row { margin: 6px 0 8px; }
.bob-evidence-label { color: #9fb7c8; font-size: 11px; }
.bob-evidence-body { color: #8097a9; font-size: 10px; margin-top: 2px; }
.bob-staged { border-top: 1px solid #1f2d39; padding: 8px 12px 10px; max-height: 180px; overflow: auto; }
.bob-staged-head { display: flex; align-items: center; gap: 8px; margin-bottom: 5px; }
.bob-staged-title { color: #a9c0d1; font-size: 11px; font-weight: 600; }
.bob-staged-list { margin: 0; padding-left: 18px; color: #8fa9bd; font-size: 11px; }
.bob-staged-list li { margin: 2px 0; }
.bob-issues { margin: 6px 0 0; padding-left: 18px; color: #e0b25c; font-size: 11px; }
.bob-textarea { width: 100%; box-sizing: border-box; min-height: 150px; resize: vertical; background: #0c151d; color: #dbe7f0; border: 1px solid #2a3d4c; border-radius: 6px; padding: 7px; font: 11px/1.5 Consolas, monospace; }
.bob-help { color: #7f93a5; font-size: 10px; white-space: pre-wrap; }
`;
	doc.head.appendChild(style);
}

export function initBattleOrbatEditor(
	mountEl: HTMLElement,
	options: BattleOrbatEditorOptions,
): BattleOrbatEditorHandle {
	const doc = mountEl.ownerDocument;
	injectStyles(doc);

	const state: EditorState = {
		collapsedUnitIds: [],
		selectedUnitId: null,
		mode: "detail",
		staged: [],
		notice: null,
		batchText: "",
		batchAssertion: "plan",
		batchIssues: [],
	};

	let workspace: BattleWorkspace;
	let orbat: BattleOrbat;

	const root = el(doc, "div", "bob-root");
	const header = el(doc, "div", "bob-header");
	const stats = el(doc, "div", "bob-stats");
	header.append(el(doc, "div", "bob-title", "编制"), stats);

	const notice = el(doc, "div", "bob-notice");
	const toolbar = el(doc, "div", "bob-toolbar");
	const createButton = button(doc, "＋ 新建单位");
	const batchButton = button(doc, "批量录入");
	toolbar.append(createButton, batchButton, notice);

	const treeEl = el(doc, "div", "bob-tree");
	treeEl.setAttribute("role", "tree");
	const detailEl = el(doc, "div", "bob-detail");
	const body = el(doc, "div", "bob-body");
	body.append(treeEl, detailEl);

	const stagedEl = el(doc, "div", "bob-staged");
	root.append(header, toolbar, body, stagedEl);
	mountEl.appendChild(root);

	const renderNotice = (): void => {
		notice.textContent = state.notice ?? "";
	};

	const setNotice = (message: string | null): void => {
		state.notice = message;
		renderNotice();
	};

	const stageEdit = (edit: BattleEdit): void => {
		if (edit.kind === "upsert-unit") {
			state.staged = state.staged.filter(
				(item) =>
					!(item.kind === "upsert-unit" && item.unit.id === edit.unit.id) &&
					!(item.kind === "remove-unit" && item.unitId === edit.unit.id),
			);
		} else if (edit.kind === "set-deployment") {
			state.staged = state.staged.filter(
				(item) => !(item.kind === "set-deployment" && item.deployment.unitId === edit.deployment.unitId),
			);
		} else if (edit.kind === "remove-unit") {
			state.staged = state.staged.filter(
				(item) =>
					!(
						(item.kind === "upsert-unit" && item.unit.id === edit.unitId) ||
						(item.kind === "set-deployment" && item.deployment.unitId === edit.unitId) ||
						(item.kind === "remove-unit" && item.unitId === edit.unitId)
					),
			);
		}
		state.staged.push(edit);
	};

	const effectiveUnits = (): BattleUnit[] => {
		const stagedUpserts = new Map<string, BattleUnit>();
		const stagedRemoved = new Set<string>();
		for (const item of state.staged) {
			if (item.kind === "upsert-unit") stagedUpserts.set(item.unit.id, item.unit);
			else if (item.kind === "remove-unit") stagedRemoved.add(item.unitId);
		}
		const merged = workspace.garrisons
			.filter((u) => !stagedRemoved.has(u.id))
			.map((u) => stagedUpserts.get(u.id) ?? u);
		for (const [id, unit] of stagedUpserts) {
			if (!workspace.garrisons.some((u) => u.id === id)) merged.push(unit);
		}
		return merged;
	};

	const currentUnit = (unitId: string): BattleUnit | null => {
		const staged = state.staged.find(
			(item): item is Extract<BattleEdit, { kind: "upsert-unit" }> =>
				item.kind === "upsert-unit" && item.unit.id === unitId,
		);
		if (staged) return staged.unit;
		const node = flattenBattleOrbat(orbat).find((item) => item.unitId === unitId);
		return node ? node.unit : null;
	};

	const unitIsCycle = (unitId: string): boolean =>
		orbat.unattached.some((item) => item.reason === "cycle" && item.node.unitId === unitId);

	const renderStats = (): void => {
		const topIds = [
			...orbat.roots.map((node) => node.unitId),
			...orbat.unattached.filter((item) => item.reason !== "cycle").map((item) => item.node.unitId),
		];
		const summary = summarizeBattlePersonnel(workspace.garrisons, topIds);
		const cycleCount = orbat.unattached.filter((item) => item.reason === "cycle").length;
		const totalText =
			summary.total.state === "known"
				? `总人数 ${summary.total.value.toLocaleString("zh-CN")}`
				: `总数未知（已知至少 ${summary.knownMinimum.toLocaleString("zh-CN")}）`;
		const parts = [
			`单位 ${workspace.garrisons.length}`,
			totalText,
			`未解 ${summary.unresolvedUnitIds.length}`,
		];
		if (cycleCount > 0) parts.push(`环引用 ${cycleCount}（未计入汇总）`);
		stats.textContent = parts.join(" · ");
	};

	const renderNode = (node: BattleOrbatNode, reason?: BattleOrbatUnattached["reason"]): HTMLElement => {
		const wrapper = el(doc, "div", "bob-node");
		const row = el(doc, "div", "bob-row");
		if (state.selectedUnitId === node.unitId) row.classList.add("selected");
		if (reason) row.classList.add("unattached");
		row.setAttribute("role", "treeitem");
		row.tabIndex = 0;
		row.dataset.unitId = node.unitId;

		if (node.children.length > 0) {
			const collapsed = state.collapsedUnitIds.includes(node.unitId);
			const toggle = button(doc, collapsed ? "▸" : "▾", "bob-toggle");
			toggle.setAttribute("aria-expanded", String(!collapsed));
			toggle.addEventListener("click", (event) => {
				event.stopPropagation();
				const next = state.collapsedUnitIds.includes(node.unitId)
					? state.collapsedUnitIds.filter((id) => id !== node.unitId)
					: [...state.collapsedUnitIds, node.unitId];
				state.collapsedUnitIds = next;
				renderTree();
			});
			row.append(toggle);
		} else {
			row.append(el(doc, "span", "bob-toggle-spacer"));
		}

		const name = el(doc, "span", "bob-name", unitNameText(node.unit));
		if (node.unit.unitName.state === "unknown") {
			name.classList.add("unknown");
			name.title = node.unit.unitName.reason;
		}
		row.append(name);

		if (node.unit.echelon.state === "known") row.append(el(doc, "span", "bob-chip", node.unit.echelon.value));
		if (node.unit.branch.state === "known") row.append(el(doc, "span", "bob-chip", node.unit.branch.value));
		row.append(el(doc, "span", "bob-chip", personnelText(node.unit)));

		const warning = completenessWarning(node.unit);
		if (warning) row.append(el(doc, "span", "bob-warn", `⚠ ${warning}`));
		if (reason) row.append(el(doc, "span", "bob-reason-badge", unattachedReasonLabel(reason)));

		const select = (): void => {
			state.selectedUnitId = node.unitId;
			state.mode = "detail";
			renderTree();
			renderDetail();
			options.onSelectUnit?.(node.unitId);
		};
		row.addEventListener("click", select);
		row.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				select();
			}
		});

		wrapper.append(row);
		const collapsed = state.collapsedUnitIds.includes(node.unitId);
		if (!collapsed && node.children.length > 0) {
			const children = el(doc, "div", "bob-children");
			for (const child of node.children) children.append(renderNode(child));
			wrapper.append(children);
		}
		return wrapper;
	};

	const renderTree = (): void => {
		treeEl.replaceChildren();
		for (const node of orbat.roots) treeEl.append(renderNode(node));
		if (orbat.unattached.length > 0) {
			treeEl.append(el(doc, "div", "bob-group-title", `未定隶属 / 无法挂接（${orbat.unattached.length}）`));
			for (const item of orbat.unattached) treeEl.append(renderNode(item.node, item.reason));
		}
	};

	const renderBatchForm = (): void => {
		detailEl.replaceChildren();
		const head = el(doc, "div", "bob-detail-head");
		const titleWrap = el(doc, "div");
		titleWrap.append(el(doc, "div", "bob-detail-title", "批量录入"));
		titleWrap.append(
			el(doc, "div", "bob-detail-sub", "外部文本在导入边界一次解析；有错误的批次不会加入待提交。"),
		);
		head.append(titleWrap);
		detailEl.append(head);

		const help = el(
			doc,
			"div",
			"bob-help",
			"每行 9 列，用 | 或制表符分隔：\n临时键 | 名称 | 上级 | 层级 | 兵种 | 阵营 | 人数口径 | 人数 | 下属完整性\n" +
				"上级填 - 表示无上级，? 表示上级未知，也可填现有单位 ID 或本批临时键。\n" +
				"名称/层级/兵种/阵营填 ? 表示未知；人数填 ? 表示未知；人数口径必须为 own / inclusive / legacy-unspecified；下属完整性为 complete / partial / unknown / ?。",
		);
		detailEl.append(help);

		const form = el(doc, "form", "bob-form");
		const textarea = doc.createElement("textarea");
		textarea.className = "bob-textarea";
		textarea.value = state.batchText;
		textarea.placeholder = "1师 | 第一师 | - | 师 | 步兵 | 蓝方 | own | 200 | complete";
		textarea.addEventListener("input", () => {
			state.batchText = textarea.value;
		});

		const assertionSelect = doc.createElement("select");
		assertionSelect.append(option(doc, "plan", "方案（拟议）"), option(doc, "reported", "记录（既有状态）"));
		assertionSelect.value = state.batchAssertion;
		assertionSelect.addEventListener("change", () => {
			state.batchAssertion = assertionSelect.value as BattleAssertion;
		});
		const assertionField = createPlainField(doc, "资料属性", assertionSelect);

		const actions = el(doc, "div", "bob-actions");
		const parseButton = button(doc, "解析并加入待提交");
		const cancelButton = button(doc, "关闭", "bob-btn bob-btn-ghost");
		actions.append(parseButton, cancelButton);

		form.append(textarea, assertionField, actions);

		if (state.batchIssues.length > 0) {
			const list = el(doc, "ul", "bob-issues");
			for (const issue of state.batchIssues) {
				list.append(
					el(doc, "li", undefined, issue.line > 0 ? `第 ${issue.line} 行：${issue.message}` : issue.message),
				);
			}
			form.append(list);
		}

		parseButton.addEventListener("click", () => {
			const result = parseBattleOrbatBatch(textarea.value, {
				units: workspace.garrisons,
				assertion: state.batchAssertion,
				sourceId: options.allocateSourceId(),
				allocateUnitId: options.allocateUnitId,
			});
			if (result.issues.length > 0) {
				state.batchIssues = result.issues;
				setNotice("批量录入有错误，未加入待提交。");
				renderDetail();
				return;
			}
			state.batchIssues = [];
			for (const edit of result.edits) stageEdit(edit);
			setNotice(`已加入待提交：${Object.keys(result.unitIdsByKey).length} 个新单位`);
			renderStaged();
			renderDetail();
		});

		cancelButton.addEventListener("click", () => {
			state.mode = "detail";
			renderDetail();
		});

		detailEl.append(form);
	};

	const renderDetail = (): void => {
		const context = { detailEl, workspace, options, stageEdit, setNotice };
		if (state.mode === "create") {
			renderCreateForm(
				context,
				(id) => state.staged.some((item) => item.kind === "upsert-unit" && item.unit.id === id),
				(created) => {
					state.mode = "detail";
					if (created) refresh();
					else renderDetail();
				},
			);
			return;
		}
		if (state.mode === "batch") {
			renderBatchForm();
			return;
		}
		const unit = state.selectedUnitId ? currentUnit(state.selectedUnitId) : null;
		if (unit) {
			renderUnitDetail(context, unit, effectiveUnits(), unitIsCycle(unit.id), renderStaged);
			return;
		}
		detailEl.replaceChildren();
		detailEl.append(
			el(doc, "div", "bob-summary", "选择左侧单位查看编制、人数口径与字段来源；或使用“新建单位”“批量录入”。"),
		);
	};

	const editDescription = (edit: BattleEdit): string => {
		if (edit.kind === "upsert-source") return `来源：${edit.source.title}`;
		if (edit.kind === "upsert-unit") return `单位：${unitNameText(edit.unit)}（${edit.unit.id}）`;
		if (edit.kind === "set-deployment") return `部署：${edit.deployment.unitId}`;
		if (edit.kind === "remove-unit") return `删除单位：${edit.unitId}`;
		if (edit.kind === "upsert-battlefield") return `战场：${edit.battlefield.id}`;
		return `删除战场：${edit.battlefieldId}`;
	};

	const renderStaged = (): void => {
		stagedEl.replaceChildren();
		const businessCount = state.staged.filter((edit) => edit.kind !== "upsert-source").length;
		const head = el(doc, "div", "bob-staged-head");
		head.append(el(doc, "div", "bob-staged-title", `待提交（${businessCount} 项业务编辑）`));
		stagedEl.append(head);
		if (state.staged.length === 0) {
			stagedEl.append(el(doc, "div", "bob-help", "没有待提交编辑。"));
			return;
		}
		const list = el(doc, "ul", "bob-staged-list");
		for (const edit of state.staged) list.append(el(doc, "li", undefined, editDescription(edit)));
		stagedEl.append(list);

		const actions = el(doc, "div", "bob-actions");
		const clearButton = button(doc, "清空", "bob-btn bob-btn-ghost");
		const submitButton = button(doc, "提交批次");
		submitButton.disabled = businessCount === 0;
		actions.append(submitButton, clearButton);
		stagedEl.append(actions);

		clearButton.addEventListener("click", () => {
			state.staged = [];
			setNotice("已清空待提交编辑。");
			renderStaged();
		});
		submitButton.addEventListener("click", () => {
			const batch: BattleEditBatch = {
				label: `编制编辑（${businessCount} 项）`,
				origin: "manual",
				candidateItemIds: [],
				edits: state.staged,
			};
			try {
				options.applyBatch(batch);
				state.staged = [];
				setNotice(`已提交 ${businessCount} 项编制编辑。`);
				refresh();
			} catch (error) {
				setNotice(`提交失败：${error instanceof Error ? error.message : String(error)}`);
				renderNotice();
			}
		});
	};

	const reconcileStaged = (): void => {
		if (state.staged.length === 0) return;
		const committedIds = new Set(workspace.garrisons.map((u) => u.id));
		const stagedDeployedIds = new Set(
			state.staged
				.filter((e): e is Extract<BattleEdit, { kind: "set-deployment" }> => e.kind === "set-deployment")
				.map((e) => e.deployment.unitId),
		);
		const stagedCreatedIds = new Set(
			state.staged
				.filter(
					(e): e is Extract<BattleEdit, { kind: "upsert-unit" }> =>
						e.kind === "upsert-unit" && !committedIds.has(e.unit.id) && stagedDeployedIds.has(e.unit.id),
				)
				.map((e) => e.unit.id),
		);
		const nonSource = state.staged.filter((edit) => {
			if (edit.kind === "upsert-source") return false;
			if (edit.kind === "remove-unit") return committedIds.has(edit.unitId);
			if (edit.kind === "upsert-unit")
				return committedIds.has(edit.unit.id) || stagedCreatedIds.has(edit.unit.id);
			if (edit.kind === "set-deployment")
				return committedIds.has(edit.deployment.unitId) || stagedCreatedIds.has(edit.deployment.unitId);
			return true;
		});
		const usedSources = new Set<string>();
		const collectSources = (val: unknown): void => {
			if (Array.isArray(val)) val.forEach(collectSources);
			else if (val && typeof val === "object") {
				const rec = val as Record<string, unknown>;
				if (typeof rec.sourceId === "string") usedSources.add(rec.sourceId);
				Object.values(rec).forEach(collectSources);
			}
		};
		nonSource.forEach(collectSources);
		state.staged = [
			...state.staged.filter((e) => e.kind === "upsert-source" && usedSources.has(e.source.id)),
			...nonSource,
		];
	};

	const refresh = (): void => {
		workspace = options.getWorkspace();
		reconcileStaged();
		orbat = buildBattleOrbat(workspace.garrisons);
		const knownIds = new Set(flattenBattleOrbat(orbat).map((node) => node.unitId));
		if (state.selectedUnitId && !knownIds.has(state.selectedUnitId)) state.selectedUnitId = null;
		renderStats();
		renderTree();
		renderDetail();
		renderStaged();
		renderNotice();
	};

	createButton.addEventListener("click", () => {
		state.mode = "create";
		state.selectedUnitId = null;
		renderTree();
		renderDetail();
	});
	batchButton.addEventListener("click", () => {
		state.mode = "batch";
		state.selectedUnitId = null;
		state.batchIssues = [];
		renderTree();
		renderDetail();
	});

	refresh();

	return {
		refresh,
		destroy: () => {
			root.remove();
		},
		selectUnit: (unitId) => {
			state.selectedUnitId = unitId;
			state.mode = "detail";
			renderTree();
			renderDetail();
		},
	};
}
