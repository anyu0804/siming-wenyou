import { BUILTIN_PIXI_SANDBOX_URL, WENYOU_SANDBOX_PROTOCOL } from "@percho/shared";
import type { StoreApi } from "zustand";
import { sanitizePixiSandboxUrl } from "../components/wenyou/wenyou-helpers";
import { pushExtensionToast } from "./toasts";
import type { WenyouCanvasState } from "./wenyou-canvas-types";

type CanvasStore = StoreApi<WenyouCanvasState>;
export const WENYOU_CANVAS_MIN_WIDTH = 380;
export const WENYOU_CANVAS_MAX_WIDTH = 1040;
export const WENYOU_CANVAS_DEFAULT_WIDTH = 560;

const LAYOUT_KEY = "wenyou.canvas.layout";
export function prefersDesk(): boolean {
	try {
		return localStorage.getItem(LAYOUT_KEY) !== "chat";
	} catch {
		return true;
	}
}

const WIDTH_STORAGE_KEY = "wenyou.canvas.width";
const PIXI_URL_STORAGE_KEY = "wenyou.canvas.pixiUrl";

function clampWidth(raw: number): number {
	if (!Number.isFinite(raw)) return WENYOU_CANVAS_DEFAULT_WIDTH;
	return Math.round(Math.min(WENYOU_CANVAS_MAX_WIDTH, Math.max(WENYOU_CANVAS_MIN_WIDTH, raw)));
}

export function readStoredWidth(): number {
	try {
		const saved = localStorage.getItem(WIDTH_STORAGE_KEY);
		if (!saved) return WENYOU_CANVAS_DEFAULT_WIDTH;
		return clampWidth(Number(saved));
	} catch {
		return WENYOU_CANVAS_DEFAULT_WIDTH;
	}
}

const PIXI_URL_MIGRATED_KEY = "wenyou.canvas.pixiUrl.migratedBuiltin";
const LEGACY_ALWAYS_UPGRADE_URLS = new Set(["http://127.0.0.1:4173", "http://127.0.0.1:4173/"]);
const LEGACY_PRE_BUILTIN_URLS = new Set([
	"http://127.0.0.1:4173",
	"http://127.0.0.1:4173/",
	"http://127.0.0.1:5173",
	"http://127.0.0.1:5173/",
]);

export function resolveSandboxOrigin(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) return null;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === `${WENYOU_SANDBOX_PROTOCOL}:`) {
			return parsed.hostname.toLowerCase() === "app" ? `${WENYOU_SANDBOX_PROTOCOL}://app` : null;
		}
		return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
	} catch {
		return null;
	}
}

export function isBuiltinSandboxUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return parsed.protocol === `${WENYOU_SANDBOX_PROTOCOL}:` && parsed.hostname.toLowerCase() === "app";
	} catch {
		return false;
	}
}

export function readStoredPixiUrl(): string {
	try {
		const saved = localStorage.getItem(PIXI_URL_STORAGE_KEY)?.trim();
		const migrated = localStorage.getItem(PIXI_URL_MIGRATED_KEY) === "1";
		if (!saved) {
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		if (LEGACY_ALWAYS_UPGRADE_URLS.has(saved) || (!migrated && LEGACY_PRE_BUILTIN_URLS.has(saved))) {
			localStorage.setItem(PIXI_URL_STORAGE_KEY, BUILTIN_PIXI_SANDBOX_URL);
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		const sanitized = sanitizePixiSandboxUrl(saved);
		if (!sanitized) {
			localStorage.setItem(PIXI_URL_STORAGE_KEY, BUILTIN_PIXI_SANDBOX_URL);
			localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			return BUILTIN_PIXI_SANDBOX_URL;
		}
		return sanitized;
	} catch {
		return BUILTIN_PIXI_SANDBOX_URL;
	}
}

export function createCanvasLayoutActions(
	set: CanvasStore["setState"],
	get: CanvasStore["getState"],
): Pick<
	WenyouCanvasState,
	"setMaximized" | "toggleMaximized" | "setPixiUrl" | "previewWidth" | "commitWidth"
> {
	let frame: number | null = null;
	let pendingWidth: number | null = null;
	function flushWidth() {
		frame = null;
		const width = pendingWidth;
		pendingWidth = null;
		if (width !== null && width !== get().width) set({ width });
	}
	return {
		setMaximized: (maximized) => {
			set({ maximized });
			try {
				localStorage.setItem(LAYOUT_KEY, maximized ? "desk" : "chat");
			} catch {
				// 仍可在本次会话内切换。
			}
		},
		toggleMaximized: () => get().setMaximized(!get().maximized),

		previewWidth: (raw) => {
			pendingWidth = clampWidth(raw);
			if (frame !== null) return;
			if (typeof requestAnimationFrame === "undefined") flushWidth();
			else frame = requestAnimationFrame(flushWidth);
		},
		commitWidth: () => {
			if (frame !== null) cancelAnimationFrame(frame);
			flushWidth();
			try {
				localStorage.setItem(WIDTH_STORAGE_KEY, String(get().width));
			} catch {
				// ignore storage failure
			}
		},

		setPixiUrl: (pixiUrl) => {
			const sanitized = sanitizePixiSandboxUrl(pixiUrl);
			if (!sanitized) {
				pushExtensionToast(
					"warning",
					"沙盘仅支持内置 wenyou-sandbox://app 或本机/私有局域网 http:// / https:// 地址",
					"司命",
				);
				return;
			}
			set({ pixiUrl: sanitized });
			try {
				localStorage.setItem(PIXI_URL_STORAGE_KEY, sanitized);
				localStorage.setItem(PIXI_URL_MIGRATED_KEY, "1");
			} catch {
				// ignore storage failure
			}
		},
	};
}
