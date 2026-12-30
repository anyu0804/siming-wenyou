// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import { COMPOSER_FOCUS_EVENT } from "./stores/drafts";
import { useWenyouCanvasStore } from "./stores/wenyou-canvas";

const fixture = vi.hoisted(() => ({ platform: "win32", refresh: vi.fn() }));
vi.mock("./api", () => ({
	getPi: () => ({ platform: fixture.platform, setNotificationLanguage: async () => {} }),
}));
vi.mock("./hooks/use-session-event-bridge", () => ({ useSessionEventBridge: vi.fn() }));
vi.mock("./hooks/use-wenyou-bridge", () => ({ useWenyouBridge: vi.fn() }));
vi.mock("./lib/use-session-gc", () => ({ useSessionGc: vi.fn() }));
vi.mock("./lib/workspace-actions", () => ({ useWorkspaceRemoval: vi.fn() }));
vi.mock("./lib/daily", () => ({ initDailyDir: vi.fn(), isDailyCwd: () => false }));
vi.mock("./splash", () => ({ finishSplash: vi.fn() }));
vi.mock("./stores/app-quit", () => ({ initAppQuit: vi.fn() }));
vi.mock("./stores/update", () => ({ initUpdateStore: vi.fn() }));
vi.mock("./stores/task-notification-navigation", () => ({ initTaskNotificationNavigation: vi.fn() }));
vi.mock("./stores/channel-subscriptions", () => ({
	initChannelSubscriptions: vi.fn(),
	syncActiveSession: vi.fn(),
	invalidateChannelSubscriptionQueries: vi.fn(),
}));
vi.mock("./stores/navigation-persistence-status", () => ({
	useNavigationPersistenceStatus: { getState: () => ({ read: "loading" }) },
}));
vi.mock("./stores/sessions", () => {
	const state = {
		activeSessionId: null,
		sessions: [],
		newSessionDraft: { cwd: "world" },
		activateNewSessionDraft: vi.fn(),
		loadModels: async () => {},
	};
	return { useSessionsStore: Object.assign((select: any) => select(state), { getState: () => state }) };
});
vi.mock("./stores/projects", () => ({
	useProjectsStore: (select: any) => select({ allSessions: [], load: vi.fn() }),
	loadReferencedSessionMetadata: vi.fn(),
}));
vi.mock("./components/chat/CornerStack", () => ({ CornerStack: () => null }));
vi.mock("./components/chat/MessageList", () => ({ MessageList: () => null }));
vi.mock("./components/chat/TodoPanel", () => ({ TodoPanel: () => null }));
vi.mock("./components/chat/SubagentBackButton", () => ({ SubagentBackButton: () => null }));
vi.mock("./components/composer/Composer", () => ({ Composer: () => <textarea aria-label="Draft" /> }));
vi.mock("./components/session/ProjectBranchPicker", () => ({
	ProjectBranchPicker: () => <button type="button">Project</button>,
}));
vi.mock("./components/session/SessionRail", () => ({ SessionRail: () => null }));
vi.mock("./components/session/UpdateButton", () => ({ UpdateButton: () => null }));
vi.mock("./components/session/DockSlot", () => ({ DockSlot: () => null }));
vi.mock("./components/session/TrustDialog", () => ({ TrustDialog: () => null }));
vi.mock("./components/session/SessionMediaMaintenanceDialog", () => ({
	SessionMediaMaintenanceDialog: () => null,
}));
vi.mock("./components/onboarding/WelcomeOnboardingDialog", () => ({ WelcomeOnboardingDialog: () => null }));
vi.mock("./components/settings/SettingsDialog", () => ({ SettingsDialog: () => null }));
vi.mock("./components/sidebar/Sidebar", () => ({ Sidebar: () => <aside className="sidebar" /> }));
vi.mock("./components/Toaster", () => ({ Toaster: () => null }));
vi.mock("./components/wenyou/BriefingPanel", () => ({ BriefingPanel: () => null }));
vi.mock("./components/wenyou/PolicyDeskPanel", () => ({
	PolicyDeskPanel: () => <iframe title="Test sandbox" srcDoc="<p>Map</p>" />,
}));
vi.mock("./components/wenyou/PendingRulingsDrawer", () => ({ PendingRulingsDrawer: () => null }));
vi.mock("./components/wenyou/SourceContextDrawer", () => ({ SourceContextDrawer: () => null }));

