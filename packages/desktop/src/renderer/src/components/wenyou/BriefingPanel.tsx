import type {
	BriefingProgressItem,
	IntelReliability,
	RollingLedgerCategory,
	SituationBriefing,
} from "@percho/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { SearchIcon } from "../icons";
import { Select } from "../ui/Select";
import { NtqqGroupBindDialog } from "./NtqqGroupBindDialog";
import { SourceHoverTrigger } from "./SourceHoverPreview";
import { createSourceNotes } from "./SourceNotes";
import { formatShortTime, isRemoteCwd, unwrapCwdPath } from "./wenyou-helpers";

type Status = { label: string; tone?: "ok" | "warn" | "err" | "accent" };
const PROGRESS_STATUS_META: Record<BriefingProgressItem["status"], Status> = {
	settled: { label: "已定案", tone: "ok" },
	in_progress: { label: "推进中", tone: "accent" },
	pending_roll: { label: "待掷骰", tone: "warn" },
	blocked: { label: "受阻", tone: "err" },
};

const RELIABILITY_META: Record<IntelReliability, Status> = {
	gm_fact: { label: "GM 裁定事实", tone: "ok" },
	propaganda: { label: "单方宣传口径", tone: "err" },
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
			note: annotate(item.detail, item.sourceRefs, item.title),
		})),
		diplomacy: annotate(briefing.diplomacySummary),
		intel: briefing.intelChecks.map((check) => ({
			check,
			note: annotate(check.verdict, check.sourceRefs, check.claim),
		})),
		strategy: annotate(briefing.strategicJudgment),
	};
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
			<div className="wy-toolbar">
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
				<button
					type="button"
					className="wy-btn ml-auto"
					aria-expanded={showGroups}
					aria-label="群聊同步详情"
					onClick={() => setShowGroups(!showGroups)}
				>
					{cursors.length || boundGroupCount ? `${cursors.length || boundGroupCount} 群` : "群聊"}
					{overview?.unreportedCount ? (
						<span className="wy-status" data-tone="warn">
							未报 {overview.unreportedCount}
						</span>
					) : (
						lastPullSummary && <span className="tabular-nums">+{lastPullSummary.newlyIngested}</span>
					)}
				</button>
				<button
					type="button"
					className="wy-btn"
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
				<div className="wy-card mx-3 my-1 max-h-[35%] shrink-0 space-y-2 overflow-y-auto px-4 py-3 text-ui-12 text-ink-dim">
					<div className="flex items-center justify-between gap-2">
						<span>{lastPullSummary ? `上次新增 ${lastPullSummary.newlyIngested} 条` : "群聊同步详情"}</span>
						{isLocalCampaign && (
							<button type="button" className="wy-btn" onClick={() => setBindDialogOpen(true)}>
								绑定 QQ 群{boundGroupCount > 0 && ` (${boundGroupCount})`}
							</button>
						)}
					</div>
					{cursors.map((c) => (
						<div key={c.groupId} className="flex items-center gap-3 tabular-nums">
							<span className="min-w-0 flex-1 truncate text-ink">{c.groupName}</span>
							<span>已收 {c.totalIngested}</span>
							<span>未报 {c.unreportedCount}</span>
						</div>
					))}
					<p>
						也可将 QQ 导出的 .txt、.json、.jsonl 放入世界目录的 <code>00-群聊收集/</code>，再扫描群聊。
					</p>
				</div>
			)}
			{bindDialogOpen && <NtqqGroupBindDialog onClose={() => setBindDialogOpen(false)} />}

			<div
				key={subView === "briefing" ? currentBriefing?.id : "ledger"}
				className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
			>
				{subView === "briefing" ? (
					currentBriefing && notes ? (
						<article className="wy-card mx-auto max-w-[48rem] space-y-5 break-words px-6 py-6 text-pretty text-ui-14 leading-[1.85] text-ink-2 select-text">
							<header>
								<div className="flex items-center justify-between gap-2 text-ui-12 text-ink-dim">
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
										<span className="text-accent">{currentBriefing.turnLabel}</span>
									)}
									<details className="min-w-0 text-right">
										<summary className="cursor-pointer hover:text-ink">详情</summary>
										<p className="break-all tabular-nums">
											{currentBriefing.id} · {formatShortTime(currentBriefing.createdAt)}
										</p>
									</details>
								</div>
								<h2 className="wy-title mt-2 text-ui-18 font-semibold text-ink">{notes.headline.heading}</h2>
								<p className="mt-2 whitespace-pre-wrap text-ink">{notes.headline.body}</p>
							</header>
							<div className="fade-rule" />
							<section className="space-y-3">
								<h3 className="wy-title text-ui-15 font-semibold text-ink">本轮进度</h3>
								{!currentBriefing.progressItems.length && (
									<p className="text-ui-12 text-ink-dim">本轮暂未记录进度。</p>
								)}
								{notes.progress.map(({ item, note }) => {
									const status = PROGRESS_STATUS_META[item.status] ?? PROGRESS_STATUS_META.in_progress;
									return (
										<SourceHoverTrigger
											key={`${item.title}-${item.detail}-${note.ids.join(",")}`}
											sourceIds={note.ids}
											fallbackQuery={briefingKeyword(item.title || item.detail)}
											highlightQuote={item.detail}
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
								<h3 className="wy-title text-ui-15 font-semibold text-ink">外交局势</h3>
								<p className="whitespace-pre-wrap">{notes.diplomacy.body}</p>
							</section>
							<div className="fade-rule" />
							<section className="space-y-3">
								<h3 className="wy-title text-ui-15 font-semibold text-ink">情报核查</h3>
								{!currentBriefing.intelChecks.length && (
									<p className="text-ui-12 text-ink-dim">本轮无待核查传闻或单方宣称。</p>
								)}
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
									<h3 className="wy-title text-ui-15 font-semibold text-ink">战略判断与建议</h3>
									<button type="button" onClick={handleDraftPolicyFromBriefing} className="wy-btn">
										据此起草国策 →
									</button>
								</div>
								<p className="whitespace-pre-wrap">{notes.strategy.body}</p>
							</section>
						</article>
					) : (overview?.totalEvidenceCount ?? 0) > 0 ? (
						<div className="flex flex-col items-center gap-3 py-14 text-center">
							<p className="wy-title text-ui-16 font-medium text-ink">
								已收录 {overview?.totalEvidenceCount} 条群聊
							</p>
							<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
								可直接查原话、找公报、核对裁定。仅在本地搜索，不调用模型。
							</p>
							<button type="button" className="wy-btn" onClick={() => openSearch("")}>
								<SearchIcon size={12} /> 搜索群聊与概况
							</button>
						</div>
					) : (
						<div className="flex flex-col items-center gap-3 py-14 text-center">
							<p className="wy-title text-ui-16 font-medium text-ink">尚无局势书</p>
							<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
								绑定 QQ 群或导入群聊记录，扫描后即可核对原话、整理本轮局势。
							</p>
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
					<div className="mx-auto max-w-[48rem] space-y-3">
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
							<p className="py-12 text-center text-ui-12 text-ink-dim">暂无相关台账记录。</p>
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
											<div className="flex flex-wrap items-center gap-3 pt-4 text-ui-12 text-ink-dim">
												<span className="wy-status" data-tone={isDraft ? "warn" : undefined}>
													{isDraft ? "未定案草案" : (LEDGER_CATEGORY_LABEL[entry.category] ?? entry.tag)}
												</span>
												{entry.faction && <span>{entry.faction}</span>}
												<details className="ml-auto text-right">
													<summary className="cursor-pointer">详情</summary>
													{formatShortTime(entry.updatedAt)}
												</details>
											</div>
											<p className="mt-1.5 select-text text-ui-14 leading-[1.8] text-ink">{note.body}</p>
											{entry.numericChanges && entry.numericChanges.length > 0 && (
												<div className="mt-2 space-y-1 pt-1">
													{entry.numericChanges.map((change) => {
														const deltaText = change.delta > 0 ? `+${change.delta}` : String(change.delta);
														const deltaTone =
															change.delta > 0 ? "text-ok" : change.delta < 0 ? "text-err" : "text-ink-faint";
														return (
															<div
																key={`${entry.id}-chg-${change.targetKind}-${change.targetId}-${change.metric}-${change.before}-${change.after}-${change.reason ?? ""}`}
																className="flex flex-wrap items-baseline justify-between gap-2 text-ui-11"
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
																		<span className="ml-1 text-ui-10 text-warn">[限幅]</span>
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
