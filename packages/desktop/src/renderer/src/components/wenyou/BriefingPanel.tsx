import type {
	BriefingProgressItem,
	IntelReliability,
	RollingLedgerCategory,
	SituationBriefing,
} from "@percho/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CheckIcon, ChevronRightIcon, SearchIcon, WarningIcon } from "../icons";
import { Select } from "../ui/Select";
import { NtqqGroupBindDialog } from "./NtqqGroupBindDialog";
import { SourceHoverTrigger } from "./SourceHoverPreview";
import { createSourceNotes } from "./SourceNotes";
import { formatShortTime, isRemoteCwd, unwrapCwdPath } from "./wenyou-helpers";

type Status = { label: string; tone?: "ok" | "warn" | "err" };
const PROGRESS_STATUS_META: Record<BriefingProgressItem["status"], Status> = {
	settled: { label: "已定案", tone: "ok" },
	in_progress: { label: "推进中", tone: "warn" },
	pending_roll: { label: "待掷骰", tone: "warn" },
	blocked: { label: "受阻", tone: "err" },
};

const RELIABILITY_META: Record<IntelReliability, Status> = {
	gm_fact: { label: "GM 裁定事实", tone: "ok" },
	propaganda: { label: "单方宣传口径" },
	unconfirmed_draft: { label: "小群未定案草案", tone: "warn" },
	player_ooc: { label: "玩家 OOC" },
};

const LEDGER_CATEGORY_LABEL: Record<RollingLedgerCategory, string> = {
	fact: "事实",
	treaty: "条约",
	military: "军事",
	economy: "国力经济",
	settlement: "数值结算",
	unconfirmed_draft: "未定案草案",
};

// 证据检索按连续字串匹配，长摘要优先取首个短语，避免要求群聊逐字复述整段简报。
function briefingKeyword(text: string) {
	const phrases = text.replace(/\[[^\]]+\]/g, " ").split(/[，。！？、；：,;:\n]/);
	return (phrases.map((part) => part.trim()).find((part) => part.length >= 2) || text.trim()).slice(0, 12);
}

function annotateBriefing(briefing: SituationBriefing) {
	const ids = new Set(briefing.coveredSourceIds);
	for (const row of [...briefing.progressItems, ...briefing.intelChecks]) {
		for (const id of row.sourceRefs ?? []) ids.add(id.trim());
	}
	const annotate = createSourceNotes(ids);
	return {
		headline: annotate(briefing.headline, [], briefing.title),
		progress: briefing.progressItems.map((item) => ({
			item,
			note: annotate(item.detail, item.sourceRefs, item.title, true),
		})),
		diplomacy: annotate(briefing.diplomacySummary),
		intel: briefing.intelChecks.map((check) => ({
			check,
			note: annotate(check.verdict, check.sourceRefs, check.claim),
		})),
		strategy: annotate(briefing.strategicJudgment),
	};
}

