import { type PointerEvent, type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { useHoverPreviewStore } from "../../stores/wenyou-hover-preview";
import { loadSourcePreview, type PreviewMessage } from "./source-hover-cache";
import { formatMessageTime, isRemoteCwd } from "./wenyou-helpers";

interface SourceHoverProps {
	sourceIds?: string[];
	fallbackQuery?: string;
	highlightQuote?: string;
	label?: string;
	ariaLabel?: string;
	children: ReactNode;
	className?: string;
	onClick?: () => void;
}

function positionCard(card: HTMLElement, anchor: HTMLElement, pointer: { x: number; y: number }) {
	const margin = 8;
	const gap = 6;
	const rect = anchor.getBoundingClientRect();
	const { innerWidth, innerHeight } = window;
	card.style.maxHeight = "";
	const { width, height } = card.getBoundingClientRect();
	const above = rect.top - gap - margin;
	const below = innerHeight - rect.bottom - gap - margin;
	let left = pointer.x - width / 2;
	let top = rect.bottom + gap;
	if (below < height) {
		if (above >= height) top = rect.top - gap - height;
		else if (rect.left >= width + gap + margin || rect.right + gap + width <= innerWidth - margin) {
			left = rect.left >= width + gap + margin ? rect.left - gap - width : rect.right + gap;
			top = pointer.y - height / 2;
		} else {
			// 大条目可能占满视口。保留鼠标所在位置，较长的原话可在卡内滚动。
			const up = pointer.y > innerHeight / 2;
			const available = (up ? pointer.y : innerHeight - pointer.y) - gap - margin;
			card.style.maxHeight = `${Math.min(available, innerHeight * 0.55)}px`;
			top = up ? pointer.y - gap - card.offsetHeight : pointer.y + gap;
		}
	}
	card.style.left = `${Math.max(margin, Math.min(left, innerWidth - width - margin))}px`;
	card.style.top = `${Math.max(margin, Math.min(top, innerHeight - card.offsetHeight - margin))}px`;
}

function PreviewActions({ sourceId, onOpen }: { sourceId: string; onOpen: () => void }) {
	const [copyLabel, setCopyLabel] = useState("复制引用");
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(`[${sourceId}]`);
			setCopyLabel("已复制");
		} catch {
			setCopyLabel("复制失败");
		}
	};
	return (
		<div className="mt-1.5 flex flex-wrap items-center gap-2 text-ui-11">
			<details className="mr-auto min-w-0 text-ink-dim">
				<summary className="cursor-pointer">详情</summary>
				<span className="break-all font-mono">[{sourceId}]</span>
			</details>
			<button type="button" className="text-ink-2 hover:underline" onClick={copy}>
				{copyLabel}
			</button>
			<button type="button" className="font-medium text-accent hover:underline" onClick={onOpen}>
				查看完整上下文
			</button>
		</div>
	);
}

function PreviewContent({
	rows,
	sourceId,
	label,
	onOpen,
}: {
	rows: PreviewMessage[] | null | undefined;
	sourceId?: string;
	label?: string;
	onOpen: (id: string) => void;
}) {
	return (
		<>
			<header className="flex items-center gap-2 text-ui-11 text-ink-dim">
				{!sourceId && <span className="shrink-0 rounded bg-hover px-1.5 py-0.5">按关键词匹配</span>}
				<span className="truncate font-medium">
					{(sourceId && rows?.[0]?.groupName) || label || "群聊原话"}
				</span>
			</header>
			{rows === undefined && <p>正在检索本地群聊…</p>}
			{rows === null && <p>本地原话检索失败，请稍后重试。</p>}
			{rows?.length === 0 && <p>本地群聊证据库中未检索到对应原话</p>}
			{rows?.map((row) => {
				const target = row.sourceId === sourceId;
				const excerpt = sourceId && !target;
				return (
					<div key={row.sourceId} className={target ? "rounded-lg bg-accent/6 p-2" : "pt-1"}>
						<p className="flex items-baseline justify-between gap-2 text-ui-11 text-ink-dim">
							<span className="truncate">
								<strong className="font-medium text-ink">{row.sender}</strong>
								{!sourceId && row.groupName && ` · ${row.groupName}`}
							</span>
							<time className="shrink-0 tabular-nums" dateTime={row.timestamp}>
								{row.timestamp && formatMessageTime(row.timestamp)}
							</time>
						</p>
						<p
							className={`mt-1 whitespace-pre-wrap break-words ${excerpt ? "line-clamp-2 text-ink-dim" : "text-ink"}`}
						>
							{row.text}
						</p>
						{!excerpt && <PreviewActions sourceId={row.sourceId} onOpen={() => onOpen(row.sourceId)} />}
					</div>
				);
			})}
		</>
	);
}

// 排除行内的编辑控件，嵌套脚注只激活最内层。行内普通文字之间移动不重新计时。
function hoverTarget(target: EventTarget | null) {
	return target instanceof Element
		? target.closest("[data-source-hover], button, input, textarea, select, summary, a, [contenteditable]")
		: null;
}

