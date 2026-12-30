// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { zh } from "../../i18n/zh";
import { COMPOSER_FOCUS_EVENT } from "../../stores/drafts";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { EmptyState } from "./EmptyState";

vi.mock("../../i18n", () => ({
	useT: () => (key: string) =>
		key
			.split(".")
			.reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], zh) ?? key,
}));
vi.mock("../composer/Composer", () => ({ Composer: () => <div data-mock-composer="" /> }));
vi.mock("../session/ProjectBranchPicker", () => ({ ProjectBranchPicker: () => null }));

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement | undefined;
const savedCanvas = useWenyouCanvasStore.getState();
const savedSessions = useSessionsStore.getState();
const savedProjects = useProjectsStore.getState();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	useProjectsStore.setState({ load: async () => {} });
	useSessionsStore.setState({
		activeSessionId: null,
		newSessionDraft: {
			environment: LOCAL_ENVIRONMENT,
			cwd: "/mock-campaign",
			model: null,
			thinkingLevel: "medium",
			permissionMode: "default",
			modelResolved: false,
			thinkingResolved: false,
			generation: 1,
		},
	});
	useWenyouCanvasStore.setState({
		cwd: "/mock-campaign",
		open: true,
		maximized: true,
		overview: {
			cwd: "/mock-campaign",
			initialized: true,
			worldId: "demo",
			worldTitle: "测试世界",
			totalEvidenceCount: 0,
			unreportedCount: 0,
			cursors: [],
			briefings: [],
			rollingLedger: [],
			pendingRulings: [],
			policies: [],
			maps: [],
			canonDocs: [],
		},
	});
});

afterEach(async () => {
	await act(() => root?.unmount());
	container?.remove();
	useWenyouCanvasStore.setState(savedCanvas);
	useSessionsStore.setState(savedSessions);
	useProjectsStore.setState(savedProjects);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("EmptyState 案头模式右侧参谋对话栏", () => {
	it("进入世界时默认直接展开，支持手动收拢与外部聚焦重新展开", async () => {
		await act(() => root!.render(<EmptyState />));
		const home = container!.querySelector<HTMLElement>(".wy-home")!;
		const toggle = container!.querySelector<HTMLButtonElement>(".wy-commands .wy-command")!;

		expect(home.getAttribute("data-adviser")).toBe("true");
		expect(home.getAttribute("data-rail")).toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(container!.querySelector("[data-mock-composer]")).not.toBeNull();

		await act(() => toggle.click());
		expect(home.getAttribute("data-rail")).toBe("closed");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");

		await act(() => {
			window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT));
		});
		expect(home.getAttribute("data-rail")).toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
	});
});
