// @vitest-environment happy-dom
import {
	BUILTIN_PIXI_SANDBOX_URL,
	type MapSnapshotSummary,
	WENYOU_ACTIVE_SANDBOX_FILE,
	WENYOU_ACTIVE_SANDBOX_PATH,
	WENYOU_EMPTY_SANDBOX_CONTENT,
	WENYOU_MAP_BRIDGE_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execApiMocks = vi.hoisted(() => ({
	wenyouGetOverview: vi.fn(async () => null),
	wenyouListMapSnapshots: vi.fn<() => Promise<MapSnapshotSummary[]>>(),
	wenyouReadMapSnapshotRaw:
		vi.fn<(args: { cwd: string; relPath: string }) => Promise<{ fileName: string; content: string }>>(),
	wenyouSaveMapSnapshot: vi.fn(async () => ({ relPath: "05-沙盘与图集/active-sandbox.json" })),
	wenyouDiffMaps: vi.fn(async () => null),
}));

const piMocks = vi.hoisted(() => ({
	wenyouProbeSandbox: vi.fn(async (args?: { url: string; timeoutMs?: number }) => ({
		url: args?.url ?? "",
		reachable: true,
		statusCode: 200,
		latencyMs: 1,
	})),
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
import { buildOpaqueWorkspaceKey } from "./wenyou-helpers";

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

async function openMapTools() {
	const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="地图操作"]');
	expect(trigger).not.toBeNull();
	await act(async () => trigger?.click());
}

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
	it("存回工作区的事件与保存回执合计只触发一次概览刷新", async () => {
		const cwd = "/mock/world";
		useWenyouCanvasStore.setState({ cwd });
		await act(async () => root.render(<AtlasComparePanel />));
		const iframe = host.querySelector("iframe");
		if (!iframe) throw new Error("沙盘未挂载");
		const { mockWin } = attachMockIframeWindow(iframe);
		await act(async () => dispatchSandboxReady(mockWin, cwd));
		const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "存回工作区");
		await act(async () => save?.click());
		execApiMocks.wenyouSaveMapSnapshot.mockImplementationOnce(async () => {
			useWenyouCanvasStore.getState().handleCanvasEvent({
				kind: "workspace_changed",
				reason: "map_snapshot_saved",
				cwd,
			});
			return { relPath: "05-沙盘与图集/demo.json" };
		});
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: `${WENYOU_SANDBOX_PROTOCOL}://app`,
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "project_exported",
						payload: { ok: true, workspaceKey: cwd, projectJson: "{}" },
					},
				}),
			);
		});
		expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenCalledTimes(1);
		expect(execApiMocks.wenyouGetOverview).toHaveBeenCalledExactlyOnceWith({ cwd });
	});

	it("内置沙盘的连接设置默认收起，展开设置不重载地图且不探测外部端口", async () => {
		await act(async () => root.render(<AtlasComparePanel />));
		const map = host.querySelector("iframe");
		expect(map).not.toBeNull();
		expect(host.querySelector('input[type="url"]')).toBeNull();
		expect(host.textContent).not.toMatch(/:517[34]|清空沙盘/);
		await openMapTools();
		const settings = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "开发者设置",
		);
		await act(async () => settings?.click());
		expect(host.querySelector('input[type="url"]')).not.toBeNull();
		expect(host.textContent).toContain(":5173");
		expect(host.textContent).toContain(":5174");
		expect(piMocks.wenyouProbeSandbox).not.toHaveBeenCalled();
		expect(host.querySelector("iframe")).toBe(map);
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(host.querySelector('input[type="url"]')).toBeNull();
	});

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

		await openMapTools();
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

		await openMapTools();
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
						assetUrl:
							"wenyou-asset://vault?cwd=D%3A%5Cworlds%5Cworld-a&path=05-%E6%B2%99%E7%9B%98%E4%B8%8E%E5%9B%BE%E9%9B%86%2F%E4%B8%96%E7%95%8C%E5%9C%B0%E5%9B%BE10.13.png",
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
		const mainSelect = host.querySelector<HTMLButtonElement>(
			'[role="combobox"][aria-label="选择主图或左侧地图"]',
		);
		expect(mainSelect?.textContent).toContain("世界地图10.13");
		await act(async () => mainSelect?.click());
		const list = document.querySelector('[role="listbox"]');
		expect(list?.textContent).toContain("gaul (.map)");
		expect(list?.querySelectorAll('[role="option"]:disabled')).toHaveLength(2);
		await act(async () => mainSelect?.click());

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

	it("旧世界删除地图的迟到回执不得改变新世界地图选择", async () => {
		const aMap = "05-沙盘与图集/a.png";
		const aOther = "05-沙盘与图集/a-other.png";
		const bMap = "05-沙盘与图集/b.png";
		const overview = (paths: string[]) => ({
			initialized: true, worldId: "test", worldTitle: "测试世界", currentEra: "元年",
			cursors: [], briefings: [], policies: [], canonDocs: [],
			maps: paths.map((relPath) => ({
				relPath, name: relPath, assetUrl: "wenyou-asset://test/" + relPath,
				sizeBytes: 128, modifiedAt: 1700000000000,
			})),
		}) as never;
		execApiMocks.wenyouListMapSnapshots.mockResolvedValue([]);
		const trash = deferred<{ trashed: boolean; relPath: string }>();
		piMocks.wenyouTrashMapAssetDialog.mockReturnValueOnce(trash.promise);
		useWenyouCanvasStore.setState({
			overview: overview([aMap, aOther]), mapMode: "single",
			leftMapPath: aMap, rightMapPath: aMap,
		});
		await act(async () => root.render(<AtlasComparePanel />));
		await openMapTools();
		const deleteMap = [...host.querySelectorAll("button")].find((b) => b.textContent === "删除此图");
		expect(deleteMap).toBeDefined();
		await act(async () => deleteMap!.click());
		expect(piMocks.wenyouTrashMapAssetDialog).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a", relPath: aMap,
		});
		await act(async () => {
			useWenyouCanvasStore.setState({
				cwd: "D:\\worlds\\world-b", overview: overview([bMap]),
				leftMapPath: bMap, rightMapPath: bMap,
			});
		});
		await act(async () => trash.resolve({ trashed: true, relPath: aMap }));
		expect(useWenyouCanvasStore.getState().leftMapPath).toBe(bMap);
		expect(useWenyouCanvasStore.getState().rightMapPath).toBe(bMap);
	});

	it("支持在动态沙盘删除快照；清空须等待匹配的确认，且不移除历史快照", async () => {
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

		await openMapTools();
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
		expect(piMocks.wenyouTrashMapAssetDialog).toHaveBeenCalledTimes(1);
		expect(execApiMocks.wenyouSaveMapSnapshot).not.toHaveBeenCalled();
		const resetMessage = postMessage.mock.calls.find(([msg]) => msg.type === "reset_sandbox")?.[0];
		expect(resetMessage?.requestId).toEqual(expect.any(String));
		await act(async () =>
			dispatchSandboxState(mockWin, {
				activeMapId: null,
				intentionallyEmpty: true,
				requestId: "outdated-request",
			}),
		);
		expect(execApiMocks.wenyouSaveMapSnapshot).not.toHaveBeenCalled();
		await act(async () =>
			dispatchSandboxState(mockWin, {
				activeMapId: null,
				intentionallyEmpty: true,
				requestId: resetMessage.requestId,
			}),
		);
		expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenCalledWith({
			cwd: "D:\\worlds\\world-a",
			fileName: WENYOU_ACTIVE_SANDBOX_FILE,
			content: WENYOU_EMPTY_SANDBOX_CONTENT,
		});
	});

	it("为每次 iframe 挂载生成一次性 bridgeToken 并在控制指令中携带，切换世界后自动轮换令牌", async () => {
		execApiMocks.wenyouReadMapSnapshotRaw.mockResolvedValue({
			fileName: "world-a.json",
			content: '{"world":"A"}',
		});

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframeA = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframeA).not.toBeNull();
		if (!iframeA) return;
		const srcA = iframeA.getAttribute("src") ?? "";
		const tokenA = new URL(srcA).searchParams.get("bridgeToken");
		expect(tokenA).toBeTruthy();
		expect(tokenA?.length).toBeGreaterThanOrEqual(16);

		const { mockWin: winA, postMessage: postA } = attachMockIframeWindow(iframeA);
		await act(async () => {
			dispatchSandboxReady(winA, "D:\\worlds\\world-a");
		});
		postA.mockClear();

		await openMapTools();
		const loadBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照");
		await act(async () => {
			loadBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(postA).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "load_project",
				bridgeToken: tokenA,
			}),
			`${WENYOU_SANDBOX_PROTOCOL}://app`,
		);

		// 模拟 project_loaded 解除 busy 后测试 request_export_project 与 reset_sandbox 均携带同款 bridgeToken
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: `${WENYOU_SANDBOX_PROTOCOL}://app`,
					source: winA,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "project_loaded",
						payload: { ok: true, mapName: "world-a", workspaceKey: "D:\\worlds\\world-a" },
					},
				}),
			);
		});
		postA.mockClear();

		const exportBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "存回工作区");
		await act(async () => {
			exportBtn?.click();
		});
		expect(postA).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "request_export_project",
				bridgeToken: tokenA,
			}),
			`${WENYOU_SANDBOX_PROTOCOL}://app`,
		);

		// 切换到 World B 后 iframe 重新挂载并轮换全新的随机 bridgeToken
		execApiMocks.wenyouListMapSnapshots.mockResolvedValueOnce([]);
		await act(async () => {
			useWenyouCanvasStore.setState({ cwd: "D:\\worlds\\world-b" });
			await Promise.resolve();
			await Promise.resolve();
		});
		const iframeB = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframeB).not.toBeNull();
		const tokenB = new URL(iframeB!.getAttribute("src") ?? "").searchParams.get("bridgeToken");
		expect(tokenB).toBeTruthy();
		expect(tokenB).not.toBe(tokenA);
	});

	it("外置 http(s) 沙盘严禁发送原始本机路径，改发不透明哈希并在 autosave_project 精确校验 workspaceKey", async () => {
		const lanUrl = "http://192.168.1.25:5173/";
		const secretCwd = "D:\\worlds\\secret-campaign";
		const expectedOpaqueKey = buildOpaqueWorkspaceKey(secretCwd);
		piMocks.wenyouProbeSandbox.mockImplementation(async (args?: { url: string }) => ({
			url: args?.url ?? lanUrl,
			reachable: true,
			statusCode: 200,
			latencyMs: 5,
		}));
		useWenyouCanvasStore.setState({
			cwd: secretCwd,
			pixiUrl: lanUrl,
			mapMode: "pixi-sandbox",
		});

		await act(async () => {
			root.render(<AtlasComparePanel />);
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		const iframe = host.querySelector<HTMLIFrameElement>("iframe");
		expect(iframe).not.toBeNull();
		if (!iframe) return;
		const iframeSrc = iframe.getAttribute("src") ?? "";
		expect(iframeSrc).toContain("bridgeToken=");
		expect(iframeSrc).not.toContain("secret-campaign");
		expect(iframeSrc).not.toContain("D%3A");

		const { mockWin, postMessage } = attachMockIframeWindow(iframe);
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "http://192.168.1.25:5173",
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "ready",
						payload: {
							version: "0.9.1",
							activeMapId: "m1",
							mapName: "测试图",
							theaterCount: 1,
						},
					},
				}),
			);
		});

		const syncCall = postMessage.mock.calls.find(([msg]) => msg?.type === "sync_context");
		expect(syncCall).toBeDefined();
		expect(syncCall?.[0]?.payload?.workspaceKey).toBe(expectedOpaqueKey);
		expect(syncCall?.[0]?.payload?.workspaceKey).toMatch(/^ws-[0-9a-f]{8}$/);
		expect(JSON.stringify(syncCall?.[0])).not.toContain("secret-campaign");
		expect(JSON.stringify(syncCall?.[0])).not.toContain("D:\\\\worlds");

		// 不匹配的 workspaceKey（伪造原始路径、错误哈希、或缺失字段）一律不得触发落盘
		execApiMocks.wenyouSaveMapSnapshot.mockClear();
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "http://192.168.1.25:5173",
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "autosave_project",
						payload: {
							projectJson: '{"forged":true}',
							activeMapId: "m1",
							mapName: "测试图",
							theaterCount: 1,
							workspaceKey: secretCwd,
						},
					},
				}),
			);
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "http://192.168.1.25:5173",
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "autosave_project",
						payload: {
							projectJson: '{"forged":2}',
							activeMapId: "m1",
							mapName: "测试图",
							theaterCount: 1,
							workspaceKey: "ws-00000000",
						},
					},
				}),
			);
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "http://192.168.1.25:5173",
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "autosave_project",
						payload: {
							projectJson: '{"forged":"missing-key"}',
							activeMapId: "m1",
							mapName: "测试图",
							theaterCount: 1,
						},
					},
				}),
			);
		});
		expect(execApiMocks.wenyouSaveMapSnapshot).not.toHaveBeenCalled();

		// 匹配不透明哈希的 autosave_project 正常写盘
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "http://192.168.1.25:5173",
					source: mockWin,
					data: {
						protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
						type: "autosave_project",
						payload: {
							projectJson: '{"valid":true}',
							activeMapId: "m1",
							mapName: "测试图",
							theaterCount: 1,
							workspaceKey: expectedOpaqueKey,
						},
					},
				}),
			);
		});
		expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenCalledWith({
			cwd: secretCwd,
			fileName: "active-sandbox.json",
			content: '{"valid":true}',
		});
	});

	it("handleCanvasEvent open_maps 拦截 Agent 静默切至未确认外部 http(s) 源，但放行内置源与同源路径", () => {
		const cwd = "D:\\worlds\\world-a";
		useWenyouCanvasStore.setState({
			cwd,
			pixiUrl: BUILTIN_PIXI_SANDBOX_URL,
			open: false,
		});

		// 1) 当前为内置沙盘时，Agent 尝试切到外部 LAN 或公网源 -> 忽略并弹轻提示
		useWenyouCanvasStore.getState().handleCanvasEvent({
			kind: "open_maps",
			cwd,
			mode: "pixi-sandbox",
			pixiUrl: "http://192.168.1.88:5173/",
		});
		expect(useWenyouCanvasStore.getState().pixiUrl).toBe(BUILTIN_PIXI_SANDBOX_URL);
		expect(toastMocks.pushExtensionToast).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("外部沙盘地址"),
			"司命",
		);

		toastMocks.pushExtensionToast.mockClear();
		useWenyouCanvasStore.getState().handleCanvasEvent({
			kind: "open_maps",
			cwd,
			mode: "pixi-sandbox",
			pixiUrl: "https://evil.example/sandbox",
		});
		expect(useWenyouCanvasStore.getState().pixiUrl).toBe(BUILTIN_PIXI_SANDBOX_URL);
		expect(toastMocks.pushExtensionToast).toHaveBeenCalledTimes(1);

		// 2) 用户已手动设置外部 LAN 源时，同源路径放行，跨源拒绝，内置源放行
		toastMocks.pushExtensionToast.mockClear();
		useWenyouCanvasStore.setState({ pixiUrl: "http://192.168.1.25:5173/" });
		useWenyouCanvasStore.getState().handleCanvasEvent({
			kind: "open_maps",
			cwd,
			mode: "pixi-sandbox",
			pixiUrl: "http://192.168.1.25:5173/theater",
		});
		expect(useWenyouCanvasStore.getState().pixiUrl).toBe("http://192.168.1.25:5173/theater");
		expect(toastMocks.pushExtensionToast).not.toHaveBeenCalled();

		useWenyouCanvasStore.getState().handleCanvasEvent({
			kind: "open_maps",
			cwd,
			mode: "pixi-sandbox",
			pixiUrl: "http://192.168.1.99:5173/",
		});
		expect(useWenyouCanvasStore.getState().pixiUrl).toBe("http://192.168.1.25:5173/theater");
		expect(toastMocks.pushExtensionToast).toHaveBeenCalledTimes(1);

		toastMocks.pushExtensionToast.mockClear();
		useWenyouCanvasStore.getState().handleCanvasEvent({
			kind: "open_maps",
			cwd,
			mode: "pixi-sandbox",
			pixiUrl: BUILTIN_PIXI_SANDBOX_URL,
		});
		expect(useWenyouCanvasStore.getState().pixiUrl).toBe(BUILTIN_PIXI_SANDBOX_URL);
		expect(toastMocks.pushExtensionToast).not.toHaveBeenCalled();
	});
});

