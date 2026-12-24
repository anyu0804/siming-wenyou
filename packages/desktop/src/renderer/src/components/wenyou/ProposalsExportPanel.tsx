import type {
	WorldEntityKind,
	WorldEntityState,
	WorldLintIssue,
	WorldLintReport,
	WorldLintRuleId,
	WorldLintScope,
	WorldMetricState,
} from "@percho/shared";
import MarkdownRender, { type NodeComponentProps, setCustomComponents } from "markstream-react";
import "markstream-react/index.css";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useT } from "../../i18n";
import { useThemeStore } from "../../stores/theme";
import { pushExtensionToast } from "../../stores/toasts";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { markdownParseOptions } from "../chat/markdown-parse-options";
import { SourceHoverTrigger } from "./SourceHoverPreview";
import { createSourceNotes, parseSourceLinkSegments } from "./SourceNotes";

// 档案是只读史料。保留 Markdown 层次和原文引用，不执行 HTML、访问外链或加载远程图片。
const ArchiveNotes = createContext<ReturnType<typeof createSourceNotes> | null>(null);
const ARCHIVE_RENDERER = "siming-archive";

function ArchiveText({ node }: NodeComponentProps<{ content: string }>) {
	const annotate = useContext(ArchiveNotes);
	return (
		<span className="whitespace-pre-wrap">
			{annotate && node.content.includes("[") ? annotate(node.content).body : node.content}
		</span>
	);
}

setCustomComponents(ARCHIVE_RENDERER, {
	text: ArchiveText,
	image: ({ node }: NodeComponentProps<{ alt: string }>) => (
		<span className="text-ink-dim">{node.alt || "图片"}</span>
	),
	link: ({ node }: NodeComponentProps<{ text: string }>) => <span className="font-medium">{node.text}</span>,
});

function archiveExcerpt(excerpt: string) {
	const text = parseSourceLinkSegments(excerpt)
		.map((part) => (part.kind === "text" ? part.text : ""))
		.join("")
		.trim();
	// 目录摘录最多 80 字。截到下一句或列表序号时，收在上一个完整句末。
	if (excerpt.length < 80 || !text) return text;
	return text.match(/^.*[。！？][」』”’）】]*/u)?.[0] ?? `${text}…`;
}

