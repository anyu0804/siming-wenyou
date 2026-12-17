import type { PendingRulingItem } from "@percho/shared";
import { useEffect, useMemo, useState } from "react";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CloseIcon } from "../icons";
import { SourceHoverTrigger } from "./SourceHoverPreview";
import { formatShortTime } from "./wenyou-helpers";

type RulingFilter = "pending" | "resolved" | "dismissed" | "all";

const ORIGIN_BADGE_CLASS: Record<string, string> = {
	待掷骰: "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300",
	受阻: "border-rose-500/40 bg-rose-500/12 text-rose-700 dark:text-rose-300",
	未定案草案: "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300",
	台账草案: "border-zinc-500/40 bg-zinc-500/12 text-zinc-600 dark:text-zinc-300",
	手动登记: "border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-300",
};

const FILTER_LABEL: Record<RulingFilter, string> = {
	pending: "待裁定",
	resolved: "已裁定",
	dismissed: "已忽略",
	all: "全部",
};

/** 出处编号输入解析：逗号/空格分隔，自动去方括号并去重 */
export function parsePendingRulingSourceRefs(raw: string): string[] {
	return [
		...new Set(
			raw
				.split(/[,，;；\s]+/)
				.map((part) => part.trim().replace(/^\[+|\]+$/g, ""))
				.filter(Boolean),
		),
	];
}