function ProgressRow({ item, note }: ReturnType<typeof annotateBriefing>["progress"][number]) {
	const [expanded, setExpanded] = useState(false);
	const openSearch = useWenyouCanvasStore((s) => s.openSearch);
	const status = PROGRESS_STATUS_META[item.status] ?? PROGRESS_STATUS_META.in_progress;
	const keyword = briefingKeyword(item.title || item.detail);
	const statusLabel = item.status === "pending_roll" ? "待裁定 · 待掷骰" : status.label;
	const stateColor =
		item.status === "settled"
			? "bg-accent text-on-accent border-accent shadow-[0_1px_2px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]"
			: item.status === "pending_roll"
				? "border-warn/65 bg-warn/10"
				: "border-accent/80 bg-surface text-accent";
	return (
		<li className="relative pb-3.5 pl-8 last:pb-0 not-last:before:absolute not-last:before:top-6 not-last:before:bottom-[-0.75rem] not-last:before:left-[8.5px] not-last:before:w-px not-last:before:bg-border">
			<span
				role="img"
				aria-label={statusLabel}
				title={statusLabel}
				className={`absolute top-[9px] left-0 flex size-[18px] items-center justify-center overflow-hidden rounded-full border-[1.75px] transition-colors ${stateColor}`}
			>
				{item.status === "settled" && <CheckIcon size={11} />}
				{item.status === "in_progress" && <span className="absolute inset-y-0 left-0 w-1/2 bg-accent" />}
				{item.status === "blocked" && <span className="h-0.5 w-2 bg-accent" />}
			</span>
			<div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4">
				<SourceHoverTrigger
					sourceIds={note.ids}
					fallbackQuery={keyword}
					highlightQuote={item.detail}
					expanded={expanded}
					onClick={() => setExpanded(!expanded)}
					className="flex min-h-9 min-w-0 items-center gap-2 text-left text-ui-15 font-semibold text-ink transition-colors hover:text-accent"
				>
					<span className="break-words">{note.heading}</span>
					<ChevronRightIcon
						size={16}
						className={`shrink-0 text-ink-faint transition-transform duration-150 ${expanded ? "rotate-90 text-accent" : ""}`}
					/>
				</SourceHoverTrigger>
				<div className="ml-auto flex max-w-full flex-wrap items-center gap-1">
					{note.ids.length ? (
						note.links
					) : (
						<SourceHoverTrigger
							fallbackQuery={keyword}
							onClick={() => openSearch(keyword)}
							className="rounded-md px-2 py-1 text-ui-15 text-accent transition-colors hover:bg-accent/10"
						>
							查原话
						</SourceHoverTrigger>
					)}
				</div>
			</div>
			{expanded && (
				<SourceHoverTrigger sourceIds={note.ids} fallbackQuery={keyword} highlightQuote={item.detail}>
					<p className="mt-1 rounded-xl bg-canvas/75 px-3.5 py-2.5 whitespace-pre-wrap text-ink-2">
						{note.body}
					</p>
				</SourceHoverTrigger>
			)}
		</li>
	);
}

