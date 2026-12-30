import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { isDailyCwd } from "../../lib/daily";
import { WENYOU_QUICK_CARDS } from "../../lib/wenyou-actions";
import { COMPOSER_FOCUS_EVENT, newSessionDraftKey, useDraftStore } from "../../stores/drafts";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { selectWenyouAction, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { Composer } from "../composer/Composer";
import { ProjectBranchPicker } from "../session/ProjectBranchPicker";
import { openDemoCampaign } from "../wenyou/world-bootstrap";

const GLYPHS: Record<string, string> = {
	briefing: "M5 4h14v16H5z M8 8h8M8 12h8M8 16h4",
	policy: "M14 6l4 4M4 20l5-1L21 7l-4-4L5 15z M13 20h8",
	intel: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6 M7 10l2 2 4-4",
	maps: "M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z M9 3v15M15 6v15",
};

export function EmptyState() {
	const t = useT();
	const load = useProjectsStore((s) => s.load);
	const activeCwd = useSessionsStore(selectActiveCwd);
	const pickDirectory = useSessionsStore((s) => s.pickDirectory);
	const initialized = useWenyouCanvasStore((s) => s.overview?.initialized);
	const open = useWenyouCanvasStore((s) => s.open);
	const desk = useWenyouCanvasStore((s) => s.open && s.maximized && s.overview?.initialized);
	const rulings = useWenyouCanvasStore((s) => s.overview?.pendingRulings);
	const openRulings = useWenyouCanvasStore((s) => s.openPendingRulings);
	const awaiting = desk ? (rulings?.filter((entry) => entry.status === "pending") ?? []) : [];
	const startWorld = useWenyouCanvasStore((s) => s.setCreateWorldDialogOpen);
	const [opening, setOpening] = useState(false);
	const [chatOpen, setChatOpen] = useState(true);
	const draftKey = useSessionsStore(
		(s) => s.activeSessionId ?? newSessionDraftKey(s.newSessionDraft?.environment, activeCwd ?? undefined),
	);
	const hasDraft = useDraftStore((s) => Boolean(s.bySession[draftKey]));
	const rail = Boolean(desk && activeCwd && !isDailyCwd(activeCwd));
	// biome-ignore lint/correctness/useExhaustiveDependencies: 切换世界/草稿键时重新默认展开右侧参谋对话栏
	useEffect(() => {
		if (!rail) return;
		// 进入世界时默认直接展开右侧参谋对话栏，仍允许用户点击图标轨手动收拢；外部聚焦请求会重新展开。
		setChatOpen(true);
		const reveal = () => flushSync(() => setChatOpen(true));
		window.addEventListener(COMPOSER_FOCUS_EVENT, reveal, true);
		return () => window.removeEventListener(COMPOSER_FOCUS_EVENT, reveal, true);
	}, [rail, draftKey]);
	useEffect(() => {
		void load();
	}, [load]);
	const hasWorld = Boolean(activeCwd) && !isDailyCwd(activeCwd) && initialized;
	const picker = (
		<div key="picker" className="wy-picker">
			<ProjectBranchPicker />
		</div>
	);
	const composer = (
		<div key="composer" className="wy-compose">
			<Composer centered />
		</div>
	);

	return (
		<div
			className="wy-home thin-scrollbar"
			data-adviser={Boolean(desk)}
			data-rail={rail && !chatOpen ? "closed" : undefined}
		>
			{rail && (
				<fieldset className="wy-commands" aria-label={t("emptyState.actions")}>
					<button
						type="button"
						className="wy-command"
						aria-label={t("emptyState.adviser")}
						aria-expanded={chatOpen}
						title={t("emptyState.adviser")}
						onClick={() => setChatOpen(!chatOpen)}
					>
						<svg
							viewBox="0 0 24 24"
							width="21"
							height="21"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.7"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 3v-3.3a2 2 0 0 1-1-1.7V6a2 2 0 0 1 2-2ZM7 9h10m-10 4h6" />
						</svg>
						{(hasDraft || awaiting.length > 0) && (
							<span className="wy-command-badge">{awaiting.length || "•"}</span>
						)}
					</button>
					{WENYOU_QUICK_CARDS.map((card) => (
						<button
							key={card.id}
							type="button"
							className="wy-command"
							title={card.title}
							aria-label={card.title}
							onClick={() => selectWenyouAction(card)}
						>
							<svg
								viewBox="0 0 24 24"
								width="21"
								height="21"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.65"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								<path d={GLYPHS[card.id]} />
							</svg>
						</button>
					))}
				</fieldset>
			)}
			<div className="wy-home-inner">
				<div className="text-center">
					<div className="wy-brand">
						<h1 className="wy-title text-ui-28 leading-tight text-ink">{t("emptyState.brand")}</h1>
						<span className="wy-seal text-ui-15 font-semibold" aria-hidden="true">
							{t(desk ? "emptyState.adviser" : "emptyState.seal")}
						</span>
					</div>
					{!desk && <p className="mt-2.5 text-ui-15 tracking-wide text-ink-2">{t("emptyState.slogan")}</p>}
				</div>
				{!hasWorld && !open && (
					<div className="wy-launch">
						<button
							type="button"
							className="wy-primary"
							disabled={opening}
							onClick={() => {
								setOpening(true);
								void openDemoCampaign().finally(() => setOpening(false));
							}}
						>
							{opening ? t("emptyState.opening") : t("emptyState.demo")}
						</button>
						<button type="button" className="wy-btn" onClick={() => void pickDirectory()}>
							{t("emptyState.existing")}
						</button>
						<button type="button" className="wy-btn" onClick={() => startWorld(true)}>
							{t("emptyState.create")}
						</button>
					</div>
				)}
				{desk && awaiting.length > 0 && (
					<section className="w-full">
						<button type="button" className="wy-agenda" onClick={() => openRulings()}>
							<span className="wy-note-label text-ui-15">
								{t("emptyState.awaiting")} · {awaiting.length}
								<span className="ml-auto text-ui-15">{t("emptyState.inbox")} ›</span>
							</span>
							{awaiting.slice(0, 2).map((entry) => (
								<span key={entry.id} className="flex w-full items-baseline gap-3 py-1.5 text-ui-15">
									<span className="shrink-0 text-ui-15 text-ink-dim">{entry.originLabel}</span>
									<span className="min-w-0 truncate">{entry.title}</span>
								</span>
							))}
						</button>
					</section>
				)}
				{desk ? [picker, composer] : [composer, picker]}
				{hasWorld && !desk && (
					<div className="wy-cards">
						{WENYOU_QUICK_CARDS.map((card) => (
							<button
								key={card.id}
								type="button"
								className="wy-quick"
								onClick={() => selectWenyouAction(card)}
							>
								<svg
									viewBox="0 0 24 24"
									width="19"
									height="19"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.55"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d={GLYPHS[card.id]} />
								</svg>
								<span className="text-ui-15 font-medium">{card.title}</span>
							</button>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
