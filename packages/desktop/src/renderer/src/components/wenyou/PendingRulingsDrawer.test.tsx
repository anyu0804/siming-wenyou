// @vitest-environment happy-dom
import {
	type ComposerDocument,
	composerDocumentFromText,
	composerDocumentText,
	type PendingRulingItem,
	type WenyouWorkspaceOverview,
} from "@percho/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const piMocks = vi.hoisted(() => ({
	wenyouNtqqGetCampaignBindings: vi.fn(async () => []),
}));

const execMocks = vi.hoisted(() => ({
	wenyouGetOverview: vi.fn(),
	wenyouAddPendingRuling: vi.fn(),
	wenyouUpdatePendingRuling: vi.fn(),
	wenyouLookupSource: vi.fn(),
}));

const sessionsMocks = vi.hoisted(() => ({
	sessions: [],
	activeSessionId: null as string | null,
	newSessionDraft: { cwd: "/mock/world", environment: { kind: "local" as const } },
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

vi.mock("../../stores/drafts", () => ({
	COMPOSER_FOCUS_EVENT: "pi:composer-focus",
	newSessionDraftKey: (_env: unknown, cwd: string | null) => `draft:${cwd ?? ""}`,
	useDraftStore: {
		getState: () => draftMocks,
	},
}));

import { useToastsStore } from "../../stores/toasts";
import { __resetSeenPendingRulingsForTest, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { PendingRulingsDrawer, parsePendingRulingSourceRefs } from "./PendingRulingsDrawer";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeItem(partial: Partial<PendingRulingItem>): PendingRulingItem {
	return {
		id: "briefing-progress:briefing-001:1",
		origin: "briefing_progress",
		originLabel: "待掷骰",
		title: "南岸攻势侦察检定",
		detail: "等待掷骰 1d100",
		turnLabel: "景平六年春",
		sourceRefs: ["dice-r1"],
		createdAt: "2026-12-01T00:00:00.000Z",
		status: "pending",
		...partial,
	};
}

function makeOverview(pendingRulings: PendingRulingItem[]): WenyouWorkspaceOverview {
	return {
		cwd: "/mock/world",
		initialized: true,
		worldId: "world-pending-1",
		worldTitle: "示例推演",
		currentEra: "景平六年春",
		cursors: [],
		totalEvidenceCount: 0,
		unreportedCount: 0,
		briefings: [],
		rollingLedger: [],
		pendingRulings,
		policies: [],
		maps: [],
		canonDocs: [],
	};
}

function setOverviewState(pendingRulings: PendingRulingItem[]): void {
	useWenyouCanvasStore.setState({
		cwd: "/mock/world",
		overview: makeOverview(pendingRulings),
		pendingRulingsOpen: true,
		pendingRulingsComposeOpen: false,
	});
}

function renderDrawer(): void {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(PendingRulingsDrawer));
	});
}

function findButtonByText(text: string): HTMLButtonElement | null {
	const buttons = Array.from(document.querySelectorAll("button"));
	return buttons.find((btn) => (btn.textContent ?? "").trim() === text) ?? null;
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const proto =
		input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
	vi.clearAllMocks();
	__resetSeenPendingRulingsForTest();
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
	useWenyouCanvasStore.setState({
		cwd: null,
		overview: null,
		pendingRulingsOpen: false,
		pendingRulingsComposeOpen: false,
		sourceDrawer: {
			open: false,
			loading: false,
			sourceId: null,
			windowSize: 30,
			data: null,
			error: null,
		},
	});
	execMocks.wenyouGetOverview.mockResolvedValue(makeOverview([]));
});

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	container?.remove();
	container = null;
});

