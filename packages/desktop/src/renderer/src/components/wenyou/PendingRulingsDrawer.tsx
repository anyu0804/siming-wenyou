import type { PendingRulingItem } from "@percho/shared";
import { useEffect, useMemo, useState } from "react";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CloseIcon } from "../icons";
import { SourceHoverTrigger } from "./SourceHoverPreview";
import { createSourceNotes } from "./SourceNotes";
import { formatShortTime } from "./wenyou-helpers";

type RulingFilter = "pending" | "resolved" | "dismissed" | "all";

const ORIGIN_TONES: Record<string, string> = {
	待掷骰: "warn",
	受阻: "err",
	未定案草案: "warn",
	台账草案: "warn",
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
	const filtered = useMemo(() => {
		if (!open) return [];
		const annotate = createSourceNotes();
		const list = filter === "all" ? items : items.filter((r) => r.status === filter);
		return list.map((item) => {
			// 台账草案的标题已去掉草案标记。只合并重复行，保留原始记录和出处。
			const detail = item.detail?.trim() ?? "";
			const plain = item.origin === "ledger_draft" ? detail.replace(/^\[未定案草案\]\s*/, "") : detail;
			const hasDetail = !!detail && plain !== item.title.trim();
			const note = hasDetail
				? annotate(item.detail, item.sourceRefs, item.title)
				: annotate(item.title, item.sourceRefs);
			return { item, note, hasDetail };
		});
	}, [items, filter, open]);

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
		<div className="absolute inset-0 z-10 flex flex-col bg-canvas" role="dialog" aria-label="待裁定信箱">
			{/* 顶部：标题 + 计数 + 新增/关闭 */}
			<div className="wy-toolbar justify-between">
				<div className="flex min-w-0 items-center gap-2">
					<span className="wy-title text-ui-15 font-semibold text-ink">待裁定信箱</span>
					<span className="wy-status tabular-nums" data-tone={counts.pending ? "warn" : undefined}>
						待裁定 {counts.pending}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<button
						type="button"
						onClick={() => setComposeOpen((prev) => !prev)}
						aria-expanded={composeOpen}
						className="wy-btn"
					>
						{composeOpen ? "收起新增" : "+ 新增待裁定"}
					</button>
					<button type="button" onClick={close} aria-label="关闭待裁定信箱" className="wy-btn">
						<CloseIcon size={11} />
					</button>
				</div>
			</div>

			{/* 折叠式新增表单 */}
			{composeOpen && (
				<div className="wy-card mx-4 max-h-[48%] shrink-0 space-y-2 overflow-y-auto px-4 py-3">
					<input
						type="text"
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						placeholder="标题（必填，如：南岸夜袭是否成行）"
						className="wy-field w-full"
					/>
					<textarea
						value={detail}
						onChange={(e) => setDetail(e.target.value)}
						placeholder="详细说明（选填）"
						rows={2}
						className="wy-field w-full resize-none"
					/>
					<div className="flex flex-wrap gap-2">
						<input
							type="text"
							value={faction}
							onChange={(e) => setFaction(e.target.value)}
							placeholder="所属阵营（选填）"
							className="wy-field w-40"
						/>
						<input
							type="text"
							value={refsRaw}
							onChange={(e) => setRefsRaw(e.target.value)}
							placeholder="粘贴原文引用（选填，可用空格分隔）"
							className="wy-field min-w-0 flex-1"
						/>
					</div>
					<div className="flex justify-end">
						<button
							type="button"
							disabled={!title.trim() || submitting}
							onClick={() => void handleSubmit()}
							className="wy-primary"
						>
							{submitting ? "登记中…" : "登记待裁定"}
						</button>
					</div>
				</div>
			)}

			{/* 筛选栏 */}
			<div className="flex shrink-0 flex-wrap items-center gap-1 px-4 pt-2">
				{(Object.keys(FILTER_LABEL) as RulingFilter[]).map((key) => (
					<button
						key={key}
						type="button"
						onClick={() => setFilter(key)}
						className="wy-btn"
						aria-pressed={filter === key}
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

			{/* 待裁定清单 */}
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
				{filtered.length === 0 ? (
					<div className="py-12 text-center text-ui-12 text-ink-faint">当前筛选条件下暂无待裁定事项。</div>
				) : (
					<div className="wy-card mx-auto max-w-[48rem]">
						{filtered.map(({ item, note, hasDetail }, idx) => (
							<SourceHoverTrigger
								key={item.id}
								sourceIds={note.ids}
								fallbackQuery={item.title || item.detail}
								highlightQuote={item.title}
								className="px-4 pb-3"
							>
								{idx > 0 && <div className="fade-rule" />}
								<div className="h-3" />
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex min-w-0 flex-wrap items-center gap-1.5">
										<span className="wy-status" data-tone={ORIGIN_TONES[item.originLabel]}>
											{item.originLabel}
										</span>
										{item.turnLabel && <span className="text-ui-12 text-ink-dim">{item.turnLabel}</span>}
										{item.faction && <span className="text-ui-12 text-ink-dim">{item.faction}</span>}
									</div>
									<details className="min-w-0 text-right text-ui-11 text-ink-dim">
										<summary className="cursor-pointer">详情</summary>
										<p className="tabular-nums">登记于 {formatShortTime(item.createdAt)}</p>
										{item.resolvedAt && (
											<p className="tabular-nums">处理于 {formatShortTime(item.resolvedAt)}</p>
										)}
									</details>
								</div>
								<p className="mt-1.5 select-text text-ui-14 font-medium text-ink">
									{hasDetail ? note.heading : note.body}
								</p>
								{hasDetail && (
									<p className="mt-1 select-text whitespace-pre-wrap text-ui-13 leading-relaxed text-ink-2">
										{note.body}
									</p>
								)}

								{item.status === "pending" ? (
									<div className="mt-2 flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											onClick={() => {
												setNoteOpenId(noteOpenId === item.id ? null : item.id);
												setNoteDraft("");
											}}
											className="wy-btn"
										>
											标为已裁定
										</button>
										<button
											type="button"
											onClick={() => void updatePendingRuling({ id: item.id, status: "dismissed" })}
											className="wy-btn"
										>
											忽略
										</button>
										<button type="button" onClick={() => handleAskSiming(item)} className="wy-btn">
											让司命核查
										</button>
									</div>
								) : (
									<div className="mt-2 flex flex-wrap items-center justify-between gap-2">
										<div className="min-w-0 text-ui-11 text-ink-dim">
											<span className="wy-status" data-tone={item.status === "resolved" ? "ok" : undefined}>
												{item.status === "resolved" ? "已裁定" : "已忽略"}
											</span>
											{item.resolutionNote && (
												<span className="ml-1.5 select-text text-ink-2">备注：{item.resolutionNote}</span>
											)}
										</div>
										<button
											type="button"
											onClick={() => void updatePendingRuling({ id: item.id, status: "pending" })}
											className="wy-btn"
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
											className="wy-field min-w-0 flex-1"
										/>
										<button type="button" onClick={() => void confirmResolve(item)} className="wy-btn">
											确认
										</button>
										<button type="button" onClick={() => setNoteOpenId(null)} className="wy-btn">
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