/** Tab 1 — 局势书与台账面板 */
export function BriefingPanel() {
	const overview = useWenyouCanvasStore((s) => s.overview);
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const selectedBriefingId = useWenyouCanvasStore((s) => s.selectedBriefingId);
	const setSelectedBriefingId = useWenyouCanvasStore((s) => s.setSelectedBriefingId);
	const subView = useWenyouCanvasStore((s) => s.briefingSubView);
	const setSubView = useWenyouCanvasStore((s) => s.setBriefingSubView);
	const pullingQq = useWenyouCanvasStore((s) => s.pullingQq);
	const lastPullSummary = useWenyouCanvasStore((s) => s.lastPullSummary);
	const lastPullError = useWenyouCanvasStore((s) => s.lastPullError);
	const pullQqIncremental = useWenyouCanvasStore((s) => s.pullQqIncremental);
	const openSearch = useWenyouCanvasStore((s) => s.openSearch);

	const [ledgerFilter, setLedgerFilter] = useState<RollingLedgerCategory | "all">("all");
	const [bindDialogOpen, setBindDialogOpen] = useState(false);
	const [boundGroupCount, setBoundGroupCount] = useState(0);

	const rawCwd = unwrapCwdPath(cwd);
	const isLocalCampaign = Boolean(rawCwd) && !isRemoteCwd(cwd);

	useEffect(() => {
		if (bindDialogOpen) return;
		if (!isLocalCampaign || !rawCwd) {
			setBoundGroupCount(0);
			return;
		}
		let cancelled = false;
		void getPi()
			.wenyouNtqqGetCampaignBindings({ cwd: rawCwd })
			.then((list) => {
				if (!cancelled) setBoundGroupCount(list.length);
			})
			.catch(() => {
				if (!cancelled) setBoundGroupCount(0);
			});
		return () => {
			cancelled = true;
		};
	}, [isLocalCampaign, rawCwd, bindDialogOpen]);

	const briefings = overview?.briefings ?? [];
	const currentBriefing = briefings.find((b) => b.id === selectedBriefingId) ?? briefings[0] ?? null;
	const ledger = overview?.rollingLedger ?? [];
	const cursors = overview?.cursors ?? [];
	const unreported = overview?.unreportedCount;
	const pullIssue = lastPullError ?? lastPullSummary?.ntqqWarning;

	const [showGroups, setShowGroups] = useState(false);
	const notes = useMemo(
		() => (currentBriefing ? annotateBriefing(currentBriefing) : null),
		[currentBriefing],
	);
	const filteredLedger = useMemo(() => {
		if (subView !== "ledger") return [];
		const list = ledgerFilter === "all" ? ledger : ledger.filter((entry) => entry.category === ledgerFilter);
		const annotate = createSourceNotes();
		return [...list].reverse().map((entry) => ({ entry, note: annotate(entry.summary, entry.sourceRefs) }));
	}, [ledger, ledgerFilter, subView]);

	const handleGenerateBriefingPrompt = () => {
		fillWenyouPrompt(
			"请先调用 wenyou_pull_qq 拉取各群最新增量消息，结合 wenyou_read_memory 读取历史局势书、滚动台账与设定实册，梳理本轮【进度】【外交局势】【情报核查】并调用 wenyou_publish_briefing 发布结构化局势书。严禁把敌方单方宣传或小群未定案草案写成 GM 裁定事实，每条关键论断须附可点击的 [sourceId]。",
		);
	};

	const handleDraftPolicyFromBriefing = () => {
		const refTitle = currentBriefing
			? `《${currentBriefing.title}》（${currentBriefing.turnLabel}）`
			: "最新局势书";
		fillWenyouPrompt(
			`请依据${refTitle}的战略判断以及实册中的国力数据，为我起草本轮国策并通过 wenyou_write_policy_docx 生成规范 Word (.docx) 文书。建议聚焦核心大事，采用自然段编号叙事、务实落子。`,
			"policy-desk",
		);
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="wy-toolbar flex-wrap">
				<div className="wy-segmented">
					<button
						className="wy-btn"
						type="button"
						aria-pressed={subView === "briefing"}
						onClick={() => setSubView("briefing")}
					>
						局势书
					</button>
					<button
						className="wy-btn"
						type="button"
						aria-pressed={subView === "ledger"}
						onClick={() => setSubView("ledger")}
					>
						滚动台账
					</button>
				</div>
				<button
					type="button"
					className="wy-meta-pill ml-auto max-w-full flex-wrap text-ui-13 @max-[48rem]/canvas:order-last @max-[48rem]/canvas:w-full @max-[48rem]/canvas:justify-between @max-[48rem]/canvas:rounded-xl"
					aria-expanded={showGroups}
					aria-label="群聊同步详情"
					title={pullIssue}
					onClick={() => setShowGroups(!showGroups)}
				>
					<span className="inline-flex items-center gap-1 font-medium text-ink">
						{cursors.length || boundGroupCount ? `${cursors.length || boundGroupCount} 群` : "群聊"}
						<ChevronRightIcon
							size={14}
							className={`text-ink-faint transition-transform ${showGroups ? "-rotate-90" : "rotate-90"}`}
						/>
					</span>
					<span className={unreported ? "font-medium text-warn" : "text-ink-dim"} title="尚未写入局势书">
						未报 <span className="tabular-nums">{unreported ?? "—"}</span>
					</span>
					<span className="text-ink-dim tabular-nums">上次新增 {lastPullSummary?.newlyIngested ?? "—"}</span>
					<span aria-live="polite" aria-atomic="true">
						{pullIssue ? (
							<span className={`flex items-center gap-1 ${lastPullError ? "text-err" : "text-warn"}`}>
								<WarningIcon size={15} />
								{lastPullError ? "同步失败" : "QQ 同步异常"}
							</span>
						) : lastPullSummary ? (
							<span className="flex items-center gap-1 text-ok">
								<CheckIcon size={15} />
								同步成功
							</span>
						) : null}
					</span>
				</button>
				<button
					type="button"
					className="wy-btn @max-[48rem]/canvas:ml-auto"
					disabled={pullingQq}
					onClick={() => void pullQqIncremental()}
				>
					{pullingQq ? "扫描中…" : "扫描群聊"}
				</button>
				<button type="button" className="wy-primary" onClick={handleGenerateBriefingPrompt}>
					出局势书
				</button>
			</div>
			{showGroups && (
				<div className="wy-card mx-3 my-1 max-h-[35%] shrink-0 space-y-2 overflow-y-auto px-4 py-3 text-ui-15 text-ink-dim">
					<div className="flex flex-wrap items-center justify-between gap-2">
						{lastPullSummary ? (
							<span className="text-ui-13 tabular-nums">
								{formatShortTime(new Date(lastPullSummary.at).toISOString())} · 去重{" "}
								{lastPullSummary.skippedDuplicates} 条
							</span>
						) : (
							<span>群聊同步详情</span>
						)}
						{isLocalCampaign && (
							<button type="button" className="wy-btn" onClick={() => setBindDialogOpen(true)}>
								绑定 QQ 群{boundGroupCount > 0 && ` (${boundGroupCount})`}
							</button>
						)}
					</div>
					{pullIssue && (
						<p className={`break-words ${lastPullError ? "text-err" : "text-warn"}`}>{pullIssue}</p>
					)}
					{cursors.map((c) => (
						<div key={c.groupId} className="flex items-center gap-3 tabular-nums">
							<span className="min-w-0 flex-1 truncate text-ink">{c.groupName}</span>
							<span>已收 {c.totalIngested}</span>
							<span>未报 {c.unreportedCount}</span>
						</div>
					))}
				</div>
			)}
			{bindDialogOpen && <NtqqGroupBindDialog onClose={() => setBindDialogOpen(false)} />}

			<div
				key={subView === "briefing" ? currentBriefing?.id : "ledger"}
				className="min-h-0 flex-1 overflow-y-auto px-5 py-5"
			>
				{subView === "briefing" ? (
					currentBriefing && notes ? (
						<article className="wy-card mx-auto max-w-[58rem] space-y-6 break-words px-[clamp(1.25rem,4.5%,3.25rem)] py-8 text-pretty text-ui-15 leading-[1.8] text-ink-2 select-text">
							<header>
								<div className="flex items-center justify-between gap-2 text-ui-15 text-ink-dim">
									{briefings.length > 1 ? (
										<Select
											variant="ghost"
											ariaLabel="局势书期次"
											value={currentBriefing.id}
											onChange={setSelectedBriefingId}
											className="min-w-0 max-w-[75%]"
											options={briefings.map((b) => ({
												value: b.id,
												label: `${b.turnLabel} · ${b.title}`,
											}))}
										/>
									) : (
										<span>{currentBriefing.turnLabel}</span>
									)}
									<details className="min-w-0 text-right">
										<summary className="cursor-pointer hover:text-ink">详情</summary>
										<p className="break-all text-ui-13 tabular-nums">
											{currentBriefing.id} · {formatShortTime(currentBriefing.createdAt)}
										</p>
									</details>
								</div>
								<h2 className="wy-title mt-2 text-ui-28 font-semibold leading-snug text-ink">
									{notes.headline.heading}
								</h2>
								<p className="mt-2 whitespace-pre-wrap text-ink">{notes.headline.body}</p>
							</header>
							<div className="fade-rule" />
							<section className="space-y-3">
								<h3 className="wy-title text-ui-18 font-semibold text-ink">本轮进度</h3>
								{!currentBriefing.progressItems.length && <p className="text-ink-dim">暂无进度</p>}
								<ol aria-label="本轮进度">
									{notes.progress.map(({ item, note }) => (
										<ProgressRow
											key={`${item.title}-${item.detail}-${note.ids.join(",")}`}
											item={item}
											note={note}
										/>
									))}
								</ol>
							</section>
							<div className="fade-rule" />
							<section className="space-y-2">
								<h3 className="wy-title text-ui-18 font-semibold text-ink">外交局势</h3>
								<p className="whitespace-pre-wrap">{notes.diplomacy.body}</p>
							</section>
							<div className="fade-rule" />
							<section className="space-y-3">
								<h3 className="wy-title text-ui-18 font-semibold text-ink">情报核查</h3>
								{!currentBriefing.intelChecks.length && <p className="text-ink-dim">暂无待核查情报</p>}
								{notes.intel.map(({ check, note }) => {
									const status = RELIABILITY_META[check.reliability] ?? RELIABILITY_META.unconfirmed_draft;
									return (
										<SourceHoverTrigger
											key={`${check.claim}-${check.verdict}-${note.ids.join(",")}`}
											sourceIds={note.ids}
											fallbackQuery={briefingKeyword(check.claim || check.verdict)}
											highlightQuote={check.claim}
										>
											<div className="flex flex-wrap items-baseline gap-x-3">
												<strong className="font-medium text-ink">{note.heading}</strong>
												<span className="wy-status" data-tone={status.tone}>
													{status.label}
												</span>
											</div>
											<p className="whitespace-pre-wrap">{note.body}</p>
										</SourceHoverTrigger>
									);
								})}
							</section>
							<div className="fade-rule" />
							<section className="space-y-2">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<h3 className="wy-title text-ui-18 font-semibold text-ink">战略判断与建议</h3>
									<button type="button" onClick={handleDraftPolicyFromBriefing} className="wy-btn">
										据此起草国策 →
									</button>
								</div>
								<p className="whitespace-pre-wrap">{notes.strategy.body}</p>
							</section>
						</article>
					) : (overview?.totalEvidenceCount ?? 0) > 0 ? (
						<div className="flex flex-col items-center gap-3 py-14 text-center">
							<p className="wy-title text-ui-18 font-medium text-ink">
								已收录 {overview?.totalEvidenceCount} 条群聊
							</p>
							<button type="button" className="wy-btn" onClick={() => openSearch("")}>
								<SearchIcon size={17} /> 搜索群聊与概况
							</button>
						</div>
					) : (
						<div className="flex flex-col items-center gap-3 py-14 text-center">
							<p className="wy-title text-ui-18 font-medium text-ink">尚无局势书</p>
							<button
								className="wy-btn"
								type="button"
								onClick={() => (isLocalCampaign ? setBindDialogOpen(true) : setShowGroups(true))}
							>
								{isLocalCampaign ? "绑定 QQ 群" : "查看导入方法"}
							</button>
						</div>
					)
				) : (
					<div className="mx-auto max-w-[62rem] space-y-3">
						<div className="flex flex-wrap items-center gap-1">
							{(
								["all", "settlement", "fact", "treaty", "military", "economy", "unconfirmed_draft"] as const
							).map((cat) => (
								<button
									type="button"
									key={cat}
									onClick={() => setLedgerFilter(cat)}
									className="wy-btn"
									aria-pressed={ledgerFilter === cat}
								>
									{cat === "all" ? `全部 (${ledger.length})` : LEDGER_CATEGORY_LABEL[cat]}
								</button>
							))}
						</div>
						{filteredLedger.length === 0 ? (
							<p className="py-12 text-center text-ui-15 text-ink-dim">暂无相关台账记录。</p>
						) : (
							<div className="wy-card">
								{filteredLedger.map(({ entry, note }, idx) => {
									const isDraft = entry.category === "unconfirmed_draft" || entry.tag.includes("未定案草案");
									return (
										<SourceHoverTrigger
											key={entry.id}
											sourceIds={note.ids}
											fallbackQuery={briefingKeyword(entry.summary)}
											highlightQuote={entry.summary}
											className="px-4 pb-4"
										>
											{idx > 0 && <div className="fade-rule" />}
											<div className="flex flex-wrap items-center gap-3 pt-4 text-ui-15 text-ink-dim">
												<span className="wy-status" data-tone={isDraft ? "warn" : undefined}>
													{isDraft ? "未定案草案" : (LEDGER_CATEGORY_LABEL[entry.category] ?? entry.tag)}
												</span>
												{entry.faction && <span>{entry.faction}</span>}
												<details className="ml-auto text-right">
													<summary className="cursor-pointer">详情</summary>
													{formatShortTime(entry.updatedAt)}
												</details>
											</div>
											<p className="mt-1.5 select-text text-ui-15 leading-[1.8] text-ink">{note.body}</p>
											{entry.numericChanges && entry.numericChanges.length > 0 && (
												<div className="mt-2 space-y-1 pt-1">
													{entry.numericChanges.map((change) => {
														const deltaText = change.delta > 0 ? `+${change.delta}` : String(change.delta);
														const deltaTone =
															change.delta > 0 ? "text-ok" : change.delta < 0 ? "text-err" : "text-ink-faint";
														return (
															<div
																key={`${entry.id}-chg-${change.targetKind}-${change.targetId}-${change.metric}-${change.before}-${change.after}-${change.reason ?? ""}`}
																className="flex flex-wrap items-baseline justify-between gap-2 text-ui-15"
															>
																<span className="text-ink-2">
																	{change.targetName} · {change.label || change.metric}
																	{change.reason ? (
																		<span className="ml-1.5 text-ink-faint">({change.reason})</span>
																	) : null}
																</span>
																<span className="font-mono text-ink">
																	{change.before} → {change.after}
																	{change.unit ?? ""}{" "}
																	<span className={`font-semibold ${deltaTone}`}>({deltaText})</span>
																	{change.clamped && (
																		<span className="ml-1 text-ui-15 text-warn">[限幅]</span>
																	)}
																</span>
															</div>
														);
													})}
												</div>
											)}
										</SourceHoverTrigger>
									);
								})}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
