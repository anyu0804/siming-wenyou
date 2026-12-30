// @vitest-environment happy-dom
import {
	type ComposerDocument,
	composerDocumentFromText,
	composerDocumentText,
	type SessionMeta,
	type WenyouWorkspaceOverview,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WenyouGlobalSearchResult, WenyouLocalWorldStats } from "./world-bootstrap";

const execMocks = vi.hoisted(() => ({
	wenyouGetLocalStats:
		vi.fn<(args: { cwd: string; since?: string; until?: string }) => Promise<WenyouLocalWorldStats>>(),
	wenyouGlobalSearch:
		vi.fn<
			(args: {
				cwd: string;
				query: string;
				scope?: string;
				excludeNoise?: boolean;
				limit?: number;
			}) => Promise<WenyouGlobalSearchResult>
		>(),
	wenyouGetOverview: vi.fn(),
	wenyouLookupSource: vi.fn(),
	wenyouReadCanonDoc: vi.fn(),
}));

const piMocks = vi.hoisted(() => ({
	wenyouNtqqGetCampaignBindings: vi.fn(async () => []),
}));

const sessionsMocks = vi.hoisted(() => ({
	sessions: [] as SessionMeta[],
	activeSessionId: null as string | null,
	newSessionDraft: { cwd: "/mock/world", environment: { kind: "local" as const } },
	switchSession: vi.fn<(sessionId: string) => void>(),
	openFromHistory:
		vi.fn<
			(
				filePath: string,
			) => Promise<{ ok: true; latest: boolean; meta: SessionMeta; token: number } | { ok: false }>
		>(),
}));

const workspaceMocks = vi.hoisted(() => ({
	addMember: vi.fn(),
}));

const draftMocks = vi.hoisted(() => ({
	updateDraft: vi.fn(),
}));

vi.mock("../../api", () => ({
	getPi: () => piMocks,
}));

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => execMocks,
}));

vi.mock("../../stores/sessions", () => ({
	useSessionsStore: {
		getState: () => sessionsMocks,
		subscribe: vi.fn(() => () => {}),
	},
}));

vi.mock("../../stores/session-workspace", () => ({
	useSessionWorkspaceStore: {
		getState: () => workspaceMocks,
	},
}));

vi.mock("../../stores/drafts", () => ({
	COMPOSER_FOCUS_EVENT: "pi:composer-focus",
	newSessionDraftKey: (_env: unknown, cwd: string | null) => `draft:${cwd ?? ""}`,
	useDraftStore: {
		getState: () => draftMocks,
	},
}));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { BriefingPanel } from "./BriefingPanel";
import { WenyouCanvas } from "./WenyouCanvas";
import { WenyouSearchPanel } from "./WenyouSearchPanel";

