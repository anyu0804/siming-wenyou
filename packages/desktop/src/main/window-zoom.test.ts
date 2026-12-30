import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ menu: [] as Electron.MenuItemConstructorOptions[], state: null as any }));
vi.mock("electron", () => ({
	app: { getPath: () => "mock-storage" },
	MenuItem: class {
		label: string;
		constructor({ role }: Electron.MenuItemConstructorOptions) {
			this.label = String(role);
		}
	},
	Menu: {
		buildFromTemplate: (template: unknown) => template,
		setApplicationMenu: (menu: Electron.MenuItemConstructorOptions[]) => {
			native.menu = menu;
		},
	},
}));
vi.mock("@percho/backend", () => ({
	createLogger: () => ({ error: vi.fn() }),
	JsonStore: class {
		async read() {
			return native.state;
		}
		async update(update: (previous: unknown) => unknown) {
			native.state = update(native.state);
		}
	},
}));

import { loadUiState, saveUiState } from "./ui-state";
import { lockWindowZoom } from "./window-zoom";

function windowFixture(initial = 1) {
	let zoom = 0.912870929;
	const contents = Object.assign(new EventEmitter(), {
		setZoomFactor: vi.fn((value: number) => {
			zoom = value;
		}),
		getZoomFactor: () => zoom,
		isDestroyed: () => false,
		executeJavaScript: vi.fn(async (_script: string) => {}),
		setVisualZoomLevelLimits: vi.fn(async () => {}),
	});
	const window = Object.assign(new EventEmitter(), { webContents: contents });
	const persist = vi.fn((factor: number) => saveUiState({ windowZoomFactor: factor }));
	lockWindowZoom(window as unknown as Electron.BrowserWindow, initial, persist);
	return { window, contents, persist };
}
beforeEach(() => {
	native.menu = [];
	native.state = null;
});

it("waits for the first paint before setting zoom, then restores 100% on reload", () => {
	const { window, contents } = windowFixture();
	contents.emit("dom-ready");
	expect(contents.setZoomFactor).not.toHaveBeenCalled();
	expect(contents.setVisualZoomLevelLimits).not.toHaveBeenCalled();
	window.emit("ready-to-show");
	expect(contents.getZoomFactor()).toBe(1);
	expect(contents.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);
	contents.setZoomFactor(0.912870929);
	contents.emit("dom-ready");
	expect(contents.getZoomFactor()).toBe(1);
	const event = { preventDefault: vi.fn() };
	contents.setZoomFactor(1.2);
	contents.emit("zoom-changed", event, "in");
	expect(event.preventDefault).toHaveBeenCalledOnce();
	expect(contents.getZoomFactor()).toBe(1.1);
	contents.emit("zoom-changed", event, "out");
	expect(contents.getZoomFactor()).toBe(1);
});

it.each([
	[0.6, 1],
	[1.5, 1.5],
	[3, 2],
	[Number.NaN, 1],
])("clamps %s, restores it after paint and syncs CSS on reload", (initial, expected) => {
	const { window, contents, persist } = windowFixture(initial);
	window.emit("ready-to-show");
	expect(contents.getZoomFactor()).toBe(expected);
	contents.setZoomFactor(0.8);
	contents.emit("dom-ready");
	expect(contents.getZoomFactor()).toBe(expected);
	expect(contents.executeJavaScript).toHaveBeenLastCalledWith(
		expect.stringContaining(`"--window-zoom-factor", "${expected}"`),
	);
	expect(persist).not.toHaveBeenCalled();
});

it.each([
	["+", 1.6],
	["=", 1.6],
	["-", 1.4],
	["0", 1],
] as const)("handles zoom key %s once with either platform modifier", (key, expected) => {
	for (const modifier of ["meta", "control"]) {
		const { window, contents, persist } = windowFixture(1.5);
		window.emit("ready-to-show");
		const event = { preventDefault: vi.fn() };
		contents.emit("before-input-event", event, { type: "keyDown", key, [modifier]: true });
		expect(event.preventDefault).toHaveBeenCalledOnce();
		contents.emit("before-input-event", event, { type: "keyUp", key, [modifier]: true });
		expect(contents.getZoomFactor()).toBe(expected);
		expect(persist).toHaveBeenCalledExactlyOnceWith(expected);
	}
});

it.each([
	{ key: "-" },
	{ key: "+" },
	{ key: "0" },
	{ key: "c", meta: true },
	{ key: "v", control: true },
	{ key: "z", meta: true },
	{ key: "f", meta: true, control: true },
	{ key: "=", control: true, alt: true },
])("keeps ordinary typing, editing and fullscreen shortcuts (%j)", (input) => {
	const { contents } = windowFixture();
	const event = { preventDefault: vi.fn() };
	contents.emit("before-input-event", event, input);
	expect(event.preventDefault).not.toHaveBeenCalled();
});

it("retains macOS editing, window and fullscreen menu commands alongside bounded zoom", () => {
	vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
	try {
		windowFixture();
		expect(native.menu).toContainEqual({ role: "editMenu" });
		expect(native.menu).toContainEqual({ role: "windowMenu" });
		const items = native.menu.find((item) => item.role === "viewMenu")?.submenu;
		expect(items).toContainEqual({ role: "togglefullscreen" });
		expect(items).toContainEqual(expect.objectContaining({ id: "zoomin", enabled: true }));
	} finally {
		vi.unstubAllGlobals();
	}
});

it("routes enabled native View commands through the same bounds and persists across restarts", async () => {
	const { window, contents, persist } = windowFixture();
	const items = native.menu.find((item) => item.role === "viewMenu")?.submenu;
	if (!Array.isArray(items)) throw new Error("Missing View menu");
	const click = (id: string) => {
		const item = items.find((entry) => entry.id === id);
		expect(item).toMatchObject({ enabled: true, visible: true, registerAccelerator: true });
		expect(item?.role).toBeUndefined();
		item?.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
	};
	window.emit("ready-to-show");
	click("zoomout");
	expect(contents.getZoomFactor()).toBe(1);
	for (let step = 0; step < 12; step++) click("zoomin");
	expect(contents.getZoomFactor()).toBe(2);
	expect(persist).toHaveBeenCalledTimes(10);
	click("zoomout");
	await persist.mock.results.at(-1)?.value;
	await saveUiState({ uiFontSize: 26 });
	const state = await loadUiState();
	expect(state?.windowZoomFactor).toBe(1.9);
	const reopened = windowFixture(state?.windowZoomFactor);
	reopened.window.emit("ready-to-show");
	expect(reopened.contents.getZoomFactor()).toBe(1.9);
	click("resetzoom");
	expect(contents.getZoomFactor()).toBe(1);
});
