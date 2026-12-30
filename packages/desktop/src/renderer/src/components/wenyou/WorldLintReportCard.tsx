import type { WorldLintIssue, WorldLintReport, WorldLintRuleId, WorldLintScope } from "@percho/shared";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";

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

function LintIssueRow({
	issue,
	onOpenCanon,
}: {
	issue: WorldLintIssue;
	onOpenCanon: (relPath: string) => void;
}) {
	const severityTone = issue.severity === "error" ? "err" : issue.severity === "warning" ? "warn" : undefined;
	const sevLabel = issue.severity === "error" ? "错误" : issue.severity === "warning" ? "警告" : "提示";
	const docName = issue.relPath.split("/").at(-1)?.replace(/\.md$/i, "");
	const loc = issue.line ? `${docName} · 第 ${issue.line} 行` : docName;
	const canPreview = isPreviewableCanonPath(issue.relPath);

	return (
		<div className="px-3.5 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="wy-status" data-tone={severityTone}>
						{sevLabel}
					</span>
					<span className="text-ui-11 font-medium text-ink-2">{formatLintRuleLabel(issue.ruleId)}</span>
				</div>
				{canPreview ? (
					<button
						type="button"
						onClick={() => onOpenCanon(issue.relPath)}
						className="wy-btn"
						title="点击在「设定档案」页签打开原文"
					>
						{loc}
					</button>
				) : (
					<span className="font-mono text-ui-11 text-ink-faint">{loc}</span>
				)}
			</div>
			<p className="mt-1 select-text text-ui-13 leading-relaxed text-ink">{issue.message}</p>
			<details className="mt-1 text-ui-11 text-ink-dim">
				<summary className="cursor-pointer">详情</summary>
				<code className="select-text break-all">
					{issue.relPath}
					{issue.line ? `:${issue.line}` : ""}
				</code>
			</details>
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

export function WorldLintReportCard({ handleOpenCanonDoc }: { handleOpenCanonDoc: (path: string) => void }) {
	const worldLintReport = useWenyouCanvasStore((s) => s.worldLintReport);
	const worldLintScope = useWenyouCanvasStore((s) => s.worldLintScope);
	const lintingWorld = useWenyouCanvasStore((s) => s.lintingWorld);
	const worldLintError = useWenyouCanvasStore((s) => s.worldLintError);
	const runWorldLint = useWenyouCanvasStore((s) => s.runWorldLint);
	const lintIssueTotal = worldLintReport ? worldLintReport.errorCount + worldLintReport.warningCount : 0;
	const handlePromptFixLint = () => {
		if (!worldLintReport) return;
		fillWenyouPrompt(buildLintFixPrompt(worldLintReport), "archive-export");
	};

	return (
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
								className="wy-btn"
								aria-pressed={active}
							>
								{opt.label}
							</button>
						);
					})}
				</div>
				{worldLintReport && lintIssueTotal > 0 && (
					<button type="button" onClick={handlePromptFixLint} className="wy-primary">
						让司命按清单修复
					</button>
				)}
			</div>

			{worldLintError && (
				<div className="wy-card px-4 py-3 text-ui-12 text-err">体检执行失败：{worldLintError}</div>
			)}

			{lintingWorld && !worldLintReport ? (
				<div className="py-10 text-center text-ui-12 text-ink-faint">正在扫描工作区档案…</div>
			) : !worldLintReport ? (
				<div className="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
					<p className="text-ui-13 font-medium text-ink">世界观体检</p>
					<p className="max-w-sm text-ui-12 text-ink-dim">
						在本地核对禁用词、历法换算、人物年龄和各份档案中的数值。
					</p>
					<button type="button" onClick={() => void runWorldLint(worldLintScope)} className="wy-primary">
						开始体检
					</button>
				</div>
			) : (
				<>
					<div className="wy-card px-4 py-3 text-ui-13 text-ink-2">
						{worldLintReport.ok ? (
							<span>
								体检通过：共扫描 {worldLintReport.scannedFiles} 份档案，0 错误 / 0 警告
								{worldLintReport.hasWorldState ? "（已核对核心状态）" : "（尚无核心状态，仅核对历法）"}。
							</span>
						) : (
							<span>
								检出 <strong>{worldLintReport.errorCount}</strong> 个错误、
								<strong>{worldLintReport.warningCount}</strong> 个警告（共扫描 {worldLintReport.scannedFiles}{" "}
								份档案）。
							</span>
						)}
					</div>

					{worldLintReport.issues.length > 0 && (
						<div className="wy-card">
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
	);
}