describe("PendingRulingsDrawer 信箱交互", () => {
	it("出处编号解析：逗号/空格分隔、自动去方括号并去重", () => {
		expect(parsePendingRulingSourceRefs("[dice-r1], main-a1b2c3d4  [dice-r1]；[spy-99a8b7c6]")).toEqual([
			"dice-r1",
			"main-a1b2c3d4",
			"spy-99a8b7c6",
		]);
		expect(parsePendingRulingSourceRefs("   ")).toEqual([]);
	});

	it("展示来源徽标、筛选计数与 pending 卡片操作；点击出处脚注触发 openSourceContext", async () => {
		execMocks.wenyouLookupSource.mockResolvedValue({
			targetSourceId: "dice-r1",
			groupId: "g1",
			groupName: "骰子群",
			targetIndex: 0,
			messages: [],
		});
		setOverviewState([
			makeItem({ id: "a1" }),
			makeItem({
				id: "r1",
				origin: "briefing_intel",
				originLabel: "未定案草案",
				title: "西凉密使到访",
				status: "resolved",
				resolutionNote: "已核实为谣言",
				resolvedAt: "2026-12-02T00:00:00.000Z",
			}),
		]);
		renderDrawer();

		let text = container!.textContent ?? "";
		expect(text).toContain("待裁定信箱");
		expect(text).toContain("待裁定 1");
		expect(text).toContain("待掷骰");
		expect(text).toContain("南岸攻势侦察检定");
		expect(text).toContain("景平六年春");

		// 筛选切换到「已裁定」可见裁定备注与恢复按钮
		const resolvedButton = findButtonByText("已裁定 (1)");
		expect(resolvedButton).not.toBeNull();
		act(() => {
			resolvedButton!.click();
		});
		text = container!.textContent ?? "";
		expect(text).toContain("西凉密使到访");
		expect(text).toContain("已核实为谣言");
		expect(text).toContain("恢复待裁定");

		// 切回待裁定，点击出处脚注打开原文抽屉
		const pendingButton = findButtonByText("待裁定 (1)");
		act(() => {
			pendingButton!.click();
		});
		const refPill = container!.querySelector<HTMLButtonElement>('sup button[aria-label^="脚注 1"]');
		expect(container!.textContent).not.toContain("[dice-r1]");
		expect(refPill).toBeTruthy();
		await act(async () => {
			refPill!.click();
		});
		expect(useWenyouCanvasStore.getState().sourceDrawer.open).toBe(true);
		expect(useWenyouCanvasStore.getState().sourceDrawer.sourceId).toBe("dice-r1");
	});

	it("台账草案只显示一次重复摘要，保留标题出处和其他事项的补充说明", () => {
		const title = "抽调朔北镇八千人夜袭南岸";
		setOverviewState([
			makeItem({
				id: "ledger:1",
				origin: "ledger_draft",
				originLabel: "台账草案",
				title,
				detail: `[未定案草案] ${title}`,
				sourceRefs: ["src-1", "src-2"],
			}),
			makeItem({ id: "b1" }),
		]);
		renderDrawer();
		expect(container!.textContent?.split(title)).toHaveLength(2);
		expect(container!.textContent).toContain("等待掷骰 1d100");
		const heading = [...container!.querySelectorAll("p")].find((p) => p.textContent?.includes(title));
		expect(heading?.querySelectorAll("sup button")).toHaveLength(2);
	});

	it("pending 卡片支持忽略、标为已裁定（带备注）与恢复", async () => {
		execMocks.wenyouUpdatePendingRuling.mockResolvedValue([makeItem({ id: "a1" })]);
		setOverviewState([makeItem({ id: "a1" })]);
		renderDrawer();

		// 忽略
		await act(async () => {
			findButtonByText("忽略")!.click();
		});
		expect(execMocks.wenyouUpdatePendingRuling).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/mock/world", id: "a1", status: "dismissed" }),
		);

		// 标为已裁定：展开备注输入 + 确认
		const resolveButton = findButtonByText("标为已裁定");
		act(() => {
			resolveButton!.click();
		});
		const noteInput = container!.querySelector<HTMLInputElement>('input[placeholder^="裁定备注"]');
		expect(noteInput).not.toBeNull();
		act(() => setInputValue(noteInput!, "已掷骰 18/65 成功"));
		await act(async () => {
			findButtonByText("确认")!.click();
		});
		expect(execMocks.wenyouUpdatePendingRuling).toHaveBeenLastCalledWith(
			expect.objectContaining({ id: "a1", status: "resolved", note: "已掷骰 18/65 成功" }),
		);
	});

	it("信箱内新增待裁定：提交后清理表单并切回待裁定筛选", async () => {
		execMocks.wenyouAddPendingRuling.mockResolvedValue(
			makeItem({
				id: "manual:abc123def45",
				origin: "manual",
				originLabel: "手动登记",
				title: "河西骑兵是否叛逃",
			}),
		);
		setOverviewState([]);
		renderDrawer();

		act(() => {
			findButtonByText("+ 新增待裁定")!.click();
		});
		const inputs = Array.from(container!.querySelectorAll<HTMLInputElement>("input"));
		const titleInput = inputs.find((el) => el.placeholder.startsWith("标题"));
		expect(titleInput).toBeTruthy();
		act(() => setInputValue(titleInput!, "河西骑兵是否叛逃"));
		await act(async () => {
			findButtonByText("登记待裁定")!.click();
		});

		expect(execMocks.wenyouAddPendingRuling).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/mock/world", title: "河西骑兵是否叛逃" }),
		);
		// 手动登记直接记入 seen 基线并给轻量 info 反馈，不弹「外部新增」warning
		const toasts = useToastsStore.getState().toasts;
		expect(toasts.some((t) => t.severity === "info" && t.titleText?.includes("已登记待裁定事项"))).toBe(true);
		expect(toasts.some((t) => t.severity === "warning")).toBe(false);
		// 表单已清空收起
		expect(findButtonByText("+ 新增待裁定")).not.toBeNull();
		expect(findButtonByText("登记待裁定")).toBeNull();
	});

	it("「让司命核查」预填核查提示词草稿并关闭抽屉", () => {
		setOverviewState([makeItem({ id: "a1", title: "南岸攻势侦察检定" })]);
		renderDrawer();

		act(() => {
			findButtonByText("让司命核查")!.click();
		});
		expect(draftMocks.updateDraft).toHaveBeenCalledTimes(1);
		const [, updater] = draftMocks.updateDraft.mock.calls[0] as [unknown, (entry: unknown) => unknown];
		const entry = updater({ document: composerDocumentFromText("先核河防") }) as {
			document: ComposerDocument;
		};
		const text = composerDocumentText(entry.document);
		expect(text).toMatch(/^先核河防\n/);
		expect(text).toContain("南岸攻势侦察检定");
		expect(text).toContain("[dice-r1]");
		expect(useWenyouCanvasStore.getState().pendingRulingsOpen).toBe(false);
	});
});