function dispatchSandboxState(
	win: Window,
	{
		activeMapId,
		intentionallyEmpty,
		requestId,
	}: {
		activeMapId: string | null;
		intentionallyEmpty?: true;
		requestId?: string;
	},
) {
	window.dispatchEvent(
		new MessageEvent("message", {
			origin: `${WENYOU_SANDBOX_PROTOCOL}://app`,
			source: win,
			data: {
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "ready",
				requestId,
				payload: {
					version: "1.0.0",
					activeMapId,
					intentionallyEmpty,
					theaterCount: activeMapId ? 1 : 0,
					workspaceKey: "D:\\worlds\\world-a",
				},
			},
		}),
	);
}

function dispatchSandboxAutosave(win: Window, projectJson: string) {
	window.dispatchEvent(
		new MessageEvent("message", {
			origin: `${WENYOU_SANDBOX_PROTOCOL}://app`,
			source: win,
			data: {
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "autosave_project",
				payload: { projectJson, workspaceKey: "D:\\worlds\\world-a" },
			},
		}),
	);
}

function setupImageCampaign() {
	const selectedPath = "05-沙盘与图集/景平六年春.svg";
	useWenyouCanvasStore.setState({
		overview: {
			initialized: true,
			worldId: "demo",
			worldTitle: "示例",
			currentEra: "六年春",
			maps: [
				{ name: "景平五年秋", relPath: "05-沙盘与图集/景平五年秋.svg", sizeBytes: 3666, modifiedAt: 1 },
				{ name: "景平六年春", relPath: selectedPath, sizeBytes: 4560, modifiedAt: 2 },
			],
		} as never,
		leftMapPath: selectedPath,
	});
	return selectedPath;
}