export function SourceHoverTrigger({
	sourceIds,
	fallbackQuery,
	highlightQuote,
	label,
	ariaLabel,
	children,
	className,
	onClick,
}: SourceHoverProps) {
	const sourceId = sourceIds?.[0]?.trim().replace(/^\[|\]$/g, "") || undefined;
	const query = sourceId ? "" : (fallbackQuery?.trim() ?? "");
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const pointer = useRef({ x: 0, y: 0 });
	const [phase, setPhase] = useState<"waiting" | "charging" | "open">("waiting");
	const [rows, setRows] = useState<PreviewMessage[] | null>();
	const card = useRef<HTMLDivElement>(null);
	const sequence = useRef(0);
	const bridge = useRef<number | undefined>(undefined);

	const close = useCallback(() => {
		sequence.current++;
		window.clearTimeout(bridge.current);
		setAnchor(null);
		setPhase("waiting");
		setRows(undefined);
	}, []);

	const trackPointer = (event: PointerEvent<HTMLElement>) => {
		pointer.current = { x: event.clientX, y: event.clientY };
	};
	const enter = (event: PointerEvent<HTMLElement>) => {
		if (event.pointerType !== "mouse" || event.buttons || (!sourceId && !query)) return;
		if (
			hoverTarget(event.target) !== event.currentTarget ||
			hoverTarget(event.relatedTarget) === event.currentTarget
		)
			return;
		if (!useHoverPreviewStore.getState().hoverPreviewEnabled) return;
		window.clearTimeout(bridge.current);
		if (!anchor) {
			trackPointer(event);
			setAnchor(event.currentTarget);
		}
	};
	const leave = () => {
		window.clearTimeout(bridge.current);
		if (card.current) bridge.current = window.setTimeout(close, 180);
		else close();
	};
	const exit = (event: PointerEvent<HTMLElement>) => {
		if (
			hoverTarget(event.target) !== event.currentTarget ||
			hoverTarget(event.relatedTarget) === event.currentTarget
		)
			return;
		leave();
	};

	useLayoutEffect(() => {
		if (!anchor) return;
		const { cwd, sourceDrawer } = useWenyouCanvasStore.getState();
		const { hoverPreviewDelayMs: delay, hoverPreviewEnabled } = useHoverPreviewStore.getState();
		if (!cwd || isRemoteCwd(cwd) || sourceDrawer.open || !hoverPreviewEnabled) {
			close();
			return;
		}
		setPhase("waiting");
		setRows(undefined);
		const seq = ++sequence.current;
		const charge = window.setTimeout(() => setPhase("charging"), 150);
		const prefetch = window.setTimeout(async () => {
			try {
				const result = await loadSourcePreview(cwd, sourceId, query);
				if (sequence.current === seq) setRows(result);
			} catch {
				if (sequence.current === seq) setRows(null);
			}
		}, 150 + 300);
		const reveal = window.setTimeout(() => setPhase("open"), 150 + delay);
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			if (card.current) event.preventDefault();
			close();
		};
		const onOutside = (event: Event) => {
			if (event.target instanceof Node && card.current?.contains(event.target)) return;
			close();
		};
		const unsubscribeSettings = useHoverPreviewStore.subscribe(close);
		const unsubscribeCanvas = useWenyouCanvasStore.subscribe((state, previous) => {
			if (
				state.cwd !== cwd ||
				state.sourceDrawer.open ||
				state.pendingRulingsOpen !== previous.pendingRulingsOpen
			)
				close();
		});
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("pointerdown", onOutside, true);
		window.addEventListener("scroll", onOutside, true);
		window.addEventListener("resize", close);
		window.addEventListener("blur", close);
		return () => {
			sequence.current++;
			window.clearTimeout(charge);
			window.clearTimeout(prefetch);
			window.clearTimeout(reveal);
			window.clearTimeout(bridge.current);
			unsubscribeSettings();
			unsubscribeCanvas();
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pointerdown", onOutside, true);
			window.removeEventListener("scroll", onOutside, true);
			window.removeEventListener("resize", close);
			window.removeEventListener("blur", close);
		};
	}, [anchor, close, query, sourceId]);

	useLayoutEffect(() => {
		if (anchor && card.current) positionCard(card.current, anchor, pointer.current);
	});

	const props = {
		className,
		"data-source-hover": "",
		onPointerOver: enter,
		onPointerOut: exit,
		onPointerMove: anchor && phase !== "open" ? trackPointer : undefined,
	};
	const trigger = onClick ? (
		<button
			type="button"
			{...props}
			onClick={onClick}
			aria-label={ariaLabel}
			aria-description="点击回查原始群聊上下文"
		>
			{children}
		</button>
	) : (
		<div {...props}>{children}</div>
	);
	if (!anchor || phase === "waiting") return trigger;
	const rect = anchor.getBoundingClientRect();
	const delay = useHoverPreviewStore.getState().hoverPreviewDelayMs;
	const overlay =
		phase === "charging" ? (
			<span
				role="progressbar"
				aria-label="悬停原话预览蓄力"
				className="pointer-events-none fixed z-[15] h-0.5 origin-left rounded-full bg-accent"
				style={{
					left: rect.left,
					top: rect.bottom - 2,
					width: rect.width,
					animation: `source-charge ${delay}ms linear both`,
				}}
			/>
		) : (
			<div
				ref={card}
				role="dialog"
				aria-label="群聊原话预览"
				className="fixed z-[15] max-h-[55vh] w-[360px] max-w-[calc(100vw-16px)] select-text space-y-2 overflow-y-auto overscroll-contain rounded-xl bg-surface p-3 text-ui-12 leading-relaxed text-ink-2 shadow-pop"
				onPointerEnter={() => window.clearTimeout(bridge.current)}
				onPointerLeave={leave}
			>
				<PreviewContent
					sourceId={sourceId}
					rows={rows}
					label={label || query}
					onOpen={(id) => {
						close();
						void useWenyouCanvasStore.getState().openSourceContext(id, highlightQuote);
					}}
				/>
			</div>
		);
	return (
		<>
			{trigger}
			{createPortal(overlay, anchor.closest("[data-wenyou-canvas]") ?? document.body)}
		</>
	);
}