describe("useWenyouCanvasStore 待裁定轻提示基线", () => {
	it("旧世界裁定迟到，即使两边条目同名同编号也不能替换当前信箱", async () => {
		setOverviewState([makeItem({})]);
		const other = { ...makeOverview([makeItem({})]), cwd: "/mock/other" };
		execMocks.wenyouGetOverview.mockResolvedValueOnce(other);
		const canvas = useWenyouCanvasStore.getState();
		execMocks.wenyouUpdatePendingRuling.mockImplementationOnce(async () => {
			await canvas.syncActiveCwd(other.cwd);
			return [makeItem({ status: "resolved" })];
		});
		await canvas.updatePendingRuling({ id: makeItem({}).id, status: "resolved" });
		expect(useWenyouCanvasStore.getState().overview).toEqual(other);
	});

	it("旧世界的保存回调不会打断新世界首次读取", async () => {
		setOverviewState([]);
		const other = { ...makeOverview([]), cwd: "/mock/other" };
		execMocks.wenyouGetOverview.mockResolvedValueOnce(other);
		const canvas = useWenyouCanvasStore.getState();
		const loading = canvas.syncActiveCwd(other.cwd);
		await canvas.refreshOverview("/mock/world", { silent: true });
		await loading;
		expect(useWenyouCanvasStore.getState().overview).toEqual(other);
	});

	it("首次加载只记基线不弹 Toast；同工作区增量出现新 pending 才弹 warning", async () => {
		const first = makeOverview([makeItem({ id: "p1", title: "首轮待裁事项" })]);
		execMocks.wenyouGetOverview.mockResolvedValue(first);

		await act(async () => {
			await useWenyouCanvasStore.getState().syncActiveCwd("/mock/world");
		});
		expect(useToastsStore.getState().toasts.filter((t) => t.titleText !== undefined)).toHaveLength(0);

		// 同工作区刷新但无新增：不弹
		await act(async () => {
			await useWenyouCanvasStore.getState().refreshOverview("/mock/world");
		});
		expect(useToastsStore.getState().toasts.filter((t) => t.titleText !== undefined)).toHaveLength(0);

		// 增量出现新 pending：弹 1 条 warning
		execMocks.wenyouGetOverview.mockResolvedValue(
			makeOverview([
				makeItem({ id: "p1", title: "首轮待裁事项" }),
				makeItem({ id: "p2", title: "夜袭方案是否成行", createdAt: "2026-12-05T00:00:00.000Z" }),
				makeItem({ id: "p3", title: "西凉密约真伪", createdAt: "2026-12-04T00:00:00.000Z" }),
			]),
		);
		await act(async () => {
			await useWenyouCanvasStore.getState().refreshOverview("/mock/world");
		});
		const warningToasts = useToastsStore
			.getState()
			.toasts.filter((t) => t.severity === "warning" && t.detail === "待裁定提醒");
		expect(warningToasts).toHaveLength(1);
		expect(warningToasts[0]?.titleText).toBe("新增 2 条待裁定事项：夜袭方案是否成行 等");

		// 再刷新（无新增）不重复弹
		await act(async () => {
			await useWenyouCanvasStore.getState().refreshOverview("/mock/world");
		});
		expect(
			useToastsStore.getState().toasts.filter((t) => t.severity === "warning" && t.detail === "待裁定提醒"),
		).toHaveLength(1);
	});

	it("切换工作区后的首次加载重新只记基线，绝不弹 Toast", async () => {
		execMocks.wenyouGetOverview.mockResolvedValue(
			makeOverview([makeItem({ id: "q1", title: "另一世界的待裁事项" })]),
		);
		await act(async () => {
			await useWenyouCanvasStore.getState().syncActiveCwd("/mock/world");
		});
		// 同一 cwd 再次进入并重新基线：首次加载无 Toast
		await act(async () => {
			await useWenyouCanvasStore.getState().syncActiveCwd("/mock/other");
		});
		await act(async () => {
			await useWenyouCanvasStore.getState().syncActiveCwd("/mock/world");
		});
		expect(useToastsStore.getState().toasts.filter((t) => t.titleText !== undefined)).toHaveLength(0);
	});
});