it("底图预览在确认空战区且无快照后展示，只有点击建图才发送选中 SVG", async () => {
	const path = setupImageCampaign();
	const restoring = deferred<MapSnapshotSummary[]>();
	execApiMocks.wenyouListMapSnapshots.mockResolvedValueOnce([]).mockReturnValueOnce(restoring.promise);
	await act(async () => root.render(<AtlasComparePanel />));
	const iframe = host.querySelector("iframe");
	if (!iframe) throw new Error("missing sandbox");
	const { mockWin, postMessage } = attachMockIframeWindow(iframe);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: null }));
	expect(host.querySelector("img")).toBeNull();
	await act(async () => restoring.resolve([]));
	const preview = host.querySelector("img");
	expect(preview?.alt).toEqual("景平六年春");
	expect(new URL(preview?.src ?? "").searchParams.get("path")).toBe(path);
	expect(host.textContent).toContain("底图预览");
	expect(host.querySelector("iframe")).toBe(iframe);
	expect(postMessage.mock.calls.some(([msg]) => msg.type === "create_image_theater")).toBe(false);
	expect(execApiMocks.wenyouSaveMapSnapshot).not.toHaveBeenCalled();
	const create = [...host.querySelectorAll("button")].find((btn) => btn.textContent === "用此图建战区");
	await act(async () => create?.click());
	expect(postMessage).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "create_image_theater",
			payload: expect.objectContaining({ imageRelPath: path, imageUrl: preview?.src }),
		}),
		`${WENYOU_SANDBOX_PROTOCOL}://app`,
	);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: "created" }));
	expect(host.textContent).not.toContain("用此图建战区");
});

