import { useT } from "../i18n";

export type WorkspacePane = "canvas" | "chat";

const targets = { canvas: "wenyou-canvas", chat: "main-content" };

export function SkipLinks({
	desk,
	canvasOpen,
	onSelect,
}: {
	desk: boolean;
	canvasOpen: boolean;
	onSelect: (pane: WorkspacePane) => void;
}) {
	const translate = useT();
	const panes: WorkspacePane[] = desk ? ["canvas", "chat"] : ["chat", "canvas"];
	return (
		<>
			{panes.map((pane) =>
				pane === "canvas" && !canvasOpen ? null : (
					<a
						key={pane}
						className="wy-skip-link no-drag text-ui-13"
						href={`#${targets[pane]}`}
						onClick={(event) => {
							event.preventDefault();
							onSelect(pane);
							document.getElementById(targets[pane])?.focus({ preventScroll: true });
						}}
					>
						{translate(pane === "canvas" ? "wenyou.skipCanvas" : "wenyou.skipChat")}
					</a>
				),
			)}
		</>
	);
}
