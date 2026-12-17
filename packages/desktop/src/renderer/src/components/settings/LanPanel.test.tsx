// @vitest-environment happy-dom
import type { LanStatus } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writeText = vi.hoisted(() => vi.fn(async () => {}));
const piMocks = vi.hoisted(() => ({
	lanGetStatus: vi.fn<() => Promise<LanStatus>>(),
	lanSetEnabled: vi.fn<(args: { enabled: boolean }) => Promise<LanStatus>>(),
	lanSetRemoteControl: vi.fn<(args: { enabled: boolean }) => Promise<LanStatus>>(),
}));

vi.mock("../../api", () => ({ getPi: () => piMocks }));

import { useI18nStore } from "../../i18n";
import { LanPanel } from "./LanPanel";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const off: LanStatus = {
	enabled: false,
	port: null,
	urls: [],
	qrDataUrl: null,
	clients: 0,
	remoteControl: false,
};
const on: LanStatus = {
	enabled: true,
	port: 7331,
	urls: ["http://192.168.1.7:7331/?t=abc123", "http://100.101.2.3:7331/?t=abc123"],
	qrDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
	clients: 2,
	remoteControl: false,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.clearAllMocks();
});

describe("跨设备互联面板", () => {
	it("默认关闭：只显示总开关，不显示二维码与地址", async () => {
		piMocks.lanGetStatus.mockResolvedValue(off);
		await act(async () => root.render(<LanPanel />));
		expect(piMocks.lanGetStatus).toHaveBeenCalledOnce();
		expect(container.querySelector("img")).toBeNull();
		expect(container.textContent).toContain("跨设备互联");
		expect(container.textContent).toContain("安全提示");
		expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
	});

	it("开启后显示二维码、端口、设备数与分组的可复制地址", async () => {
		piMocks.lanGetStatus.mockResolvedValue(off);
		piMocks.lanSetEnabled.mockResolvedValue(on);
		await act(async () => root.render(<LanPanel />));
		const toggle = container.querySelector('[role="switch"]');
		await act(async () => toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(piMocks.lanSetEnabled).toHaveBeenCalledWith({ enabled: true });

		const image = container.querySelector("img");
		expect(image?.getAttribute("src")).toBe(on.qrDataUrl);
		expect(image?.getAttribute("alt")).toBe("观察页二维码");
		expect(container.textContent).toContain("监听端口：7331");
		expect(container.textContent).toContain("已连接 2 台设备");
		expect(container.textContent).toContain("局域网地址");
		expect(container.textContent).toContain("Tailscale 地址");
		expect(container.querySelectorAll("code")).toHaveLength(2);

		const copyButtons = [...container.querySelectorAll("button")].filter(
			(button) => button.textContent === "复制",
		);
		expect(copyButtons).toHaveLength(2);
		await act(async () => copyButtons[0]?.click());
		expect(writeText).toHaveBeenCalledWith(on.urls[0]);
		expect(
			[...container.querySelectorAll("button")].filter((button) => button.textContent === "已复制"),
		).toHaveLength(1);
	});

	it("关闭开关时停服并回到无地址状态", async () => {
		piMocks.lanGetStatus.mockResolvedValue(on);
		piMocks.lanSetEnabled.mockResolvedValue(off);
		await act(async () => root.render(<LanPanel />));
		const toggle = container.querySelector('[role="switch"]');
		await act(async () => toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(piMocks.lanSetEnabled).toHaveBeenCalledWith({ enabled: false });
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelectorAll("code")).toHaveLength(0);
	});

	it("远程控制是独立二级开关，切换即时生效", async () => {
		piMocks.lanGetStatus.mockResolvedValue(on);
		piMocks.lanSetRemoteControl.mockResolvedValue({ ...on, remoteControl: true });
		await act(async () => root.render(<LanPanel />));
		const switches = [...container.querySelectorAll('[role="switch"]')];
		expect(switches).toHaveLength(2);
		await act(async () => switches[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(piMocks.lanSetRemoteControl).toHaveBeenCalledWith({ enabled: true });
		expect(switches[1]?.getAttribute("aria-checked")).toBe("true");
		expect(piMocks.lanSetEnabled).not.toHaveBeenCalled();
	});

	it("远端环境给出友好提示且不调用本机服务", async () => {
		const { EnvironmentContext } = await import("../../environment-context");
		await act(async () =>
			root.render(
				<EnvironmentContext.Provider value={{ kind: "ssh", connectionId: "c1", environmentId: "e1" }}>
					<LanPanel />
				</EnvironmentContext.Provider>,
			),
		);
		expect(piMocks.lanGetStatus).not.toHaveBeenCalled();
		expect(container.textContent).toContain("只在本机环境可用");
		expect(container.querySelector('[role="switch"]')).toBeNull();
	});
});