it("底图预览不会盖住异步恢复的快照", async () => {
	setupImageCampaign();
	const restoring = deferred<{ fileName: string; content: string }>();
	execApiMocks.wenyouReadMapSnapshotRaw.mockReturnValueOnce(restoring.promise);
	await act(async () => root.render(<AtlasComparePanel />));
	const iframe = host.querySelector("iframe");
	if (!iframe) throw new Error("missing sandbox");
	const { mockWin, postMessage } = attachMockIframeWindow(iframe);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: null }));
	expect(host.querySelector("img")).toBeNull();
	await act(async () => restoring.resolve({ fileName: "history.json", content: "{}" }));
	expect(postMessage.mock.calls.some(([msg]) => msg.type === "load_project")).toBe(true);
	expect(host.textContent).not.toContain("用此图建战区");
});

it("用户载入快照后，迟到的自动恢复不得强制覆盖该快照", async () => {
	const restoring = deferred<{ fileName: string; content: string }>();
	execApiMocks.wenyouReadMapSnapshotRaw
		.mockReturnValueOnce(restoring.promise)
		.mockResolvedValueOnce({ fileName: "manual.json", content: "manual" });
	await act(async () => root.render(<AtlasComparePanel />));
	const { mockWin, postMessage } = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: null }));
	await openMapTools();
	const load = [...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照")!;
	await act(async () => load.click());
	await act(async () => restoring.resolve({ fileName: "old.json", content: "old" }));
	const sent = postMessage.mock.calls.map(([message]) => message).filter((m) => m.type === "load_project");
	expect(sent.map((m) => m.payload.projectJson)).toEqual(["manual"]);
});

