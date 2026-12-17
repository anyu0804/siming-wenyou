import { create } from "zustand";

const ENABLED_KEY = "wenyou.hoverPreview.enabled";
const DELAY_KEY = "wenyou.hoverPreview.delayMs";
export const HOVER_PREVIEW_DELAYS = [1000, 1500, 2000, 2500, 3000] as const;

function clampDelay(ms: number) {
	return Number.isFinite(ms) ? Math.max(1000, Math.min(3000, Math.round(ms / 500) * 500)) : 1500;
}

function readPreference(key: string) {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function savePreference(key: string, value: number | boolean) {
	try {
		localStorage.setItem(key, String(value));
	} catch {
		// 存储不可用时仍允许在本次会话调整。
	}
}

interface HoverPreferences {
	hoverPreviewEnabled: boolean;
	hoverPreviewDelayMs: number;
	setHoverPreviewEnabled: (enabled: boolean) => void;
	setHoverPreviewDelayMs: (ms: number) => void;
}

export const useHoverPreviewStore = create<HoverPreferences>((set) => ({
	hoverPreviewEnabled: readPreference(ENABLED_KEY) !== "false",
	hoverPreviewDelayMs: clampDelay(Number(readPreference(DELAY_KEY) || 1500)),
	setHoverPreviewEnabled: (enabled) => {
		savePreference(ENABLED_KEY, enabled);
		set({ hoverPreviewEnabled: enabled });
	},
	setHoverPreviewDelayMs: (ms) => {
		const delay = clampDelay(ms);
		savePreference(DELAY_KEY, delay);
		set({ hoverPreviewDelayMs: delay });
	},
}));