function setInputValue(input: HTMLInputElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeOverview(totalEvidenceCount = 128): WenyouWorkspaceOverview {
	return {
		cwd: "/mock/world",
		initialized: true,
		worldId: "world-search-1",
		worldTitle: "示例推演",
		currentEra: "开元初年",
		cursors: [],
		totalEvidenceCount,
		unreportedCount: totalEvidenceCount,
		briefings: [],
		rollingLedger: [],
		policies: [],
		maps: [],
		canonDocs: [],
	};
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	sessionsMocks.sessions = [];
	sessionsMocks.activeSessionId = null;
	sessionsMocks.openFromHistory.mockImplementation(async (filePath: string) => ({
		ok: true,
		latest: true,
		token: 1,
		meta: {
			sessionId: "sess-hist-1",
			sessionFile: filePath,
			cwd: "/mock/world",
			name: "第一回合推演",
		} as SessionMeta,
	}));

	execMocks.wenyouGetOverview.mockResolvedValue(makeOverview(128));
	execMocks.wenyouLookupSource.mockResolvedValue({
		targetSourceId: "100000001-aaaa1111",
		groupId: "100000001",
		groupName: "示例推演主群",
		targetIndex: 0,
		messages: [
			{
				sourceId: "100000001-aaaa1111",
				groupId: "100000001",
				groupName: "示例推演主群",
				sender: "裁判甲",
				timestamp: "2026-04-08T12:00:00Z",
				text: "【第一回合公报】关中粮价平稳，威尼斯商船抵港。",
				fingerprint: "fp-1",
				lineIndex: 1,
			},
		],
	});
	execMocks.wenyouGetLocalStats.mockResolvedValue({
		cwd: "/mock/world",
		totalEvidenceCount: 128,
		meaningfulEvidenceCount: 76,
		groups: [
			{
				groupId: "100000001",
				groupName: "示例推演主群",
				role: "main",
				totalCount: 98,
				meaningfulCount: 60,
				earliestTimestamp: "2026-04-01T08:00:00Z",
				latestTimestamp: "2026-04-10T18:00:00Z",
			},
			{
				groupId: "100000002",
				groupName: "内阁密群",
				role: "cabinet",
				totalCount: 30,
				meaningfulCount: 16,
				earliestTimestamp: "2026-04-02T09:00:00Z",
				latestTimestamp: "2026-04-10T17:00:00Z",
			},
		],
		topSpeakers: [
			{ sender: "裁判甲", messageCount: 35, totalChars: 12400, longPostCount: 12, roleHint: "gm_candidate" },
			{ sender: "小骰娘", messageCount: 22, totalChars: 1800, longPostCount: 0, roleHint: "dice_candidate" },
		],
		topBulletins: [
			{
				sourceId: "100000001-aaaa1111",
				groupId: "100000001",
				groupName: "示例推演主群",
				sender: "裁判甲",
				timestamp: "2026-04-08T12:00:00Z",
				charCount: 420,
				preview: "【第一回合公报】关中粮价平稳，威尼斯商船抵港，各方需在周五前递交国策。",
			},
		],
		updatedAt: "2026-04-10T18:00:00Z",
	});
	execMocks.wenyouGlobalSearch.mockResolvedValue({
		query: "威尼斯",
		scope: "all",
		totalMatched: 5,
		hits: [
			{
				id: "hit-ev-1",
				category: "evidence",
				title: "裁判甲",
				subtitle: "示例推演主群",
				snippet: "威尼斯商船已抵达泉州港，带来银币三万枚。",
				timestamp: "2026-04-08T12:00:00Z",
				sourceId: "100000001-aaaa1111",
			},
			{
				id: "hit-br-1",
				category: "briefing",
				title: "第一期局势书",
				subtitle: "T1",
				snippet: "海贸线与威尼斯商团接洽顺利。",
				artifactId: "br-1",
			},
			{
				id: "hit-cn-1",
				category: "canon",
				title: "海贸实册",
				subtitle: "01-设定与国力实册/海贸实册.md",
				snippet: "威尼斯商团享有泉州免税仓特许。",
				relPath: "01-设定与国力实册/海贸实册.md",
			},
			{
				id: "hit-pl-1",
				category: "policy",
				title: "对威尼斯通商国策",
				subtitle: "第 01 号",
				snippet: "拟与威尼斯签订五年互市条约。",
				artifactId: "pol-1",
			},
			{
				id: "hit-sess-1",
				category: "session",
				title: "第一回合推演",
				subtitle: "历史会话",
				snippet: "上次我们讨论了威尼斯舰队的补给线。",
				timestamp: "2026-04-09T20:00:00Z",
				sessionId: "sess-hist-1",
				sessionFile: "/mock/sessions/sess-hist-1.jsonl",
			},
		],
	});

	useWenyouCanvasStore.setState({
		open: true,
		cwd: "/mock/world",
		overview: makeOverview(128),
		activeTab: "briefing",
		briefingSubView: "briefing",
		searchModeOpen: true,
		searchInitialQuery: "",
		selectedBriefingId: null,
		selectedPolicyId: null,
		pendingCanonDoc: null,
		sourceDrawer: {
			open: false,
			loading: false,
			sourceId: null,
			windowSize: 10,
			data: null,
			error: null,
		},
	});

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("WenyouSearchPanel", () => {
	it("空词默认态展示 0 Token 本地概况、疑似裁判/骰娘标签（点击填入检索）与长公报快跳原文抽屉", async () => {
		await act(async () => {
			root.render(<WenyouSearchPanel />);
		});

		expect(execMocks.wenyouGetLocalStats).toHaveBeenCalledWith({ cwd: "/mock/world" });
		expect(host.textContent).toContain("已入库 128 条消息");
		expect(host.textContent).toContain("有效史料 76 条");
		expect(host.textContent).toContain("覆盖 2 个群");
		expect(host.textContent).toContain("裁判?");
		expect(host.textContent).toContain("裁判甲");
		expect(host.textContent).toContain("骰娘?");
		expect(host.textContent).toContain("小骰娘");
		expect(host.textContent).toContain("【第一回合公报】关中粮价平稳");

		// 点击长公报 -> 打开原文上下文抽屉
		const bulletinBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("【第一回合公报】关中粮价平稳"),
		);
		expect(bulletinBtn).toBeDefined();
		await act(async () => {
			bulletinBtn?.click();
		});
		expect(execMocks.wenyouLookupSource).toHaveBeenCalledWith({
			cwd: "/mock/world",
			sourceId: "100000001-aaaa1111",
			window: 10,
		});
		expect(useWenyouCanvasStore.getState().sourceDrawer.open).toBe(true);

		// 点击发言人标签 -> 填入搜索框并在 200ms 防抖后发起检索
		const speakerBtn = [...host.querySelectorAll("button")].find(
			(b) => b.textContent?.includes("裁判甲") && b.textContent?.includes("35"),
		);
		expect(speakerBtn).toBeDefined();
		await act(async () => {
			speakerBtn?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(220);
		});
		expect(execMocks.wenyouGlobalSearch).toHaveBeenCalledWith({
			cwd: "/mock/world",
			query: "裁判甲",
			scope: "all",
			excludeNoise: true,
			limit: 60,
		});
	});

	it("搜索概况跨世界切换时不得继续显示旧世界的群聊摘要与原文入口", async () => {
		await act(async () => root.render(<WenyouSearchPanel />));
		expect(host.textContent).toContain("已入库 128 条消息");
		execMocks.wenyouGetLocalStats.mockImplementationOnce(() => new Promise(() => {}));
		await act(async () => {
			useWenyouCanvasStore.setState({ cwd: "/mock/world-b", overview: null });
		});
		expect(host.textContent).not.toContain("已入库 128 条消息");
		expect(host.textContent).not.toContain("【第一回合公报】关中粮价平稳");
		expect(host.textContent).toContain("正在读取本地世界概况");
	});

	it("新关键词检索期间和失败后不允许点击旧关键词的引用", async () => {
		await act(async () => root.render(<WenyouSearchPanel />));
		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]')!;
		await act(async () => setInputValue(input, "威尼斯"));
		await act(async () => vi.advanceTimersByTime(210));
		expect(host.textContent).toContain("威尼斯商船已抵达泉州港");
		execMocks.wenyouGlobalSearch.mockRejectedValueOnce(new Error("暂时无法读取索引"));
		await act(async () => setInputValue(input, "新关键词"));
		expect(host.textContent).not.toContain("威尼斯商船已抵达泉州港");
		await act(async () => vi.advanceTimersByTime(210));
		expect(host.textContent).toContain("暂时无法读取索引");
		expect([...host.querySelectorAll("button")].some((b) => b.textContent === "引用")).toBe(false);
	});

	it("搜索未关闭时世界新入库消息也会刷新当前检索", async () => {
		await act(async () => root.render(<WenyouSearchPanel />));
		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]')!;
		await act(async () => setInputValue(input, "威尼斯"));
		await act(async () => vi.advanceTimersByTime(210));
		expect(execMocks.wenyouGlobalSearch).toHaveBeenCalledTimes(1);
		execMocks.wenyouGlobalSearch.mockResolvedValueOnce({
			query: "威尼斯", scope: "all", totalMatched: 1,
			hits: [{ id: "new", category: "evidence", title: "新资料", snippet: "新入库威尼斯原文", sourceId: "new-src" }],
		});
		await act(async () => useWenyouCanvasStore.setState({ overview: makeOverview(129) }));
		await act(async () => vi.advanceTimersByTime(210));
		expect(execMocks.wenyouGlobalSearch).toHaveBeenCalledTimes(2);
		expect(host.textContent).toContain("新入库威尼斯原文");
	});

	it("点击全景搜索的设定档案命中直接打开对应原文", async () => {
		execMocks.wenyouReadCanonDoc.mockResolvedValue({ content: "# 精确命中的海贸实册" });
		await act(async () => root.render(<WenyouCanvas />));
		await act(async () => vi.dynamicImportSettled());
		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]')!;
		await act(async () => setInputValue(input, "威尼斯"));
		await act(async () => vi.advanceTimersByTime(210));
		const canonBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("海贸实册"));
		expect(canonBtn).toBeDefined();
		await act(async () => canonBtn!.click());
		await act(async () => vi.dynamicImportSettled());
		expect(execMocks.wenyouReadCanonDoc).toHaveBeenCalledWith({
			cwd: "/mock/world", relPath: "01-设定与国力实册/海贸实册.md",
		});
		expect(host.textContent).toContain("精确命中的海贸实册");
	});

	it("当前会话的跨工作区画布事件不得在新世界混入旧世界概览和原文抽屉", async () => {
		sessionsMocks.activeSessionId = "active-session";
		useWenyouCanvasStore.setState((state) => ({
			sourceDrawer: { ...state.sourceDrawer, open: true, sourceId: "old-source" },
			leftMapPath: "05-沙盘与图集/旧世界.png",
		}));
		execMocks.wenyouGetOverview.mockImplementation(() => new Promise(() => {}));
		await act(async () => {
			useWenyouCanvasStore.getState().handleCanvasEvent({
				kind: "open_tab", cwd: "/mock/world-b", sessionId: "active-session", tab: "policy-desk",
			});
		});
		const state = useWenyouCanvasStore.getState();
		expect(state.cwd).toBe("/mock/world-b");
		expect(state.overview).toBeNull();
		expect(state.sourceDrawer.open).toBe(false);
		expect(state.leftMapPath).toBeNull();
		expect(state.activeTab).toBe("policy-desk");
	});

	it("200ms 防抖检索高亮关键词，支持证据抽屉/局势/设定/国策/历史会话精准直跳与「引用」回填输入框", async () => {
		await act(async () => {
			root.render(<WenyouSearchPanel />);
		});

		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]');
		expect(input).not.toBeNull();
		await act(async () => {
			setInputValue(input!, "威尼斯");
		});
		// 防抖未到 200ms 时不发请求
		expect(execMocks.wenyouGlobalSearch).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(210);
		});
		expect(execMocks.wenyouGlobalSearch).toHaveBeenCalledWith({
			cwd: "/mock/world",
			query: "威尼斯",
			scope: "all",
			excludeNoise: true,
			limit: 60,
		});
		expect(host.textContent).toContain("共命中 5 条");
		expect(host.querySelectorAll("mark").length).toBeGreaterThan(0);

		// 1. 点击历史会话命中 -> 调用 useSessionsStore.getState().openFromHistory
		const sessionBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("第一回合推演"),
		);
		expect(sessionBtn).toBeDefined();
		await act(async () => {
			sessionBtn?.click();
		});
		expect(sessionsMocks.openFromHistory).toHaveBeenCalledWith("/mock/sessions/sess-hist-1.jsonl");
		expect(workspaceMocks.addMember).toHaveBeenCalledWith(
			{ file: "/mock/sessions/sess-hist-1.jsonl", sessionId: "sess-hist-1" },
			{ activate: true },
		);

		// 2. 点击「引用」按钮 -> 填入聊天输入框并带 [sourceId]
		const quoteBtns = [...host.querySelectorAll("button")].filter((b) => b.textContent === "引用");
		expect(quoteBtns.length).toBe(5);
		await act(async () => {
			quoteBtns[0]?.click();
		});
		expect(draftMocks.updateDraft).toHaveBeenCalledTimes(1);
		const updater = draftMocks.updateDraft.mock.calls[0]?.[1] as (e: unknown) => { document: ComposerDocument };
		const drafted = updater({ document: composerDocumentFromText("原有批注") });
		const text = composerDocumentText(drafted.document);
		expect(text).toMatch(/^原有批注\n/);
		expect(text).toContain("[100000001-aaaa1111]");

		// 3. 点击设定命中 -> 关闭搜索并切到 archive-export
		const canonBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("海贸实册"));
		await act(async () => {
			canonBtn?.click();
		});
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(false);
		expect(useWenyouCanvasStore.getState().activeTab).toBe("archive-export");

		// 4. 点击国策命中 -> 关闭搜索并切到 policy-desk 且选中 artifactId
		useWenyouCanvasStore.setState({ searchModeOpen: true });
		const policyBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("对威尼斯通商国策"),
		);
		await act(async () => {
			policyBtn?.click();
		});
		expect(useWenyouCanvasStore.getState().activeTab).toBe("policy-desk");
		expect(useWenyouCanvasStore.getState().selectedPolicyId).toBe("pol-1");

		// 5. 点击局势书命中 -> 关闭搜索并切到 briefing 且选中 artifactId
		useWenyouCanvasStore.setState({ searchModeOpen: true });
		const briefingBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("第一期局势书"),
		);
		await act(async () => {
			briefingBtn?.click();
		});
		expect(useWenyouCanvasStore.getState().activeTab).toBe("briefing");
		expect(useWenyouCanvasStore.getState().selectedBriefingId).toBe("br-1");
	});

	it("支持切换搜索范围与「过滤水群」复选框重新检索", async () => {
		await act(async () => {
			root.render(<WenyouSearchPanel />);
		});
		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]');
		await act(async () => {
			setInputValue(input!, "粮价");
		});
		await act(async () => {
			vi.advanceTimersByTime(210);
		});

		const scopeMenu = host.querySelector<HTMLButtonElement>('button[aria-label="搜索范围"]');
		await act(async () => scopeMenu!.click());
		const sessionScopeBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
			(b) => b.textContent === "历史会话",
		);
		await act(async () => {
			sessionScopeBtn?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(210);
		});
		expect(execMocks.wenyouGlobalSearch).toHaveBeenLastCalledWith({
			cwd: "/mock/world",
			query: "粮价",
			scope: "sessions",
			excludeNoise: true,
			limit: 60,
		});

		const noiseCheckbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
		await act(async () => {
			noiseCheckbox?.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(210);
		});
		expect(execMocks.wenyouGlobalSearch).toHaveBeenLastCalledWith({
			cwd: "/mock/world",
			query: "粮价",
			scope: "sessions",
			excludeNoise: false,
			limit: 60,
		});
	});

	it("BriefingPanel 空态联动：有入库群聊但无局势书时展示本地搜索提示并可一键直开搜索", async () => {
		useWenyouCanvasStore.setState({ searchModeOpen: false });
		await act(async () => {
			root.render(<BriefingPanel />);
		});

		expect(host.textContent).toContain("已收录 128 条群聊");
		const searchBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("搜索群聊与概况"),
		);
		expect(searchBtn).toBeDefined();
		expect(host.textContent).toContain("出局势书");
		expect(host.textContent).not.toContain("0 Token");

		await act(async () => {
			searchBtn?.click();
		});
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);
	});

	it("WenyouCanvas 支持 Ctrl+K 切换搜索模式、Escape 退出搜索（原文抽屉打开时不误关）与 open_search 事件", async () => {
		useWenyouCanvasStore.setState({ searchModeOpen: false });
		await act(async () => {
			root.render(<WenyouCanvas />);
		});

		// Ctrl+K 打开搜索
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
		});
		await act(async () => vi.dynamicImportSettled());
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);
		expect(host.querySelector("[data-wenyou-search-panel]")).not.toBeNull();

		// 原文抽屉打开时按 Escape 只关原文抽屉、不误退搜索模式
		await act(async () => {
			useWenyouCanvasStore.setState((s) => ({
				sourceDrawer: { ...s.sourceDrawer, open: true, sourceId: "100000001-aaaa1111" },
			}));
		});
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(useWenyouCanvasStore.getState().sourceDrawer.open).toBe(false);
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);

		// 原文抽屉已关闭后再按 Escape 退出搜索回原页签
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(false);

		// handleCanvasEvent 响应 open_search（按 sameDirectoryPath 匹配）
		await act(async () => {
			useWenyouCanvasStore.getState().handleCanvasEvent({
				kind: "open_search",
				cwd: "/mock/world/",
				initialQuery: "关中",
			} as unknown as Parameters<ReturnType<typeof useWenyouCanvasStore.getState>["handleCanvasEvent"]>[0]);
		});
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);
		expect(useWenyouCanvasStore.getState().searchInitialQuery).toBe("关中");

		// 修饰键组合（Ctrl+Shift+K / Ctrl+Alt+K）与输入法合成态不误触发开关
		await act(async () => {
			window.dispatchEvent(
				new KeyboardEvent("keydown", { key: "k", ctrlKey: true, shiftKey: true, bubbles: true }),
			);
			window.dispatchEvent(
				new KeyboardEvent("keydown", { key: "k", ctrlKey: true, altKey: true, bubbles: true }),
			);
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
		});
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);

		// 存在外部顶层模态弹窗（如新建世界/设置弹窗）时，不拦截 Ctrl+K 或 Escape
		const externalModal = document.createElement("div");
		externalModal.setAttribute("role", "dialog");
		externalModal.setAttribute("aria-modal", "true");
		document.body.append(externalModal);
		try {
			await act(async () => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
			});
			expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);
		} finally {
			externalModal.remove();
		}
	});

	it("历史会话 openFromHistory 异常时优雅捕获并展示错误，不触发未捕获拒绝", async () => {
		sessionsMocks.openFromHistory.mockRejectedValueOnce(new Error("历史会话文件已损坏"));
		await act(async () => {
			root.render(<WenyouSearchPanel />);
		});
		const input = host.querySelector<HTMLInputElement>('input[aria-label="全景搜索"]');
		await act(async () => {
			setInputValue(input!, "威尼斯");
		});
		await act(async () => {
			vi.advanceTimersByTime(210);
		});
		const sessionBtn = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("第一回合推演"),
		);
		await act(async () => {
			sessionBtn?.click();
		});
		expect(host.textContent).toContain("历史会话文件已损坏");
	});
});