/** 待裁定信箱抽屉：聚合局势书待掷骰/受阻、未定案草案、台账草案与手动登记，支持裁定/忽略/恢复与溯源 */
export function PendingRulingsDrawer() {
	const open = useWenyouCanvasStore((s) => s.pendingRulingsOpen);
	const composeHint = useWenyouCanvasStore((s) => s.pendingRulingsComposeOpen);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const close = useWenyouCanvasStore((s) => s.closePendingRulings);
	const addPendingRuling = useWenyouCanvasStore((s) => s.addPendingRuling);
	const updatePendingRuling = useWenyouCanvasStore((s) => s.updatePendingRuling);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);

	const [filter, setFilter] = useState<RulingFilter>("pending");
	const [composeOpen, setComposeOpen] = useState(false);
	const [title, setTitle] = useState("");
	const [detail, setDetail] = useState("");
	const [faction, setFaction] = useState("");
	const [refsRaw, setRefsRaw] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [noteOpenId, setNoteOpenId] = useState<string | null>(null);
	const [noteDraft, setNoteDraft] = useState("");

	useEffect(() => {
		if (open) setComposeOpen(composeHint);
	}, [open, composeHint]);

	const items = useMemo(() => overview?.pendingRulings ?? [], [overview]);
	const counts = useMemo(
		() => ({
			pending: items.filter((r) => r.status === "pending").length,
			resolved: items.filter((r) => r.status === "resolved").length,
			dismissed: items.filter((r) => r.status === "dismissed").length,
		}),
		[items],
	);
	const filtered = useMemo(
		() => (filter === "all" ? items : items.filter((r) => r.status === filter)),
		[items, filter],
	);

	if (!open) return null;

	const handleSubmit = async () => {
		if (!title.trim() || submitting) return;
		setSubmitting(true);
		try {
			const refs = parsePendingRulingSourceRefs(refsRaw);
			const created = await addPendingRuling({
				title,
				...(detail.trim() ? { detail } : {}),
				...(faction.trim() ? { faction } : {}),
				...(refs.length ? { sourceRefs: refs } : {}),
			});
			if (created) {
				setTitle("");
				setDetail("");
				setFaction("");
				setRefsRaw("");
				setComposeOpen(false);
				setFilter("pending");
			}
		} finally {
			setSubmitting(false);
		}
	};

	const confirmResolve = async (item: PendingRulingItem) => {
		setNoteOpenId(null);
		setNoteDraft("");
		await updatePendingRuling({
			id: item.id,
			status: "resolved",
			...(noteDraft.trim() ? { note: noteDraft } : {}),
		});
	};

	const handleAskSiming = (item: PendingRulingItem) => {
		const refs = item.sourceRefs.map((ref) => `[${ref}]`).join(" ");
		fillWenyouPrompt(
			`请核查待裁定事项「${item.title}」（来源：${item.originLabel}${item.turnLabel ? `，${item.turnLabel}` : ""}）：${item.detail || "无补充说明"}。${refs ? `请先回查原文出处 ${refs}，` : ""}核实该事项是否已有正式裁定或仍需掷骰推进，并把结论整理进下一期局势书或滚动台账。`,
		);
		close();
	};

	return (
		<div
			className="absolute inset-0 z-10 flex flex-col bg-canvas/96 backdrop-blur-xs"
			role="dialog"
			aria-label="待裁定信箱"
		>
			{/* 顶部：标题 + 计数 + 新增/关闭 */}
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<span className="text-ui-13 font-semibold text-ink">待裁定信箱</span>
					<span
						className={`rounded-md px-1.5 py-0.5 font-mono text-ui-11 ${
							counts.pending > 0
								? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
								: "bg-hover text-ink-dim"
						}`}
					>
						待裁定 {counts.pending}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<button
						type="button"
						onClick={() => setComposeOpen((prev) => !prev)}
						aria-expanded={composeOpen}
						className="rounded-lg border border-border px-2 py-1 text-ui-12 text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
					>
						{composeOpen ? "收起新增" : "+ 新增待裁定"}
					</button>
					<button
						type="button"
						onClick={close}
						aria-label="关闭待裁定信箱"
						className="rounded-lg p-1.5 text-ink-dim transition-colors hover:bg-hover hover:text-ink"
					>
						<CloseIcon size={11} />
					</button>
				</div>
			</div>

			{/* 折叠式新增表单 */}
			{composeOpen && (
				<div className="shrink-0 space-y-2 border-b border-border bg-surface/60 px-4 py-3">
					<input
						type="text"
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						placeholder="标题（必填，如：南岸夜袭是否成行）"
						className="w-full rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-13 text-ink outline-none focus:border-accent"
					/>
					<textarea
						value={detail}
						onChange={(e) => setDetail(e.target.value)}
						placeholder="详细说明（选填）"
						rows={2}
						className="w-full resize-none rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
					/>
					<div className="flex flex-wrap gap-2">
						<input
							type="text"
							value={faction}
							onChange={(e) => setFaction(e.target.value)}
							placeholder="所属阵营（选填）"
							className="w-40 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
						/>
						<input
							type="text"
							value={refsRaw}
							onChange={(e) => setRefsRaw(e.target.value)}
							placeholder="出处编号（选填，逗号/空格分隔，如 [main-a1b2c3d4]）"
							className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-ui-12 text-ink outline-none focus:border-accent"
						/>
					</div>
					<div className="flex justify-end">
						<button
							type="button"
							disabled={!title.trim() || submitting}
							onClick={() => void handleSubmit()}
							className="rounded-lg bg-ink px-3 py-1 text-ui-12 font-medium text-on-ink transition-opacity hover:opacity-90 disabled:opacity-50"
						>
							{submitting ? "登记中…" : "登记待裁定"}
						</button>
					</div>
				</div>
			)}

			{/* 筛选栏 */}
			<div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-4 py-2">
				{(Object.keys(FILTER_LABEL) as RulingFilter[]).map((key) => (
					<button
						key={key}
						type="button"
						onClick={() => setFilter(key)}
						className={`rounded-full border px-2.5 py-0.5 text-ui-11 transition-colors ${
							filter === key
								? "border-accent bg-accent/12 font-medium text-accent"
								: "border-border text-ink-dim hover:bg-hover hover:text-ink"
						}`}
					>
						{FILTER_LABEL[key]} (
						{key === "all"
							? items.length
							: key === "pending"
								? counts.pending
								: key === "resolved"
									? counts.resolved
									: counts.dismissed}
						)
					</button>
				))}
			</div>

			{/* 卡片列表（单层 divide-y，禁止卡片套卡片） */}
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
				{filtered.length === 0 ? (
					<div className="py-12 text-center text-ui-12 text-ink-faint">当前筛选条件下暂无待裁定事项。</div>
				) : (
					<div className="divide-y divide-border rounded-xl border border-border bg-surface">
						{filtered.map((item) => (
							<SourceHoverTrigger
								key={item.id}
								sourceIds={item.sourceRefs}
								fallbackQuery={item.title || item.detail}
								highlightQuote={item.title}
								className="px-3.5 py-3"
							>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex min-w-0 flex-wrap items-center gap-1.5">
										<span
											className={`rounded-full border px-2 py-0.5 text-ui-10 font-medium ${
												ORIGIN_BADGE_CLASS[item.originLabel] ?? "border-border bg-hover text-ink-2"
											}`}
										>
											{item.originLabel}
										</span>
										{item.turnLabel && (
											<span className="rounded-md bg-hover px-1.5 py-0.5 text-ui-10 text-ink-dim">
												{item.turnLabel}
											</span>
										)}
										{item.faction && (
											<span className="rounded-md bg-hover px-1.5 py-0.5 text-ui-11 text-ink-dim">
												{item.faction}
											</span>
										)}
									</div>
									<span className="shrink-0 font-mono text-ui-10 text-ink-faint">
										{formatShortTime(item.createdAt)}
									</span>
								</div>
								<p className="mt-1.5 select-text text-ui-13 font-medium text-ink">{item.title}</p>
								{item.detail && (
									<p className="mt-1 select-text text-ui-12 leading-relaxed text-ink-2">{item.detail}</p>
								)}
								{item.sourceRefs.length > 0 && (
									<div className="mt-1.5 flex flex-wrap items-center gap-1.5">
										{item.sourceRefs.map((ref) => (
											<SourceHoverTrigger
												key={ref}
												sourceIds={[ref]}
												highlightQuote={item.title}
												onClick={() => void openSourceContext(ref, item.title)}
												className="inline-flex cursor-pointer items-center rounded-full border border-accent/30 bg-accent/8 px-2 py-0.5 font-mono text-ui-11 text-accent transition-colors hover:border-accent hover:bg-accent/15"
											>
												<span>[{ref}]</span>
											</SourceHoverTrigger>
										))}
									</div>
								)}

								{item.status === "pending" ? (
									<div className="mt-2 flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											onClick={() => {
												setNoteOpenId(noteOpenId === item.id ? null : item.id);
												setNoteDraft("");
											}}
											className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-ui-11 text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
										>
											标为已裁定
										</button>
										<button
											type="button"
											onClick={() => void updatePendingRuling({ id: item.id, status: "dismissed" })}
											className="rounded-lg border border-border px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
										>
											忽略
										</button>
										<button
											type="button"
											onClick={() => handleAskSiming(item)}
											className="rounded-lg border border-border px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
										>
											让司命核查
										</button>
									</div>
								) : (
									<div className="mt-2 flex flex-wrap items-center justify-between gap-2">
										<div className="min-w-0 text-ui-11 text-ink-dim">
											<span
												className={
													item.status === "resolved"
														? "font-medium text-emerald-700 dark:text-emerald-300"
														: "font-medium text-ink-faint"
												}
											>
												{item.status === "resolved" ? "已裁定" : "已忽略"}
											</span>
											{item.resolvedAt && <span className="ml-1.5">{formatShortTime(item.resolvedAt)}</span>}
											{item.resolutionNote && (
												<span className="ml-1.5 select-text text-ink-2">备注：{item.resolutionNote}</span>
											)}
										</div>
										<button
											type="button"
											onClick={() => void updatePendingRuling({ id: item.id, status: "pending" })}
											className="shrink-0 rounded-lg border border-border px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
										>
											恢复待裁定
										</button>
									</div>
								)}

								{noteOpenId === item.id && (
									<div className="mt-2 flex flex-wrap items-center gap-1.5">
										<input
											type="text"
											value={noteDraft}
											onChange={(e) => setNoteDraft(e.target.value)}
											placeholder="裁定备注（选填，如：已掷骰 18/65 成功）"
											className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1 text-ui-12 text-ink outline-none focus:border-accent"
										/>
										<button
											type="button"
											onClick={() => void confirmResolve(item)}
											className="rounded-lg bg-ink px-2.5 py-1 text-ui-11 font-medium text-on-ink transition-opacity hover:opacity-90"
										>
											确认
										</button>
										<button
											type="button"
											onClick={() => setNoteOpenId(null)}
											className="rounded-lg border border-border px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
										>
											取消
										</button>
									</div>
								)}
							</SourceHoverTrigger>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
