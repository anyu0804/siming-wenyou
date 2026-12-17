import type {
	WorldEntityKind,
	WorldEntityState,
	WorldLintIssue,
	WorldLintReport,
	WorldLintRuleId,
	WorldLintScope,
	WorldMetricState,
} from "@percho/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { SourceHoverTrigger } from "./SourceHoverPreview";

type Tab4SubView = "docs" | "state" | "lint";

const ENTITY_KIND_LABEL: Record<WorldEntityKind, string> = {
	faction: "阵营/国家",
	character: "人物/领袖",
	organization: "组织",
	region: "地区",
	other: "其他",
};

const LINT_RULE_LABELS: Record<WorldLintRuleId, string> = {
	forbidden_term: "禁用概念残留",
	calendar_mismatch: "历法换算矛盾",
	era_drift: "纪年基线漂移",
	age_mismatch: "年龄出生年不符",
	metric_out_of_bounds: "指标越界",
	clock_out_of_bounds: "时钟越界",
	cross_file_numeric_drift: "跨文件数值漂移",
	eliminated_entity_reference: "消亡实体在任残留",
	manifest_state_drift: "manifest 纪年脱节",
	state_file_invalid: "状态文件损坏",
};

const LINT_SCOPE_OPTIONS: ReadonlyArray<{ value: WorldLintScope; label: string }> = [
	{ value: "all", label: "全量档案" },
	{ value: "settings", label: "设定实册" },
	{ value: "chronicles", label: "编年史与条约" },
	{ value: "briefings", label: "局势书" },
	{ value: "policies", label: "国策文书" },
];

export function formatLintRuleLabel(ruleId: WorldLintRuleId): string {
	return LINT_RULE_LABELS[ruleId] ?? ruleId;
}

export function formatEntityMetricText(key: string, metric: WorldMetricState): string {
	const name = metric.label || key;
	const unit = metric.unit ?? "";
	const range = metric.min !== undefined && metric.max !== undefined ? ` (${metric.min}~${metric.max})` : "";
	return `${name} ${metric.value}${unit}${range}`;
}

export function buildLintFixPrompt(report: WorldLintReport, maxItems = 12): string {
	const header = `世界观体检检出 ${report.errorCount} 个错误、${report.warningCount} 个警告（共扫描 ${report.scannedFiles} 份档案）。请按以下定位逐条核实并修复，修正数值变动时走 wenyou_world_state，改完后再跑一遍 wenyou_lint_world 确认清零：`;
	const lines = report.issues.slice(0, maxItems).map((item, idx) => {
		const loc = item.line ? `${item.relPath}:${item.line}` : item.relPath;
		const diff =
			item.expected || item.actual ? `（期望 ${item.expected ?? "-"}，实测 ${item.actual ?? "-"}）` : "";
		return `${idx + 1}. [${formatLintRuleLabel(item.ruleId)}] ${loc} — ${item.message}${diff}`;
	});
	if (report.issues.length > maxItems) {
		lines.push(`（其余 ${report.issues.length - maxItems} 条请先调 wenyou_lint_world 查看全量清单）`);
	}
	return [header, ...lines].join("\n");
}

function isPreviewableCanonPath(relPath: string): boolean {
	return relPath.startsWith("01-设定与国力实册/") || relPath.startsWith("04-编年史与条约/");
}

type WorldValueEdit = Omit<
	Parameters<ReturnType<typeof getExecutionApi>["wenyouCorrectWorldValue"]>[0],
	"cwd" | "version" | "value"
>;
type SaveWorldValue = (edit: WorldValueEdit, value: string) => Promise<void>;