const initial = useWenyouCanvasStore.getState();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let media: MediaQueryList;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	media = window.matchMedia("(max-width: 760px)");
	const matchMedia = window.matchMedia.bind(window);
	vi.stubGlobal("matchMedia", (query: string) => (query === media.media ? media : matchMedia(query)));
	vi.spyOn(media, "matches", "get").mockReturnValue(false);
	fixture.platform = "win32";
	fixture.refresh.mockClear();
	useWenyouCanvasStore.setState({
		open: true,
		maximized: true,
		activeTab: "policy-desk",
		cwd: "world",
		refreshOverview: fixture.refresh,
		overview: { initialized: true, unreportedCount: 42 } as NonNullable<typeof initial.overview>,
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	useWenyouCanvasStore.setState(initial);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("keeps the Desk banner flat, follows adviser order, and focuses both skip targets", async () => {
	await act(async () => root.render(<App />));
	const links = host.querySelectorAll<HTMLAnchorElement>(".wy-skip-link");
	expect(host.querySelector("a, button, input, textarea")).toBe(links[0]);
	expect([...links].map((link) => link.hash)).toEqual(["#wenyou-canvas", "#main-content"]);
	expect(host.querySelector("header[aria-label] .wy-titlebar-slot > div.wy-head")).not.toBeNull();
	expect(host.querySelector("header header")).toBeNull();
	expect(host.querySelector(".wy-picker + .wy-compose")).not.toBeNull();
	for (const link of links) {
		await act(() => link.click());
		expect(document.activeElement).toBe(host.querySelector(link.hash));
	}
	const sandbox = host.querySelector("iframe")!;
	const frameDocument = sandbox.contentDocument;
	expect(frameDocument?.body.textContent).toBe("Map");
	const draft = host.querySelector("textarea")!;
	draft.value = "unsent";
	const canvas = host.querySelector("#wenyou-canvas")!;
	const removed: Node[] = [];
	const observer = new MutationObserver((records) => {
		for (const record of records) removed.push(...record.removedNodes);
	});
	observer.observe(host, { childList: true, subtree: true });
	await act(() => useWenyouCanvasStore.setState({ maximized: false }));
	expect(host.querySelector(".wy-compose + .wy-picker")).not.toBeNull();
	expect(host.querySelector("#wenyou-canvas > header.wy-head")).not.toBeNull();
	expect(host.querySelector(".wy-skip-link")?.getAttribute("href")).toBe("#main-content");
	await act(() => useWenyouCanvasStore.setState({ maximized: true }));
	await new Promise((resolve) => setTimeout(resolve, 0));
	observer.disconnect();
	expect(removed).not.toContain(canvas);
	expect(host.querySelector("iframe")).toBe(sandbox);
	expect(sandbox.contentDocument).toBe(frameDocument);
	expect(host.querySelector("textarea")?.value).toBe("unsent");
});

it("switches narrow panes without losing refresh, unread count, or the composer focus request", async () => {
	await act(async () => root.render(<App />));
	vi.spyOn(media, "matches", "get").mockReturnValue(true);
	await act(async () => media.dispatchEvent(new Event("change")));
	const chat = host.querySelector("[data-session-page]")!;
	const canvas = host.querySelector("#wenyou-canvas")!;
	const button = host.querySelector<HTMLButtonElement>('.wy-pane-switch [aria-controls="main-content"]')!;
	expect(chat.hasAttribute("inert")).toBe(true);
	expect(canvas.querySelector(".wy-nav-unread")?.textContent).toContain("42");
	await act(() => canvas.querySelector<HTMLButtonElement>(".wy-refresh")!.click());
	expect(fixture.refresh).toHaveBeenCalledOnce();
	await act(() => button.click());
	expect(button.getAttribute("aria-pressed")).toBe("true");
	expect(chat.hasAttribute("inert")).toBe(false);
	expect(canvas.hasAttribute("inert")).toBe(true);
	await act(() => host.querySelector<HTMLAnchorElement>('a[href="#wenyou-canvas"]')!.click());
	expect(document.activeElement).toBe(canvas);
	expect(canvas.hasAttribute("inert")).toBe(false);
	await act(async () => window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT)));
	expect(chat.hasAttribute("inert")).toBe(false);
	await act(() => useWenyouCanvasStore.setState({ open: false }));
	expect(host.querySelector('a[href="#wenyou-canvas"]')).toBeNull();
	expect(host.querySelector(".wy-pane-switch")).toBeNull();
});

it.each([
	["win32", "padding-right", 140],
	["darwin", "padding-left", 80],
] as const)("reserves a zoom-compensated native inset on %s", async (platform, side, inset) => {
	fixture.platform = platform;
	await act(async () => root.render(<App />));
	const style = host.querySelector<HTMLElement>("header[aria-label]")?.style;
	expect(style?.getPropertyValue(side)).toBe(`calc(${inset}px / var(--window-zoom-factor, 1))`);
});

it("keeps visual reading flow and compact actions without hiding the session at the breakpoint", () => {
	const css = readFileSync(join(__dirname, "styles", "wenyou.css"), "utf8");
	expect(css).toMatch(/\.wy-workspace\[data-layout="desk"\]\s*\{\s*reading-flow: flex-visual;/);
	expect(css).not.toMatch(
		/(?:\.wy-refresh|\.wy-nav-unread|\[data-session-page\])[^{}]*\{[^{}]*display: none/,
	);
	expect(css).not.toMatch(/\.wy-home\[data-adviser="true"\] \.wy-(?:picker|compose)\s*\{[^{}]*order:/);
	expect(css).toMatch(/@media \(max-width: 760px\)[\s\S]*?\[data-session-page\][^{}]*\{[^{}]*min-width: 0/);
});
