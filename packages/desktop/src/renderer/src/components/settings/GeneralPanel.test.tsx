// @vitest-environment happy-dom
import type { ModelPrefs } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
	channelWatchEnabled: true as boolean | null,
	setChannelWatchEnabled: vi.fn(),
	modelPrefs: { hiddenModels: {}, subagentModels: {} } as
		| (ModelPrefs & { wenyouWeightMode?: "light" | "heavy" })
		| null,
	setWenyouWeightMode: vi.fn(),
	setOpen: vi.fn(),
}));
vi.mock("../../stores/settings", () => ({
	resolveWenyouWeightMode: (prefs: { wenyouWeightMode?: "light" | "heavy" } | null | undefined) =>
		prefs?.wenyouWeightMode === "heavy" ? "heavy" : "light",
	useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
}));
vi.mock("./TaskNotificationSettings", () => ({ TaskNotificationSettings: () => null }));
vi.mock("./CacheWarmingSettings", () => ({ CacheWarmingSettings: () => null }));
vi.mock("../onboarding/NtqqConfigSection", () => ({
	NtqqConfigSection: () => <div data-testid="ntqq-config">ntqq</div>,
}));

import { useI18nStore } from "../../i18n";
import { useHoverPreviewStore } from "../../stores/wenyou-hover-preview";
import { GeneralPanel } from "./GeneralPanel";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.clearAllMocks();
	settings.channelWatchEnabled = true;
	settings.modelPrefs = { hiddenModels: {}, subagentModels: {} };
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	useHoverPreviewStore.setState(useHoverPreviewStore.getInitialState());
	localStorage.removeItem("wenyou.hoverPreview.enabled");
	localStorage.removeItem("wenyou.hoverPreview.delayMs");
	host.remove();
	vi.unstubAllGlobals();
});

it("不显示 Code Mode 开关与语言切换器，保留文游运行档位、频道唤醒开关和本机 NTQQ 配置", async () => {
	await act(async () => root.render(<GeneralPanel />));
	expect(host.textContent).not.toContain("Code Mode");
	expect(host.textContent).not.toContain("界面语言");
	expect(host.textContent).toContain("文游运行档位");
	expect(host.textContent).toContain("新开或重开会话生效");
	expect(host.querySelector('[data-testid="ntqq-config"]')).not.toBeNull();
	const switches = host.querySelectorAll<HTMLButtonElement>('[role="switch"]');
	expect(switches).toHaveLength(2);
	expect(switches[0]?.getAttribute("aria-checked")).toBe("true");
	await act(async () => switches[0]?.click());
	expect(settings.setChannelWatchEnabled).toHaveBeenCalledWith(false);
});

it("文游运行档位默认轻量省流，支持切换到重量全开并调用 setWenyouWeightMode", async () => {
	await act(async () => root.render(<GeneralPanel />));
	const radios = host.querySelectorAll<HTMLButtonElement>('[role="radio"]');
	expect(radios).toHaveLength(2);
	expect(radios[0]?.textContent).toBe("轻量省流（默认）");
	expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
	expect(radios[1]?.textContent).toBe("重量全开");
	expect(radios[1]?.getAttribute("aria-checked")).toBe("false");

	await act(async () => radios[1]?.click());
	expect(settings.setWenyouWeightMode).toHaveBeenCalledWith("heavy");
});

it("频道唤醒未加载时开关保持禁用", async () => {
	settings.channelWatchEnabled = null;
	await act(async () => root.render(<GeneralPanel />));
	const sw = host.querySelector<HTMLButtonElement>('[role="switch"]');
	expect(sw?.disabled).toBe(true);
});

it("悬停原话预览默认 1.5s，支持五档蓄力和独立开关，并记住选择", async () => {
	await act(async () => root.render(<GeneralPanel />));
	const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="悬停原话预览"]')!;
	const delays = host.querySelector<HTMLFieldSetElement>('fieldset[aria-label="蓄力时长"]')!;
	expect(toggle.getAttribute("aria-checked")).toBe("true");
	expect(delays.querySelector('[aria-pressed="true"]')?.textContent).toBe("1.5s");
	expect(host.textContent).toContain("0 Token");
	const buttons = Array.from(delays.querySelectorAll("button"));
	expect(buttons.map((button) => button.textContent)).toEqual(["1s", "1.5s", "2s", "2.5s", "3s"]);
	for (const button of buttons) {
		await act(async () => button.click());
		const ms = Number.parseFloat(button.textContent!) * 1000;
		expect(button.getAttribute("aria-pressed")).toBe("true");
		expect(useHoverPreviewStore.getState().hoverPreviewDelayMs).toBe(ms);
		expect(localStorage.getItem("wenyou.hoverPreview.delayMs")).toBe(String(ms));
	}
	await act(async () => toggle.click());
	expect(delays.disabled).toBe(true);
	expect(useHoverPreviewStore.getState().hoverPreviewEnabled).toBe(false);
	expect(localStorage.getItem("wenyou.hoverPreview.enabled")).toBe("false");
	await act(async () => toggle.click());
	expect(delays.disabled).toBe(false);
	expect(delays.querySelector('[aria-pressed="true"]')?.textContent).toBe("3s");
	expect(settings.setChannelWatchEnabled).not.toHaveBeenCalled();
});