function ArchiveDocument({ text }: { text: string }) {
	const isDark = useThemeStore((state) => state.resolved === "dark");
	const annotate = useMemo(() => createSourceNotes(undefined, text), [text]);
	return (
		<article className="markdown-body wy-card mx-auto max-w-[48rem] break-words px-7 py-6 text-ui-14 leading-[1.9] text-ink select-text">
			<ArchiveNotes.Provider value={annotate}>
				<MarkdownRender
					content={text}
					final
					htmlPolicy="escape"
					customId={ARCHIVE_RENDERER}
					parseOptions={markdownParseOptions}
					renderCodeBlocksAsPre
					isDark={isDark}
					fade={false}
					smoothStreaming={false}
					deferNodesUntilVisible={false}
				/>
			</ArchiveNotes.Provider>
		</article>
	);
}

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
	const field = useRef<HTMLInputElement>(null);
	const editing = draft !== null;
	useEffect(() => {
		if (editing) {
			field.current?.focus();
			field.current?.select();
		}
	}, [editing]);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	if (draft === null)
		return (
			<button
				type="button"
				className="rounded-md px-1 py-0.5 text-left tabular-nums transition-colors hover:bg-hover hover:text-accent focus-visible:bg-hover focus-visible:text-accent"
				aria-label={`修改${label}`}
				title={`点击修改${label}`}
				onClick={() => {
					saveAtEditStart.current = save;
					setError("");
					setDraft(String(value));
				}}
			>
				{children}
			</button>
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
				ref={field}
				aria-label={label}
				type="text"
				inputMode={edit.kind === "era" ? "text" : "decimal"}
				value={draft}
				required
				disabled={saving}
				onChange={(event) => setDraft(event.target.value)}
				className="wy-field w-28 tabular-nums"
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						setDraft(null);
					}
				}}
			/>
			<button
				type="submit"
				disabled={saving || !draft.trim() || draft.trim() === String(value)}
				className="wy-btn"
			>
				保存
			</button>
			<button type="button" disabled={saving} onClick={() => setDraft(null)} className="wy-btn">
				取消
			</button>
			{error && (
				<span role="alert" className="text-ui-11 text-err">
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
					<span className="text-ui-11 text-ink-dim">{ENTITY_KIND_LABEL[entity.kind] ?? entity.kind}</span>
					{entity.status && entity.status !== "active" && (
						<span className="wy-status" data-tone="warn">
							{entity.status}
						</span>
					)}
				</div>
				{entity.birthYear !== undefined && (
					<span className="tabular-nums text-ui-11 text-ink-dim">生于 {entity.birthYear}</span>
				)}
			</div>
			{metricEntries.length > 0 ? (
				<div className="mt-1.5 flex flex-wrap gap-1.5">
					{metricEntries.map(([key, metric]) => (
						<span key={key} className="inline-flex items-center text-ui-13 text-ink-2">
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

/** Tab 4 — 设定与编年史（设定档案只读速览 / 结构化核心硬状态 / 世界观体检） */
export function ProposalsExportPanel() {
	const t = useT();
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const pendingCanonDoc = useWenyouCanvasStore((s) => s.pendingCanonDoc);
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

	const handleOpenCanonDoc = useCallback(async (relPath: string) => {
		if (!cwd) return;
		setSubView("docs");
		setPreviewDocPath(relPath);
		setPreviewDocContent(null);
		setPreviewError(null);
		await loadCanonDoc(cwd, relPath);
	}, [cwd, loadCanonDoc]);

	useEffect(() => {
		if (!pendingCanonDoc || !cwd || pendingCanonDoc.cwd !== cwd) return;
		// 一次性消费搜索直跳请求，离开世界或重新打开档案页时不会重复加载旧文档。
		if (useWenyouCanvasStore.getState().pendingCanonDoc !== pendingCanonDoc) return;
		useWenyouCanvasStore.setState({ pendingCanonDoc: null });
		void handleOpenCanonDoc(pendingCanonDoc.relPath);
	}, [cwd, pendingCanonDoc, handleOpenCanonDoc]);

	const handlePromptExtractState = () => {
		fillWenyouPrompt(
			'请读取设定与国力实册，调用 wenyou_world_state({ action: "upsert", ... }) 将当前纪年与历法换算（calendar）、公开时钟（clocks）、各国与领袖硬数值（entities）以及禁用概念约束（constraints.forbiddenTerms）整理为核心状态，完成后顺手调用 wenyou_lint_world 检查一致性。',
			"archive-export",
		);
	};

	const handlePromptSettleTurn = () => {
		fillWenyouPrompt(
			'请先调用 wenyou_world_state({ action: "read" }) 核对当前硬数值基线，再用 wenyou_world_state({ action: "settle", dryRun: true, operations: [...] }) 试算本轮财政、兵力、健康或时钟变动，确认无误后保存并同步更新滚动台账。',
			"archive-export",
		);
	};

	const handlePromptFixLint = () => {
		if (!worldLintReport) return;
		fillWenyouPrompt(buildLintFixPrompt(worldLintReport), "archive-export");
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="wy-toolbar">
				<button
					type="button"
					className="wy-btn"
					aria-pressed={subView === "docs"}
					onClick={() => setSubView("docs")}
				>
					设定档案 ({canonDocs.length})
				</button>
				<button
					type="button"
					className="wy-btn"
					aria-pressed={subView === "state"}
					onClick={() => setSubView("state")}
				>
					核心状态{entities.length > 0 ? ` (${entities.length})` : ""}
				</button>
				<button
					type="button"
					className="wy-btn"
					aria-pressed={subView === "lint"}
					onClick={() => {
						setSubView("lint");
						if (!worldLintReport && !lintingWorld) void runWorldLint(worldLintScope);
					}}
				>
					世界观体检
					{worldLintReport && (
						<span className="wy-status" data-tone={lintIssueTotal > 0 ? "warn" : "ok"}>
							{lintIssueTotal || "通过"}
						</span>
					)}
				</button>
				{previewDocPath && subView === "docs" ? (
					<button
						type="button"
						className="wy-btn ml-auto"
						onClick={() => {
							previewRequestSeqRef.current++;
							setPreviewDocPath(null);
							setPreviewDocContent(null);
							setPreviewLoading(false);
						}}
					>
						返回目录
					</button>
				) : (
					<button
						type="button"
						className="wy-btn ml-auto"
						disabled={lintingWorld || !cwd}
						onClick={() => {
							setSubView("lint");
							void runWorldLint(worldLintScope);
						}}
						title="在本地检查禁用词、历法、人物年龄与档案数值"
					>
						{lintingWorld ? "体检中…" : "一键体检"}
					</button>
				)}
			</div>

			<div
				key={subView === "docs" ? previewDocPath : subView}
				className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
			>
				{subView === "docs" ? (
					<div className="mx-auto max-w-[48rem] space-y-3">
						{previewDocPath ? (
							<>
								<details className="text-ui-11 text-ink-dim">
									<summary className="cursor-pointer">档案详情</summary>
									<code className="select-text break-all">{previewDocPath}</code>
								</details>
								{previewLoading ? (
									<p className="py-6 text-center text-ui-12 text-ink-dim">读取中…</p>
								) : previewError ? (
									<p role="alert" className="wy-card p-4 text-ui-12 text-err">
										读取档案失败：{previewError}
									</p>
								) : previewDocContent !== null ? (
									<ArchiveDocument text={previewDocContent} />
								) : null}
							</>
						) : !canonDocs.length ? (
							<p className="py-10 text-center text-ui-13 text-ink-dim">还没有设定实册或编年史。</p>
						) : (
							<div className="wy-card overflow-hidden">
								{canonDocs.map((doc, idx) => (
									<div key={doc.relPath}>
										{idx > 0 && <div className="fade-rule" />}
										<button
											type="button"
											onClick={() => void handleOpenCanonDoc(doc.relPath)}
											className="block w-full space-y-1.5 px-5 py-4 text-left transition-colors hover:bg-hover"
										>
											<span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
												<span className="wy-title min-w-0 truncate text-ui-15 font-medium text-ink">
													{doc.title}
												</span>
												<span className="min-w-0 truncate text-ui-11 text-ink-dim">
													{[
														doc.kind === "setting" ? t("wenyou.setting") : t("wenyou.chronicle"),
														doc.era && !doc.title.includes(doc.era) ? doc.era : null,
														doc.turn != null ? t("wenyou.turn", { turn: doc.turn }) : null,
													]
														.filter(Boolean)
														.join(" · ")}
												</span>
											</span>
											{doc.excerpt && (
												<span className="line-clamp-2 break-words text-ui-13 leading-relaxed text-ink-2">
													{archiveExcerpt(doc.excerpt)}
												</span>
											)}
										</button>
									</div>
								))}
							</div>
						)}
					</div>
				) : subView === "state" ? (
					worldState ? (
						<div className="mx-auto max-w-[48rem] space-y-4">
							{/* 纪年与快捷操作 */}
							<div className="flex flex-wrap items-center justify-between gap-2 wy-card px-3.5 py-3">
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
										<span className="tabular-nums text-ui-12 text-ink-dim">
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
									<button type="button" onClick={handlePromptSettleTurn} className="wy-primary">
										本轮结算
									</button>
									<button type="button" onClick={handlePromptExtractState} className="wy-btn">
										同步更新
									</button>
								</div>
							</div>

							{/* 公开与暗线时钟 */}
							{clocks.length > 0 && (
								<section className="space-y-2">
									<h3 className="wy-title text-ui-14 font-semibold text-ink">局势时钟 ({clocks.length})</h3>
									<div className="wy-card">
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
																<span className="wy-status mr-1.5" data-tone="warn">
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
								<h3 className="wy-title text-ui-14 font-semibold text-ink">国力与人物 ({entities.length})</h3>
								{entities.length === 0 ? (
									<p className="text-ui-12 text-ink-faint">尚未登记国家或人物数值。</p>
								) : (
									<div className="wy-card">
										{entities.map((entity) => (
											<EntityStateRow key={`${cwd}:${entity.id}`} entity={entity} save={saveWorldValue} />
										))}
									</div>
								)}
							</section>

							{/* 次要规则信息折叠（控制首屏密度） */}
							{(forbiddenTerms.length > 0 || formulas.length > 0) && (
								<details className="wy-card px-3.5 py-2.5 text-ui-12">
									<summary className="cursor-pointer select-none font-medium text-ink-2">
										校验约束与结算公式（禁用词 {forbiddenTerms.length} · 公式 {formulas.length}）
									</summary>
									<div className="mt-2.5 space-y-2.5 pt-2.5">
										{forbiddenTerms.length > 0 && (
											<div className="space-y-1">
												<p className="text-ui-11 font-medium text-ink-dim">禁用概念词表</p>
												<div className="flex flex-wrap gap-1.5">
													{forbiddenTerms.map((rule) => (
														<span key={rule.term} title={rule.reason} className="wy-status" data-tone="err">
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
							<p className="text-ui-14 font-medium text-ink">尚未整理核心状态</p>
							<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
								从实册中提取纪年、时钟、国力和人物数值，供推演和结算时核对。
							</p>
							<button type="button" onClick={handlePromptExtractState} className="wy-primary">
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
								<button
									type="button"
									onClick={() => void runWorldLint(worldLintScope)}
									className="wy-primary"
								>
									开始体检
								</button>
							</div>
						) : (
							<>
								<div className="wy-card px-4 py-3 text-ui-13 text-ink-2">
									{worldLintReport.ok ? (
										<span>
											体检通过：共扫描 {worldLintReport.scannedFiles} 份档案，0 错误 / 0 警告
											{worldLintReport.hasWorldState ? "（已核对核心状态）" : "（尚无核心状态，仅核对历法）"}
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
				)}
			</div>
		</div>
	);
}
