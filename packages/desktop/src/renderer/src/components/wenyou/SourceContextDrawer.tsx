import { useEffect, useRef, useState } from "react";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CheckIcon, CloseIcon, CopyIcon } from "../icons";
import { formatMessageTime } from "./wenyou-helpers";

const WINDOW_PRESETS = [10, 30, 100, 300, 1000] as const;

/** 群聊原文核查抽屉：点开任意出处脚注后，在画布内浮层展示同群上下文并支持长程回溯与前后翻页追源 */
export function SourceContextDrawer() {
	const drawer = useWenyouCanvasStore((s) => s.sourceDrawer);
	const close = useWenyouCanvasStore((s) => s.closeSourceContext);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);
	const setWindow = useWenyouCanvasStore((s) => s.setSourceContextWindow);
	const targetRowRef = useRef<HTMLDivElement | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!drawer.open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [drawer.open, close]);

	useEffect(() => {
		if (!drawer.open || !drawer.data) return;
		const timer = window.setTimeout(() => {
			targetRowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
		}, 40);
		return () => window.clearTimeout(timer);
	}, [drawer.open, drawer.data]);

	if (!drawer.open) return null;

	const copySourceRef = () => {
		if (!drawer.sourceId) return;
		void navigator.clipboard?.writeText(`[${drawer.sourceId}]`).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1600);
		});
	};

	const activeWin = drawer.data?.windowSize ?? drawer.windowSize;
	const totalInGroup = drawer.data?.totalGroupMessages ?? drawer.data?.messages.length ?? 0;
	const beforeRemaining = drawer.data?.beforeRemaining ?? 0;
	const afterRemaining = drawer.data?.afterRemaining ?? 0;
	const firstMessage = drawer.data?.messages[0];
	const lastMessage = drawer.data?.messages[drawer.data.messages.length - 1];

	return (
		<div
			className="absolute inset-0 z-20 flex flex-col bg-canvas/95 backdrop-blur-xs"
			role="dialog"
			aria-label="群聊原文核查抽屉"
		>
			<div className="wy-toolbar justify-between">
				<div className="min-w-0 max-w-[58%]">
					<div className="flex items-center gap-2">
						<span className="wy-title truncate text-ui-15 font-semibold text-ink">
							{drawer.data?.groupName ?? "原文核查"}
						</span>
					</div>
					{drawer.data && (
						<p className="mt-0.5 truncate text-ui-11 text-ink-dim">
							当前 {drawer.data.messages.length} 条 · 全群共 {totalInGroup} 条
						</p>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{drawer.sourceId && (
						<button type="button" onClick={copySourceRef} className="wy-btn">
							{copied ? <CheckIcon size={11} className="text-ok" /> : <CopyIcon size={11} />}
							<span>{copied ? "已复制" : "复制引用"}</span>
						</button>
					)}
					<button type="button" onClick={close} aria-label="关闭原文抽屉" className="wy-btn">
						<CloseIcon size={11} />
					</button>
				</div>
			</div>

			{/* 回溯范围切换条（单层轻量，最高单群覆盖 20,000 条并支持首尾续翻） */}
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-ui-11">
				<div className="flex flex-wrap items-center gap-1">
					<span className="mr-1 text-ink-dim">回溯范围：</span>
					{WINDOW_PRESETS.map((preset) => {
						const active = activeWin === preset;
						return (
							<button
								key={preset}
								type="button"
								disabled={drawer.loading}
								onClick={() => void setWindow(preset)}
								aria-pressed={active}
								className="wy-btn tabular-nums"
							>
								±{preset}
							</button>
						);
					})}
				</div>
				{drawer.loading && drawer.data && <span className="text-ink-faint">正在扩展回溯…</span>}
			</div>

			{drawer.sourceId && (
				<details className="max-h-[25%] shrink-0 overflow-y-auto px-4 py-1 text-ui-12 text-ink-dim">
					<summary className="cursor-pointer hover:text-ink">出处详情</summary>
					<p className="select-text break-all py-1 font-mono text-ui-11">
						{drawer.data?.groupId && `群号 ${drawer.data.groupId} · `} [{drawer.sourceId}]
					</p>
					{drawer.highlightQuote && <p className="select-text break-words">{drawer.highlightQuote}</p>}
				</details>
			)}
			<div className="fade-rule shrink-0" />

			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
				{drawer.loading && !drawer.data && (
					<div className="py-12 text-center text-ui-13 text-ink-dim">
						正在回查同群前后 ±{drawer.windowSize} 条原始记录…
					</div>
				)}
				{!drawer.loading && drawer.error && (
					<div className="wy-card px-3.5 py-3 text-ui-13 text-err">{drawer.error}</div>
				)}
				{drawer.data && (
					<div className="mx-auto max-w-[48rem] space-y-2">
						{beforeRemaining > 0 && firstMessage && (
							<button
								type="button"
								disabled={drawer.loading}
								onClick={() =>
									void openSourceContext(firstMessage.sourceId, drawer.highlightQuote, activeWin)
								}
								className="wy-btn w-full"
							>
								↑ 继续向上追查更早原话（前方还有 {beforeRemaining} 条同群记录）
							</button>
						)}
						{drawer.data.messages.map((msg, idx) => {
							const isTarget =
								idx === drawer.data?.targetIndex || msg.sourceId === drawer.data?.targetSourceId;
							return (
								<div
									key={msg.sourceId}
									ref={isTarget ? targetRowRef : undefined}
									className={`rounded-xl px-3 py-2.5 select-text ${isTarget ? "bg-surface shadow-soft" : ""}`}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex min-w-0 items-center gap-1.5">
											<span className="truncate text-ui-12 font-semibold text-ink">{msg.sender}</span>
											{isTarget && (
												<span className="wy-status" data-tone="accent">
													引用原话
												</span>
											)}
										</div>
										<div className="flex shrink-0 items-center gap-2 text-ui-11 text-ink-faint">
											<time className="tabular-nums" dateTime={msg.timestamp} title={msg.sourceId}>
												{formatMessageTime(msg.timestamp)}
											</time>
										</div>
									</div>
									<p className="mt-1.5 whitespace-pre-wrap break-words text-ui-13 leading-relaxed text-ink-2">
										{msg.text}
									</p>
								</div>
							);
						})}
						{afterRemaining > 0 && lastMessage && (
							<button
								type="button"
								disabled={drawer.loading}
								onClick={() => void openSourceContext(lastMessage.sourceId, drawer.highlightQuote, activeWin)}
								className="wy-btn w-full"
							>
								↓ 继续向下查看后续转述（后方还有 {afterRemaining} 条同群记录）
							</button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
