import { type BrowserWindow, Menu, MenuItem, type MenuItemConstructorOptions } from "electron";

export function clampWindowZoom(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 1;
	return Math.min(2, Math.max(1, Math.round(value * 10) / 10));
}

type ZoomAction = "zoomIn" | "zoomOut" | "resetZoom";

function installZoomMenu(change: (action: ZoomAction) => void): void {
	const zoomItem = (role: ZoomAction, accelerator: string): MenuItemConstructorOptions => ({
		id: role.toLowerCase(),
		label: new MenuItem({ role }).label,
		accelerator,
		enabled: true,
		visible: true,
		registerAccelerator: true,
		click: () => change(role),
	});
	const mac = process.platform === "darwin";
	const template: MenuItemConstructorOptions[] = [];
	if (mac) template.push({ role: "appMenu" }, { role: "fileMenu" }, { role: "editMenu" });
	const submenu: MenuItemConstructorOptions[] = [];
	if (mac)
		submenu.push(
			{ role: "reload" },
			{ role: "forceReload" },
			{ role: "toggleDevTools" },
			{ type: "separator" },
		);
	submenu.push(
		zoomItem("resetZoom", "CmdOrCtrl+0"),
		zoomItem("zoomIn", "CmdOrCtrl+="),
		zoomItem("zoomOut", "CmdOrCtrl+-"),
	);
	if (mac) submenu.push({ type: "separator" }, { role: "togglefullscreen" });
	template.push({ role: "viewMenu", submenu });
	if (mac) template.push({ role: "windowMenu" }, { role: "help" });
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function lockWindowZoom(window: BrowserWindow, initial = 1, persist?: (factor: number) => void): void {
	const contents = window.webContents;
	let factor = clampWindowZoom(initial);
	let ready = false;
	const apply = () => {
		contents.setZoomFactor(factor);
		void contents
			.executeJavaScript(`document.documentElement.style.setProperty("--window-zoom-factor", "${factor}")`)
			.catch(() => {});
	};
	const change = (action: ZoomAction) => {
		if (!ready || contents.isDestroyed()) return;
		const next = action === "resetZoom" ? 1 : clampWindowZoom(factor + (action === "zoomIn" ? 0.1 : -0.1));
		if (next === factor) return;
		factor = next;
		apply();
		persist?.(factor);
	};
	// Setting zoom before the first paint can stall ready-to-show on Linux.
	window.once("ready-to-show", () => {
		ready = true;
		apply();
		void contents.setVisualZoomLevelLimits(1, 1);
		contents.on("dom-ready", apply);
	});
	contents.on("zoom-changed", (event, direction) => {
		event.preventDefault();
		change(direction === "in" ? "zoomIn" : "zoomOut");
	});
	contents.on("before-input-event", (event, input) => {
		if ((!input.meta && !input.control) || input.alt || input.isComposing) return;
		if (!["+", "=", "-", "0"].includes(input.key)) return;
		event.preventDefault();
		if (input.type === "keyUp") return;
		change(input.key === "0" ? "resetZoom" : input.key === "-" ? "zoomOut" : "zoomIn");
	});
	installZoomMenu(change);
}
