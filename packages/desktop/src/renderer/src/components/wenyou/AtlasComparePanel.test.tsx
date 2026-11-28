// @vitest-environment happy-dom
import {
	BUILTIN_PIXI_SANDBOX_URL,
	type MapSnapshotSummary,
	WENYOU_MAP_BRIDGE_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execApiMocks = vi.hoisted(() => ({
	wenyouListMapSnapshots: vi.fn<() => Promise<MapSnapshotSummary[]>>(),
	wenyouReadMapSnapshotRaw:
		vi.fn<(args: { cwd: string; relPath: string }) => Promise<{ fileName: string; content: string }>>(),
	wenyouSaveMapSnapshot: vi.fn(async () => ({ relPath: "05-沙盘与图集/active-sandbox.json" })),
	wenyouDiffMaps: vi.fn(async () => null),
}));

const piMocks = vi.hoisted(() => ({
	wenyouProbeSandbox: vi.fn(async () => ({ url: "", reachable: true, latencyMs: 1 })),
	wenyouImportMapFileDialog: vi.fn(async () => null),
	wenyouTrashMapAssetDialog: vi.fn(async () => ({ trashed: false, relPath: "" })),
	wenyouRevealFile: vi.fn(async () => undefined),
	openExternal: vi.fn(async () => undefined),
}));

const toastMocks = vi.hoisted(() => ({ pushExtensionToast: vi.fn() }));

vi.mock("../../api", () => ({ getPi: () => piMocks }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => execApiMocks }));
vi.mock("../../stores/toasts", () => ({ pushExtensionToast: toastMocks.pushExtensionToast }));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { AtlasComparePanel } from "./AtlasComparePanel";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeSnapshot(relPath: string, name: string): MapSnapshotSummary {
	return {
		id: name,
		name,
		relPath,
		format: "wenyou-project",
		theaters: [],
		sizeBytes: 128,
		modifiedAt: 1700000000000,
	};
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	execApiMocks.wenyouListMapSnapshots.mockResolvedValue([
		makeSnapshot("05-沙盘与图集/world-a.json", "world-a"),
	]);
	useWenyouCanvasStore.setState({
		cwd: "D:\\worlds\\world-a",
		overview: null,
		mapMode: "pixi-sandbox",
		pixiUrl: BUILTIN_PIXI_SANDBOX_URL,
		leftMapPath: null,
		rightMapPath: null,
		syncViewport: true,
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

function attachMockIframeWindow(iframe: HTMLIFrameElement) {
	const postMessage = vi.fn();
	const mockWin = { postMessage } as unknown as Window;
	Object.defineProperty(iframe, "contentWindow", {
		configurable: true,
		value: mockWin,
	});
	return { mockWin, postMessage };
}

function dispatchSandboxReady(mockWin: Window, workspaceKey: string) {
	const event = new MessageEvent("message", {
		origin: `${WENYOU_SANDBOX_PROTOCOL}://app`,
		source: mockWin,
		data: {
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "ready",
			payload: {
				version: "1.0.0",
				activeMapId: "map-1",
				mapName: "已有地图",
				theaterCount: 1,
				workspaceKey,
			},
		},
	});
	window.dispatchEvent(event);
}

describe("AtlasComparePanel 跨世界异步载入快照防串档", () => {
	it("读取旧世界快照期间切换到新世界时，绝不向新世界 iframe 发送 forceOverwrite load_project", async () => {
		const readDeferred = deferred<{ fileName: string; content: string }>();
		execApiMocks.wenyouReadMapSnapshotRaw.mockReturnValueOnce(readDeferred.promise);

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframeA = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframeA).not.toBeNull();
		if (!iframeA) return;
		const { mockWin: winA, postMessage: postA } = attachMockIframeWindow(iframeA);

		await act(async () => {
			dispatchSandboxReady(winA, "D:\\worlds\\world-a");
		});
		postA.mockClear();

		const loadBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照");
		expect(loadBtn).toBeDefined();
		expect(loadBtn?.disabled).toBe(false);

		// 在 World A 点击载入快照，此时异步读取尚未返回
		await act(async () => {
			loadBtn?.click();
		});
		expect(execApiMocks.wenyouReadMapSnapshotRaw).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a",
			relPath: "05-沙盘与图集/world-a.json",
		});

		// 在快照读取返回前切换到 World B
		execApiMocks.wenyouListMapSnapshots.mockResolvedValueOnce([]);
		await act(async () => {
			useWenyouCanvasStore.setState({ cwd: "D:\\worlds\\world-b" });
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframeB = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframeB).not.toBeNull();
		if (!iframeB) return;
		const { postMessage: postB } = attachMockIframeWindow(iframeB);

		// 旧世界快照终于返回：必须立即中止，不得向旧/新 iframe 发送 load_project
		await act(async () => {
			readDeferred.resolve({ fileName: "world-a.json", content: '{"world":"A"}' });
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(postA.mock.calls.some(([msg]) => msg?.type === "load_project")).toBe(false);
		expect(postB.mock.calls.some(([msg]) => msg?.type === "load_project")).toBe(false);
	});

	it("留在同一世界时，异步读取完成后正常发送 load_project", async () => {
		const readDeferred = deferred<{ fileName: string; content: string }>();
		execApiMocks.wenyouReadMapSnapshotRaw.mockReturnValueOnce(readDeferred.promise);

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframeA = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframeA).not.toBeNull();
		if (!iframeA) return;
		const { mockWin: winA, postMessage: postA } = attachMockIframeWindow(iframeA);
		await act(async () => {
			dispatchSandboxReady(winA, "D:\\worlds\\world-a");
		});
		postA.mockClear();

		const loadBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照");
		await act(async () => {
			loadBtn?.click();
		});

		await act(async () => {
			readDeferred.resolve({ fileName: "world-a.json", content: '{"world":"A"}' });
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(postA).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "load_project",
				payload: expect.objectContaining({
					fileName: "world-a.json",
					projectJson: '{"world":"A"}',
					forceOverwrite: true,
				}),
			}),
			`${WENYOU_SANDBOX_PROTOCOL}://app`,
		);
	});

	it("超大静态图触发 onError 时先自动切 &preview=1 重试，二次失败后给出准确提示、定位原图与删除此图按钮", async () => {
		useWenyouCanvasStore.setState({
			cwd: "D:\\worlds\\world-a",
			overview: {
				initialized: true,
				worldId: "w1",
				worldTitle: "大世界",
				currentEra: "元年",
				briefings: [],
				policies: [],
				canonDocs: [],
				cursors: [],
				maps: [
					{
						name: "世界地图10.13",
						relPath: "05-沙盘与图集/世界地图10.13.png",
						assetUrl: "wenyou-asset://vault?cwd=D%3A%5Cworlds%5Cworld-a&path=05-%E6%B2%99%E7%9B%98%E4%B8%8E%E5%9B%BE%E9%9B%86%2F%E4%B8%96%E7%95%8C%E5%9C%B0%E5%9B%BE10.13.png",
						sizeBytes: 200_360_000,
						modifiedAt: 1700000000000,
					},
				],
			} as never,
			mapMode: "single",
			leftMapPath: "05-沙盘与图集/世界地图10.13.png",
		});
		execApiMocks.wenyouListMapSnapshots.mockResolvedValueOnce([
			{
				...makeSnapshot("05-沙盘与图集/gaul.map", "gaul"),
				format: "fmg-map",
			},
		]);

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
		});

		// 主下拉框同时列出静态地图与 .map 沙盘地图，并提供删除此图入口
		const mainSelect = host.querySelector<HTMLSelectElement>('select[aria-label="选择主图或左侧地图"]');
		expect(mainSelect?.textContent).toContain("世界地图10.13");
		expect(mainSelect?.textContent).toContain("gaul (.map)");

		const img = host.querySelector<HTMLImageElement>("img");
		expect(img).not.toBeNull();
		expect(img?.getAttribute("src")).not.toContain("preview=1");

		// 第一次解码失败 -> 自动切 &preview=1 重试并显示预览生成提示
		await act(async () => {
			img?.dispatchEvent(new Event("error"));
		});
		expect(img?.getAttribute("src")).toContain("preview=1");
		expect(host.textContent).toContain("正在为超大尺寸地图生成流畅预览");

		// 第二次预览也失败 -> 展示准确错误、定位原图、删除此图与切到动态沙盘（不再出现误导文案）
		await act(async () => {
			img?.dispatchEvent(new Event("error"));
		});
		expect(host.textContent).toContain("地图图像过大或格式特殊，当前窗口无法直接解码");
		expect(host.textContent).not.toContain("请确认文件位于工作区允许目录内");
		expect(host.textContent).toContain("在文件夹中定位原图（用系统看图器打开）");
		expect(host.textContent).toContain("切到动态沙盘");

		const revealBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("在文件夹中定位原图"),
		);
		await act(async () => {
			revealBtn?.click();
		});
		expect(piMocks.wenyouRevealFile).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a",
			relPath: "05-沙盘与图集/世界地图10.13.png",
		});
	});

	it("支持在动态沙盘删除快照与清空沙盘（发送 reset_sandbox 并静默清理 active-sandbox.json）", async () => {
		execApiMocks.wenyouListMapSnapshots.mockResolvedValue([
			makeSnapshot("05-沙盘与图集/active-sandbox.json", "active-sandbox"),
			{ ...makeSnapshot("05-沙盘与图集/gaul.map", "gaul"), format: "fmg-map" },
		]);
		piMocks.wenyouTrashMapAssetDialog.mockResolvedValue({
			trashed: true,
			relPath: "05-沙盘与图集/gaul.map",
		});

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframe = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframe).not.toBeNull();
		if (!iframe) return;
		const { mockWin, postMessage } = attachMockIframeWindow(iframe);
		await act(async () => {
			dispatchSandboxReady(mockWin, "D:\\worlds\\world-a");
		});
		postMessage.mockClear();

		const deleteSnapshotBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "删除快照");
		expect(deleteSnapshotBtn).toBeDefined();
		await act(async () => {
			deleteSnapshotBtn?.click();
		});
		expect(piMocks.wenyouTrashMapAssetDialog).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a",
			relPath: "05-沙盘与图集/gaul.map",
		});

		const resetBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "清空沙盘");
		expect(resetBtn).toBeDefined();
		await act(async () => {
			resetBtn?.click();
		});
		expect(postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "reset_sandbox",
			}),
			`${WENYOU_SANDBOX_PROTOCOL}://app`,
		);
		expect(piMocks.wenyouTrashMapAssetDialog).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a",
			relPath: "05-沙盘与图集/active-sandbox.json",
			silent: true,
		});
	});
});
