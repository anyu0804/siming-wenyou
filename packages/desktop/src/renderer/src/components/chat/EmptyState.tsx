import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { isDailyCwd } from "../../lib/daily";
import { WENYOU_QUICK_CARDS } from "../../lib/wenyou-actions";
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
	useEffect(() => {
		void load();
	}, [load]);
	const hasWorld = Boolean(activeCwd) && !isDailyCwd(activeCwd) && initialized;

	return (
		<div className="wy-home thin-scrollbar" data-adviser={Boolean(desk)}>
			<div className="wy-home-inner">
				<div className="text-center">
					<div className="wy-brand">
						<h1 className="wy-title text-ui-40 leading-tight text-ink">{t("emptyState.brand")}</h1>
						<span className="wy-seal text-ui-11 font-semibold" aria-hidden="true">
							{t(desk ? "emptyState.adviser" : "emptyState.seal")}
						</span>
					</div>
					{!desk && <p className="mt-2.5 text-ui-13 tracking-wide text-ink-dim">{t("emptyState.slogan")}</p>}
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
							<span className="wy-note-label text-ui-12">
								{t("emptyState.awaiting")} · {awaiting.length}
								<span className="ml-auto text-ui-11">{t("emptyState.inbox")} ›</span>
							</span>
							{awaiting.slice(0, 2).map((entry) => (
								<span key={entry.id} className="flex w-full items-baseline gap-3 py-1.5 text-ui-13">
									<span className="shrink-0 text-ui-11 text-ink-dim">{entry.originLabel}</span>
									<span className="min-w-0 truncate">{entry.title}</span>
								</span>
							))}
						</button>
					</section>
				)}
				<div className="wy-compose">
					<Composer centered />
				</div>
				<div className="wy-picker">
					<ProjectBranchPicker />
				</div>
				{hasWorld && (
					<div className="wy-cards">
						{desk && <div className="wy-note-label text-ui-12">{t("emptyState.actions")}</div>}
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
								<span>
									<span className="block text-ui-13 font-medium">{card.title}</span>
									<span className="wy-desc mt-1 block text-ui-12 text-ink-dim">{card.desc}</span>
								</span>
								{desk && (
									<svg
										className="wy-enter"
										width="14"
										height="14"
										viewBox="0 0 16 16"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.4"
										aria-hidden="true"
									>
										<path d="M13 3v7H3m4-4-4 4 4 4" />
									</svg>
								)}
							</button>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