function EditableWorldValue({
	label,
	value,
	edit,
	save,
	children,
}: {
	label: string;
	value: string | number;
	edit: WorldValueEdit;
	save: SaveWorldValue;
	children: React.ReactNode;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const saveAtEditStart = useRef(save);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	if (draft === null)
		return (
			<span className="inline-flex flex-wrap items-center gap-1.5">
				{children}
				<button
					type="button"
					className="rounded border border-border px-1.5 py-0.5 text-ui-10 text-accent"
					aria-label={`修改${label}`}
					onClick={() => {
						saveAtEditStart.current = save;
						setError("");
						setDraft(String(value));
					}}
				>
					修改
				</button>
			</span>
		);
	return (
		<form
			className="inline-flex flex-wrap items-center gap-1.5"
			onSubmit={async (event) => {
				event.preventDefault();
				setSaving(true);
				setError("");
				try {
					await saveAtEditStart.current(edit, draft);
					setDraft(null);
				} catch (reason) {
					setError(reason instanceof Error ? reason.message : String(reason));
				} finally {
					setSaving(false);
				}
			}}
		>
			<input
				aria-label={label}
				type="text"
				inputMode={edit.kind === "era" ? "text" : "decimal"}
				value={draft}
				required
				disabled={saving}
				onChange={(event) => setDraft(event.target.value)}
				className="w-28 rounded border border-border bg-surface px-1.5 py-0.5 text-ui-12 text-ink"
			/>
			<button
				type="submit"
				disabled={saving || !draft.trim() || draft.trim() === String(value)}
				className="text-ui-11 text-accent"
			>
				保存
			</button>
			<button
				type="button"
				disabled={saving}
				onClick={() => setDraft(null)}
				className="text-ui-11 text-ink-dim"
			>
				取消
			</button>
			{error && (
				<span role="alert" className="text-ui-11 text-rose-600">
					{error}
				</span>
			)}
		</form>
	);
}

function EntityStateRow({ entity, save }: { entity: WorldEntityState; save: SaveWorldValue }) {
	const metricEntries = Object.entries(entity.metrics);
	return (
		<SourceHoverTrigger sourceIds={entity.sourceRefs} fallbackQuery={entity.name} className="px-3.5 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="text-ui-13 font-medium text-ink">{entity.name}</span>
					<span className="rounded-full border border-border bg-hover px-2 py-0.2 text-ui-10 text-ink-dim">
						{ENTITY_KIND_LABEL[entity.kind] ?? entity.kind}
					</span>
					{entity.status && entity.status !== "active" && (
						<span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.2 text-ui-10 text-amber-700 dark:text-amber-300">
							{entity.status}
						</span>
					)}
				</div>
				<span className="font-mono text-ui-10 text-ink-faint">
					{entity.id}
					{entity.birthYear !== undefined ? ` · 生于 ${entity.birthYear}` : ""}
				</span>
			</div>
			{metricEntries.length > 0 ? (
				<div className="mt-1.5 flex flex-wrap gap-1.5">
					{metricEntries.map(([key, metric]) => (
						<span
							key={key}
							className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-mono text-ui-11 text-ink-2"
						>
							<EditableWorldValue
								label={`${entity.name}的${metric.label || key}`}
								value={metric.value}
								edit={{ kind: "metric", id: entity.id, metric: key }}
								save={save}
							>
								{formatEntityMetricText(key, metric)}
							</EditableWorldValue>
						</span>
					))}
				</div>
			) : (
				<p className="mt-1 text-ui-11 text-ink-faint">暂无登记指标</p>
			)}
			{entity.notes && <p className="mt-1 text-ui-11 text-ink-dim">{entity.notes}</p>}
		</SourceHoverTrigger>
	);
}

function LintIssueRow({
	issue,
	onOpenCanon,
}: {
	issue: WorldLintIssue;
	onOpenCanon: (relPath: string) => void;
}) {
	const sevClass =
		issue.severity === "error"
			? "border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300"
			: issue.severity === "warning"
				? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300"
				: "border-border bg-hover text-ink-dim";
	const sevLabel = issue.severity === "error" ? "错误" : issue.severity === "warning" ? "警告" : "提示";
	const loc = issue.line ? `${issue.relPath}:${issue.line}` : issue.relPath;
	const canPreview = isPreviewableCanonPath(issue.relPath);

	return (
		<div className="px-3.5 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className={`rounded-full border px-2 py-0.2 text-ui-10 font-medium ${sevClass}`}>
						{sevLabel}
					</span>
					<span className="text-ui-11 font-medium text-ink-2">{formatLintRuleLabel(issue.ruleId)}</span>
				</div>
				{canPreview ? (
					<button
						type="button"
						onClick={() => onOpenCanon(issue.relPath)}
						className="font-mono text-ui-11 text-accent hover:underline"
						title="点击在「设定档案」页签打开原文"
					>
						{loc}
					</button>
				) : (
					<span className="font-mono text-ui-11 text-ink-faint">{loc}</span>
				)}
			</div>
			<p className="mt-1 select-text text-ui-12 leading-relaxed text-ink">{issue.message}</p>
			{(issue.expected || issue.actual) && (
				<div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-ui-11 text-ink-dim">
					{issue.expected && <span>期望：{issue.expected}</span>}
					{issue.actual && <span>实测：{issue.actual}</span>}
				</div>
			)}
			{issue.snippet && (
				<p className="mt-1 truncate font-mono text-ui-11 text-ink-faint" title={issue.snippet}>
					原文：{issue.snippet}
				</p>
			)}
			{issue.suggestion && <p className="mt-1 text-ui-11 text-ink-dim">建议：{issue.suggestion}</p>}
		</div>
	);
}

/** Tab 4 — 设定与编年史（设定档案只读速览 / 结构化核心硬状态 / 0-Token 世界观体检） */
export function ProposalsExportPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const worldLintReport = useWenyouCanvasStore((s) => s.worldLintReport);
	const worldLintScope = useWenyouCanvasStore((s) => s.worldLintScope);
	const lintingWorld = useWenyouCanvasStore((s) => s.lintingWorld);
	const worldLintError = useWenyouCanvasStore((s) => s.worldLintError);
	const runWorldLint = useWenyouCanvasStore((s) => s.runWorldLint);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);

	const [subView, setSubView] = useState<Tab4SubView>("docs");
	const [previewDocPath, setPreviewDocPath] = useState<string | null>(null);
	const [previewDocContent, setPreviewDocContent] = useState<string | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const previewRequestSeqRef = useRef(0);
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;

	const canonDocs = overview?.canonDocs ?? [];
	const worldState = overview?.worldState ?? null;
	const saveWorldValue: SaveWorldValue = async (edit, value) => {
		if (!cwd || !worldState || cwdRef.current !== cwd) throw new Error("工作区已切换，请重新打开面板。");
		await getExecutionApi(cwd).wenyouCorrectWorldValue({
			cwd,
			version: worldState.updatedAt,
			...edit,
			value,
		});
		if (cwdRef.current === cwd) {
			await refreshOverview(cwd, { silent: true });
		}
	};
	const entities = worldState ? Object.values(worldState.entities) : [];
	const clocks = worldState?.clocks ?? [];
	const forbiddenTerms = worldState?.constraints?.forbiddenTerms ?? [];
	const formulas = worldState?.formulas ? Object.entries(worldState.formulas) : [];
	const lintIssueTotal = worldLintReport ? worldLintReport.errorCount + worldLintReport.warningCount : 0;

	const loadCanonDoc = useCallback(async (targetCwd: string, relPath: string) => {
		const seq = ++previewRequestSeqRef.current;
		setPreviewLoading(true);
		setPreviewError(null);
		try {
			const res = await getExecutionApi(targetCwd).wenyouReadCanonDoc({
				cwd: targetCwd,
				relPath,
			});
			if (seq !== previewRequestSeqRef.current || cwdRef.current !== targetCwd) return;
			setPreviewDocContent(res.content);
			setPreviewError(null);
		} catch (error) {
			if (seq !== previewRequestSeqRef.current || cwdRef.current !== targetCwd) return;
			const msg = error instanceof Error ? error.message : String(error);
			setPreviewDocContent(null);
			setPreviewError(msg);
			pushExtensionToast("error", `读取档案失败：${msg}`, "司命");
		} finally {
			if (seq === previewRequestSeqRef.current) {
				setPreviewLoading(false);
			}
		}
	}, []);

	// 切换世界时清空档案预览与在途请求
	useEffect(() => {
		void cwd;
		previewRequestSeqRef.current += 1;
		setPreviewDocPath(null);
		setPreviewDocContent(null);
		setPreviewError(null);
		setPreviewLoading(false);
	}, [cwd]);

	const handleOpenCanonDoc = async (relPath: string) => {
		if (!cwd) return;
		setSubView("docs");
		setPreviewDocPath(relPath);
		setPreviewDocContent(null);
		setPreviewError(null);
		await loadCanonDoc(cwd, relPath);
	};

	const handlePromptExtractState = () => {
		fillWenyouPrompt(
			'请读取 01-设定与国力实册/ 现有文档，调用 wenyou_world_state({ action: "upsert", ... }) 将当前纪年与历法换算（calendar）、公开时钟（clocks）、各国与领袖硬数值（entities）以及禁用概念约束（constraints.forbiddenTerms）整理沉淀进 world-state.json 单一真相源，完成后顺手调用 wenyou_lint_world 检查一致性。',
			"archive-export",
		);
	};

	const handlePromptSettleTurn = () => {
		fillWenyouPrompt(
			'请先调用 wenyou_world_state({ action: "read" }) 核对当前硬数值基线，再用 wenyou_world_state({ action: "settle", dryRun: true, operations: [...] }) 试算本轮财政、兵力、健康或时钟变动，确认无误后正式落盘并同步写入 rolling-ledger.json。',
			"archive-export",
		);
	};

	const handlePromptFixLint = () => {
		if (!worldLintReport) return;
		fillWenyouPrompt(buildLintFixPrompt(worldLintReport), "archive-export");
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			{/* 顶工具条：三子视图切换 + 0 Token 体检入口 */}
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
				<div className="flex items-center gap-1 rounded-lg bg-hover p-0.5">
					<button
						type="button"
						onClick={() => setSubView("docs")}
						className={`rounded-md px-2.5 py-1 text-ui-12 font-medium transition-colors ${
							subView === "docs" ? "bg-canvas text-ink shadow-soft" : "text-ink-dim hover:text-ink"
						}`}
					>
						设定档案 ({canonDocs.length})
					</button>
					<button
						type="button"
						onClick={() => setSubView("state")}
						className={`rounded-md px-2.5 py-1 text-ui-12 font-medium transition-colors ${
							subView === "state" ? "bg-canvas text-ink shadow-soft" : "text-ink-dim hover:text-ink"
						}`}
					>
						核心状态{entities.length > 0 ? ` (${entities.length})` : ""}
					</button>
					<button
						type="button"
						onClick={() => {
							setSubView("lint");
							if (!worldLintReport && !lintingWorld) {
								void runWorldLint(worldLintScope);
							}
						}}
						className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-ui-12 font-medium transition-colors ${
							subView === "lint" ? "bg-canvas text-ink shadow-soft" : "text-ink-dim hover:text-ink"
						}`}
					>
						<span>世界观体检</span>
						{worldLintReport && (
							<span
								className={`rounded-full px-1.5 font-mono text-ui-10 font-semibold ${
									lintIssueTotal > 0
										? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
										: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
								}`}
							>
								{lintIssueTotal > 0 ? lintIssueTotal : "通过"}
							</span>
						)}
					</button>
				</div>

				<button
					type="button"
					disabled={lintingWorld || !cwd}
					onClick={() => {
						setSubView("lint");
						void runWorldLint(worldLintScope);
					}}
					className="rounded-lg border border-border px-2.5 py-1 text-ui-12 text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink disabled:opacity-50"
					title="0 Token 确定性检查禁用词残留、历法换算、出生年年龄与跨文件硬数值一致性"
				>
					{lintingWorld ? "体检中…" : "一键体检"}
				</button>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
				{subView === "docs" ? (
					<div className="space-y-3">
						<p className="text-ui-12 text-ink-dim">
							只读浏览 <code className="font-mono">01-设定与国力实册/</code> 与{" "}
							<code className="font-mono">04-编年史与条约/</code> 下的档案文档：
						</p>
						{canonDocs.length === 0 ? (
							<div className="py-10 text-center text-ui-12 text-ink-faint">
								当前工作区暂无设定实册或编年史文档。
							</div>
						) : (
							<div className="divide-y divide-border rounded-xl border border-border bg-surface">
								{canonDocs.map((doc) => (
									<button
										key={doc.relPath}
										type="button"
										onClick={() => void handleOpenCanonDoc(doc.relPath)}
										className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors ${
											previewDocPath === doc.relPath ? "bg-accent/8" : "hover:bg-hover/70"
										}`}
									>
										<div className="min-w-0">
											<p className="truncate text-ui-13 font-medium text-ink">{doc.title}</p>
											<p className="truncate font-mono text-ui-11 text-ink-faint">{doc.relPath}</p>
										</div>
										<span className="shrink-0 rounded-full border border-border bg-hover px-2 py-0.5 text-ui-10 text-ink-dim">
											{doc.kind === "setting" ? "设定实册" : "编年史"}
										</span>
									</button>
								))}
							</div>
						)}

						{previewDocPath && (
							<div className="space-y-2 border-t border-border pt-3">
								<div className="flex items-center justify-between text-ui-11 text-ink-dim">
									<span className="font-mono">{previewDocPath}</span>
								</div>
								{previewLoading ? (
									<p className="py-6 text-center text-ui-12 text-ink-faint">读取中…</p>
								) : previewError ? (
									<div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-ui-12 text-amber-700 dark:text-amber-300">
										读取档案失败：{previewError}
									</div>
								) : previewDocContent !== null ? (
									<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-surface p-3.5 text-ui-12 leading-relaxed text-ink select-text">
										{previewDocContent}
									</pre>
								) : null}
							</div>
						)}
					</div>
				) : subView === "state" ? (
					worldState ? (
						<div className="space-y-4">
							{/* 纪年与快捷操作 */}
							<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3.5 py-3">
								<div className="space-y-0.5">
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-ui-14 font-semibold text-ink">
											<EditableWorldValue
												key={cwd}
												label="当前纪年"
												value={worldState.calendar.currentEra}
												edit={{ kind: "era" }}
												save={saveWorldValue}
											>
												{worldState.calendar.currentEra}
											</EditableWorldValue>
										</span>
										<span className="rounded-full bg-hover px-2 py-0.5 font-mono text-ui-11 text-ink-dim">
											<EditableWorldValue
												key={cwd}
												label="当前回合"
												value={worldState.calendar.currentTurn}
												edit={{ kind: "turn" }}
												save={saveWorldValue}
											>
												第 {worldState.calendar.currentTurn} 回合
											</EditableWorldValue>
										</span>
										{worldState.calendar.baseYear !== undefined && (
											<span className="font-mono text-ui-11 text-ink-faint">
												基准年 {worldState.calendar.baseYear}
											</span>
										)}
									</div>
									{worldState.calendar.eraSystems && worldState.calendar.eraSystems.length > 0 && (
										<p className="text-ui-11 text-ink-dim">
											历法换算：
											{worldState.calendar.eraSystems.map((s) => `${s.name}(+${s.offsetToBase})`).join(" · ")}
										</p>
									)}
								</div>
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										onClick={handlePromptSettleTurn}
										className="rounded-lg bg-ink px-2.5 py-1 text-ui-11 font-medium text-on-ink transition-opacity hover:opacity-90"
									>
										确定性结算
									</button>
									<button
										type="button"
										onClick={handlePromptExtractState}
										className="rounded-lg border border-border px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
									>
										同步更新
									</button>
								</div>
							</div>

							{/* 公开与暗线时钟 */}
							{clocks.length > 0 && (
								<section className="space-y-2">
									<h3 className="text-ui-12 font-semibold text-ink">局势时钟 ({clocks.length})</h3>
									<div className="divide-y divide-border rounded-xl border border-border bg-surface">
										{clocks.map((clock) => {
											const pct =
												clock.max > 0 ? Math.min(100, Math.max(0, (clock.current / clock.max) * 100)) : 0;
											return (
												<SourceHoverTrigger
													key={`${cwd}:${clock.id}`}
													sourceIds={clock.sourceRefs}
													fallbackQuery={clock.title}
													className="space-y-1.5 px-3.5 py-2.5"
												>
													<div className="flex items-center justify-between gap-2 text-ui-12">
														<span className="font-medium text-ink">
															{clock.visibility === "secret" && (
																<span className="mr-1.5 text-ui-10 text-amber-600 dark:text-amber-400">
																	[暗线]
																</span>
															)}
															{clock.title}
														</span>
														<span className="font-mono text-ui-11 text-ink-dim">
															<EditableWorldValue
																label={`${clock.title}进度`}
																value={clock.current}
																edit={{ kind: "clock", id: clock.id }}
																save={saveWorldValue}
															>
																{clock.current} / {clock.max}
															</EditableWorldValue>
														</span>
													</div>
													<div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
														<div
															className="h-full rounded-full bg-accent transition-all"
															style={{ width: `${pct}%` }}
														/>
													</div>
													{clock.note && <p className="text-ui-11 text-ink-faint">{clock.note}</p>}
												</SourceHoverTrigger>
											);
										})}
									</div>
								</section>
							)}

							{/* 实体硬数值列表 */}
							<section className="space-y-2">
								<h3 className="text-ui-12 font-semibold text-ink">核心实体硬数值 ({entities.length})</h3>
								{entities.length === 0 ? (
									<p className="text-ui-12 text-ink-faint">尚未登记国家或人物硬数值。</p>
								) : (
									<div className="divide-y divide-border rounded-xl border border-border bg-surface">
										{entities.map((entity) => (
											<EntityStateRow key={`${cwd}:${entity.id}`} entity={entity} save={saveWorldValue} />
										))}
									</div>
								)}
							</section>

							{/* 次要规则信息折叠（控制首屏密度） */}
							{(forbiddenTerms.length > 0 || formulas.length > 0) && (
								<details className="rounded-xl border border-border bg-surface px-3.5 py-2.5 text-ui-12">
									<summary className="cursor-pointer select-none font-medium text-ink-2">
										校验约束与结算公式（禁用词 {forbiddenTerms.length} · 公式 {formulas.length}）
									</summary>
									<div className="mt-2.5 space-y-2.5 border-t border-border pt-2.5">
										{forbiddenTerms.length > 0 && (
											<div className="space-y-1">
												<p className="text-ui-11 font-medium text-ink-dim">禁用概念词表</p>
												<div className="flex flex-wrap gap-1.5">
													{forbiddenTerms.map((rule) => (
														<span
															key={rule.term}
															title={rule.reason}
															className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-ui-11 text-rose-700 dark:text-rose-300"
														>
															{rule.term}
														</span>
													))}
												</div>
											</div>
										)}
										{formulas.length > 0 && (
											<div className="space-y-1">
												<p className="text-ui-11 font-medium text-ink-dim">已注册确定性公式</p>
												{formulas.map(([key, def]) => (
													<div key={key} className="text-ui-11 text-ink-2">
														<span className="font-medium text-ink">{def.label || key}</span>：
														<code className="font-mono text-ink-dim">{def.expression}</code>
													</div>
												))}
											</div>
										)}
									</div>
								</details>
							)}
						</div>
					) : (
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
							<p className="text-ui-14 font-medium text-ink">尚未建立结构化世界真相源</p>
							<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
								将纪年历法、公开时钟、各国/领袖硬数值与禁用概念沉淀到{" "}
								<code className="font-mono">world-state.json</code>，避免在多份 Markdown 中重复手抄数字漂移。
							</p>
							<button
								type="button"
								onClick={handlePromptExtractState}
								className="rounded-lg bg-ink px-3.5 py-1.5 text-ui-12 font-medium text-on-ink transition-opacity hover:opacity-90"
							>
								让司命提取核心状态
							</button>
						</div>
					)
				) : (
					/* 世界观体检（World Lint）视图 */
					<div className="space-y-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1">
								{LINT_SCOPE_OPTIONS.map((opt) => {
									const active = worldLintScope === opt.value;
									return (
										<button
											key={opt.value}
											type="button"
											disabled={lintingWorld}
											onClick={() => void runWorldLint(opt.value)}
											className={`rounded-full border px-2.5 py-0.5 text-ui-11 transition-colors ${
												active
													? "border-accent bg-accent/12 font-medium text-accent"
													: "border-border text-ink-dim hover:bg-hover hover:text-ink"
											}`}
										>
											{opt.label}
										</button>
									);
								})}
							</div>
							{worldLintReport && lintIssueTotal > 0 && (
								<button
									type="button"
									onClick={handlePromptFixLint}
									className="rounded-lg bg-ink px-2.5 py-1 text-ui-11 font-medium text-on-ink transition-opacity hover:opacity-90"
								>
									让司命按清单修复
								</button>
							)}
						</div>

						{worldLintError && (
							<div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-ui-12 text-rose-700 dark:text-rose-300">
								体检执行失败：{worldLintError}
							</div>
						)}

						{lintingWorld && !worldLintReport ? (
							<div className="py-10 text-center text-ui-12 text-ink-faint">正在扫描工作区档案…</div>
						) : !worldLintReport ? (
							<div className="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
								<p className="text-ui-13 font-medium text-ink">0-Token 确定性世界观体检</p>
								<p className="max-w-sm text-ui-12 text-ink-dim">
									自动检测禁用概念残留、中/阿数字多历法换算矛盾、人物出生年与年龄、指标上下界及跨文件数值漂移。
								</p>
								<button
									type="button"
									onClick={() => void runWorldLint(worldLintScope)}
									className="rounded-lg bg-ink px-3.5 py-1.5 text-ui-12 font-medium text-on-ink transition-opacity hover:opacity-90"
								>
									开始体检
								</button>
							</div>
						) : (
							<>
								<div
									className={`rounded-xl border px-3.5 py-2.5 text-ui-12 ${
										worldLintReport.ok
											? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
											: "border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200"
									}`}
								>
									{worldLintReport.ok ? (
										<span>
											体检通过：共扫描 {worldLintReport.scannedFiles} 份档案，0 错误 / 0 警告
											{worldLintReport.hasWorldState
												? "（已对照 world-state.json 真相源）"
												: "（未建 world-state.json，仅跑历法基础检查）"}
											。
										</span>
									) : (
										<span>
											检出 <strong>{worldLintReport.errorCount}</strong> 个错误、
											<strong>{worldLintReport.warningCount}</strong> 个警告（共扫描{" "}
											{worldLintReport.scannedFiles} 份档案）。
										</span>
									)}
								</div>

								{worldLintReport.issues.length > 0 && (
									<div className="divide-y divide-border rounded-xl border border-border bg-surface">
										{worldLintReport.issues.map((issue) => (
											<LintIssueRow
												key={`${issue.ruleId}-${issue.relPath}-${issue.line ?? 0}-${issue.column ?? 0}-${issue.message}`}
												issue={issue}
												onOpenCanon={(relPath) => void handleOpenCanonDoc(relPath)}
											/>
										))}
									</div>
								)}
							</>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
