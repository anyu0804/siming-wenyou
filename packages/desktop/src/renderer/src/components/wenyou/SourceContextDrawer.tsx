import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { ChevronDownIcon, CloseIcon } from "../icons";
import { CopySourceButton, QuotedMessage } from "./SourceHoverPreview";
import { formatMessageTime } from "./wenyou-helpers";

// 只滚动原话列表，不让外层案头或页面跟着跳。长消息优先定位命中的文字。
function revealMessage(pane: HTMLElement | null, row: HTMLElement | null) {
	if (!pane || !row) return;
	const target = (row.querySelector("mark") ?? row).getBoundingClientRect();
	const viewport = pane.getBoundingClientRect();
	pane.scrollTop += target.top - viewport.top - Math.max(0, (viewport.height - target.height) / 2);
}

/** 翻页时用首尾消息定位，复制与高亮始终指向最初引用的原话。 */
export function SourceContextDrawer() {
	const drawer = useWenyouCanvasStore((s) => s.sourceDrawer);
	const close = useWenyouCanvasStore((s) => s.closeSourceContext);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);
	const targetRowRef = useRef<HTMLDivElement | null>(null);
	const dialogRef = useRef<HTMLDivElement | null>(null);
	const paneRef = useRef<HTMLDivElement | null>(null);
	const [away, setAway] = useState(false);
	const [page, setPage] = useState<{ original: string; cursor: string } | null>(null);

	useLayoutEffect(() => {
		if (!drawer.open) return;
		const dialog = dialogRef.current;
		const trigger = document.activeElement;
		dialog?.focus({ preventScroll: true });
		return () => {
			if (
				trigger instanceof HTMLElement &&
				trigger.isConnected &&
				(document.activeElement === document.body || dialog?.contains(document.activeElement))
			) {
				trigger.focus({ preventScroll: true });
			}
		};
	}, [drawer.open]);

	useEffect(() => {
		if (!drawer.open) {
			setPage(null);
			return;
		}
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [drawer.open, close]);

	useLayoutEffect(() => {
		setAway(false);
		const pane = paneRef.current;
		const row = targetRowRef.current;
		if (!drawer.open || !drawer.data || !pane || !row) return;
		revealMessage(pane, row);
		const track = () => {
			const rect = (row.querySelector("mark") ?? row).getBoundingClientRect();
			const viewport = pane.getBoundingClientRect();
			setAway(rect.top >= viewport.bottom || rect.bottom <= viewport.top);
		};
		pane.addEventListener("scroll", track, { passive: true });
		return () => pane.removeEventListener("scroll", track);
	}, [drawer.open, drawer.data]);

	if (!drawer.open) return null;

	const { data, sourceId, loading, error } = drawer;
	const original = page?.cursor === sourceId ? page.original : sourceId;
	const totalInGroup = data?.totalGroupMessages ?? data?.messages.length ?? 0;
	const more = (before: boolean) => {
		if (!data || !original) return null;
		const remaining = before ? data.beforeRemaining : data.afterRemaining;
		const next = data.messages[before ? 0 : data.messages.length - 1];
		if (!remaining || !next) return null;
		return (
			<button
				type="button"
				disabled={loading}
				className="wy-btn w-full"
				onClick={() => {
					setPage({ original, cursor: next.sourceId });
					void openSourceContext(next.sourceId, drawer.highlightQuote);
				}}
			>
				<ChevronDownIcon size={15} className={before ? "rotate-180" : ""} />
				{before ? "再往前" : "再往后"}
			</button>
		);
	};

	return (
		<div
			ref={dialogRef}
			tabIndex={-1}
			className="absolute inset-0 z-20 flex flex-col bg-canvas text-ui-15 outline-none"
			role="dialog"
			aria-label="群聊原文核查抽屉"
		>
			<div className="wy-head px-5 py-2.5 @max-[28rem]/canvas:px-2.5">
				<div className="min-w-0 flex-1">
					<h2 className="wy-title truncate text-ui-18 font-semibold text-ink" title={data?.groupName}>
						{data?.groupName ?? "群聊原文"}
					</h2>
					{data && (
						<p className="truncate text-ui-13 text-ink-dim tabular-nums">
							当前 {data.messages.length} 条 · 共 {totalInGroup} 条
						</p>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5 @max-[28rem]/canvas:gap-0">
					{original && (original !== sourceId || away) && (
						<button
							type="button"
							disabled={loading}
							className="wy-btn"
							onClick={() => {
								dialogRef.current?.focus({ preventScroll: true });
								if (original === sourceId) revealMessage(paneRef.current, targetRowRef.current);
								else void openSourceContext(original, drawer.highlightQuote);
							}}
						>
							回到引用
						</button>
					)}
					{original && <CopySourceButton key={original} sourceId={original} />}
					<button type="button" onClick={close} aria-label="关闭原文抽屉" className="wy-btn">
						<CloseIcon size={18} />
					</button>
				</div>
			</div>
			<div
				ref={paneRef}
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 @max-[28rem]/canvas:px-2"
				aria-busy={loading}
			>
				{loading && !data && <div className="py-12 text-center text-ink-dim">正在查找原话…</div>}
				{!loading && error && <div className="wy-card px-4 py-3 text-err">{error}</div>}
				{data && (
					<div className="mx-auto max-w-[62rem] space-y-2">
						{more(true)}
						{data.messages.map((msg) => {
							const cited = msg.sourceId === original;
							return (
								<div
									key={msg.sourceId}
									ref={msg.sourceId === data.targetSourceId ? targetRowRef : undefined}
									className={`rounded-2xl border-l-2 px-5 py-3.5 select-text transition-colors @max-[28rem]/canvas:px-3 ${cited ? "wy-card border-l-[3px] border-l-accent" : "border-transparent hover:bg-hover/45"}`}
								>
									<div className="flex flex-wrap items-baseline justify-between gap-2">
										<div className="flex min-w-0 items-center gap-3">
											<strong className="truncate font-semibold text-ink">{msg.sender}</strong>
											{cited && <span className="shrink-0 font-medium text-accent">引用原话</span>}
										</div>
										<time
											className="text-ui-13 text-ink-dim tabular-nums"
											dateTime={msg.timestamp}
											title={msg.sourceId}
										>
											{formatMessageTime(msg.timestamp)}
										</time>
									</div>
									<p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-ink-2">
										{cited ? <QuotedMessage text={msg.text} quote={drawer.highlightQuote} /> : msg.text}
									</p>
								</div>
							);
						})}
						{more(false)}
					</div>
				)}
			</div>
		</div>
	);
}