it("读档中退出再回到同一沙盘，新窗口可用且不接收旧读档结果", async () => {
	const reading = deferred<{ fileName: string; content: string }>();
	execApiMocks.wenyouReadMapSnapshotRaw.mockReturnValueOnce(reading.promise);
	await act(async () => root.render(<AtlasComparePanel />));
	const previous = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => dispatchSandboxState(previous.mockWin, { activeMapId: "original" }));
	await openMapTools();
	const load = [...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照")!;
	await act(async () => load.click());
	await act(async () => useWenyouCanvasStore.getState().setMapMode("single"));
	await act(async () => useWenyouCanvasStore.getState().setMapMode("pixi-sandbox"));
	const next = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => dispatchSandboxState(next.mockWin, { activeMapId: "current" }));
	await openMapTools();
	expect([...host.querySelectorAll("button")].find((b) => b.textContent === "载入快照")?.disabled).toBe(false);
	await act(async () => reading.resolve({ fileName: "old.json", content: "old" }));
	expect(next.postMessage.mock.calls.some(([msg]) => msg.type === "load_project")).toBe(false);
});

it("does not treat a later legacy empty ready as startup", async () => {
	await act(async () => root.render(<AtlasComparePanel />));
	const { mockWin, postMessage } = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: "map-1" }));
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: null }));
	expect(execApiMocks.wenyouReadMapSnapshotRaw).not.toHaveBeenCalled();
	expect(postMessage.mock.calls.some(([msg]) => msg.type === "load_project")).toBe(false);
});

it("intentional clear supersedes queued old saves and does not load the previous active or historical snapshots", async () => {
	const stale = deferred<{ relPath: string }>();
	execApiMocks.wenyouSaveMapSnapshot.mockReturnValueOnce(stale.promise);
	execApiMocks.wenyouListMapSnapshots.mockResolvedValue([
		makeSnapshot(WENYOU_ACTIVE_SANDBOX_PATH, "active-sandbox"),
		makeSnapshot("05-沙盘与图集/history.json", "history"),
	]);
	await act(async () => root.render(<AtlasComparePanel />));
	const { mockWin, postMessage } = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => {
		dispatchSandboxState(mockWin, { activeMapId: "map-1" });
		dispatchSandboxAutosave(mockWin, "in-flight");
		dispatchSandboxAutosave(mockWin, "queued-before-clear");
		dispatchSandboxState(mockWin, { activeMapId: null, intentionallyEmpty: true });
		dispatchSandboxAutosave(mockWin, "arrived-after-clear");
	});
	expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenCalledTimes(1);
	await act(async () => stale.resolve({ relPath: WENYOU_ACTIVE_SANDBOX_PATH }));
	expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenCalledTimes(2);
	expect(execApiMocks.wenyouSaveMapSnapshot).toHaveBeenLastCalledWith({
		cwd: "D:\\worlds\\world-a",
		fileName: WENYOU_ACTIVE_SANDBOX_FILE,
		content: WENYOU_EMPTY_SANDBOX_CONTENT,
	});
	expect(execApiMocks.wenyouReadMapSnapshotRaw).not.toHaveBeenCalled();
	expect(postMessage.mock.calls.some(([msg]) => msg.type === "load_project")).toBe(false);
});

it("cold startup honors the persisted blank instead of resurrecting a historical snapshot", async () => {
	execApiMocks.wenyouListMapSnapshots.mockResolvedValue([
		{ ...makeSnapshot(WENYOU_ACTIVE_SANDBOX_PATH, "active-sandbox"), intentionallyEmpty: true },
		makeSnapshot("05-沙盘与图集/history.json", "history"),
	]);
	await act(async () => root.render(<AtlasComparePanel />));
	const { mockWin, postMessage } = attachMockIframeWindow(host.querySelector("iframe")!);
	await act(async () => dispatchSandboxState(mockWin, { activeMapId: null }));
	expect(execApiMocks.wenyouReadMapSnapshotRaw).not.toHaveBeenCalled();
	expect(execApiMocks.wenyouSaveMapSnapshot).not.toHaveBeenCalled();
	expect(postMessage.mock.calls.some(([msg]) => msg.type === "load_project")).toBe(false);
});
