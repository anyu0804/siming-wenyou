// @vitest-environment happy-dom
import type { WenyouWorkspaceOverview } from "@percho/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const piMocks = vi.hoisted(() => ({
	wenyouNtqqGetCampaignBindings: vi.fn(async () => []),
	wenyouPullQq: vi.fn(),
	wenyouGetOverview: vi.fn(),
}));

vi.mock("../../api", () => ({
	getPi: () => piMocks,
}));

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => piMocks,
}));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { BriefingPanel } from "./BriefingPanel";
import { isLikelySourceId, parseSourceLinkSegments } from "./SourceNotes";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function resetStore(): void {
	useWenyouCanvasStore.setState({
		cwd: null,
		overview: null,
		briefingSubView: "briefing",
		pendingRulingsOpen: false,
		pendingRulingsComposeOpen: false,
		pullingQq: false,
		lastPullSummary: null,
		lastPullError: null,
	});
}

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	resetStore();
});

describe("群聊同步反馈", () => {
	const overview: WenyouWorkspaceOverview = {
		cwd: "/mock-campaign",
		initialized: true,
		worldTitle: "示例",
		worldId: "demo",
		cursors: [],
		totalEvidenceCount: 8,
		unreportedCount: 5,
		briefings: [],
		rollingLedger: [],
		policies: [],
		maps: [],
		canonDocs: [],
	};
	const result = {
		newlyIngested: 3,
		skippedDuplicates: 0,
		totalEvidenceCount: 8,
		cursors: [{ unreportedCount: 5 }],
	};
	it("未报与新增各自计数，零条、QQ 直读提醒和失败分别显示", async () => {
		piMocks.wenyouGetOverview.mockResolvedValue(overview);
		piMocks.wenyouPullQq
			.mockResolvedValueOnce(result)
			.mockResolvedValueOnce({ ...result, newlyIngested: 0 })
			.mockResolvedValueOnce({ ...result, ntqqWarning: "QQ 未就绪" })
			.mockRejectedValueOnce(new Error("读取文件失败"));
		useWenyouCanvasStore.setState({ cwd: overview.cwd, overview });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => root!.render(createElement(BriefingPanel)));
		const details = container.querySelector<HTMLButtonElement>('button[aria-label="群聊同步详情"]')!;
		const pull = () => act(async () => useWenyouCanvasStore.getState().pullQqIncremental());
		expect(details.textContent).not.toContain("同步成功");
		await pull();
		expect(details.textContent).toContain("未报 5");
		expect(details.textContent).toContain("上次新增 3");
		expect(details.textContent).toContain("同步成功");
		await pull();
		expect(details.textContent).toContain("上次新增 0");
		expect(details.textContent).toContain("同步成功");
		await pull();
		expect(details.textContent).toContain("QQ 同步异常");
		expect(details.textContent).not.toContain("同步成功");
		await pull();
		expect(details.textContent).toContain("同步失败");
		expect(details.textContent).not.toContain("上次新增 3");
		act(() => details.click());
		expect(container.textContent).toContain("读取文件失败");
	});

	it("切换世界后迟到的失败不会替换新世界的成功结果", async () => {
		let fail!: (reason: Error) => void;
		piMocks.wenyouPullQq
			.mockImplementationOnce(
				() =>
					new Promise((_, reject) => {
						fail = reject;
					}),
			)
			.mockResolvedValueOnce(result);
		const next = { ...overview, cwd: "/next-world" };
		piMocks.wenyouGetOverview.mockResolvedValue(next);
		useWenyouCanvasStore.setState({ cwd: overview.cwd, overview });
		const actions = useWenyouCanvasStore.getState();
		const old = actions.pullQqIncremental();
		await actions.syncActiveCwd(next.cwd);
		await actions.pullQqIncremental();
		fail(new Error("旧世界读取失败"));
		await old;
		expect(useWenyouCanvasStore.getState().lastPullError).toBeNull();
		expect(useWenyouCanvasStore.getState().lastPullSummary?.newlyIngested).toBe(3);
	});
});

describe("BriefingPanel [sourceId] 出处脚注识别与台账数值明细", () => {
	it("识别离线导入群号、group-main、英文 slug、中文群名、碰撞序号后缀与 NTQQ/旧前缀 sourceId", () => {
		for (const id of [
			"123456789-a1b2c3d4",
			"123456789-a1b2c3d4-2",
			"group-main-0f1e2d3c",
			"diplomacy-chat-deadbeef",
			"大唐主群-12345678",
			"大唐主群-deadbeef-12",
			"河西密议群-9a8b7c6d",
			"main-a1b2c3",
			"main-a1b2c3-2",
			"ntqq-10001-42",
			"qq-10001-42-1",
			"src-01",
			"msg_42",
			"ev-7",
		]) {
			expect(isLikelySourceId(id), `应识别 sourceId: ${id}`).toBe(true);
		}
	});

	it("结合 coveredSourceIds 精确命中任意显式 sourceId", () => {
		const known = new Set(["custom-archive-entry-1"]);
		expect(isLikelySourceId("custom-archive-entry-1", known)).toBe(true);
		const segs = parseSourceLinkSegments("详情见 [custom-archive-entry-1] 原始记录。", known);
		expect(segs).toEqual([
			{ kind: "text", text: "详情见 ", offset: 0 },
			{ kind: "source", id: "custom-archive-entry-1", raw: "[custom-archive-entry-1]", offset: 4 },
			{ kind: "text", text: " 原始记录。", offset: 28 },
		]);
	});

	it("绝不把普通中文方括号词、日期、Markdown 链接或普通英文词误判为 sourceId", () => {
		for (const nonId of [
			"未定案草案",
			"已核实",
			"2026-03-15",
			"next-decade",
			"next-decade-2",
			"event",
			"河西-北周",
		]) {
			expect(isLikelySourceId(nonId), `不应误判: ${nonId}`).toBe(false);
		}

		const text =
			"[未定案草案] 详见 [河西主群-a1b2c3d4]、[123456789-a1b2c3d4-2] 与 [点击查看](https://example.com) 以及 [123456789-0f1e2d3c](https://example.com) 还有 [ntqq-9988-12]。";
		const segs = parseSourceLinkSegments(text);
		const sources = segs.filter((s) => s.kind === "source").map((s) => s.id);
		expect(sources).toEqual(["河西主群-a1b2c3d4", "123456789-a1b2c3d4-2", "ntqq-9988-12"]);
	});

	it("L1 滚动台账视图正确渲染数值结算分类与结构化 numericChanges 变动明细", () => {
		useWenyouCanvasStore.setState({
			cwd: "/mock-campaign",
			briefingSubView: "ledger",
			overview: {
				cwd: "/mock-campaign",
				initialized: true,
				worldTitle: "民国推演",
				worldId: "roc",
				currentEra: "民国25年秋",
				cursors: [],
				totalEvidenceCount: 0,
				unreportedCount: 0,
				briefings: [],
				rollingLedger: [
					{
						id: "ledger-settle-1",
						category: "settlement",
						tag: "[settlement]",
						faction: "国民政府",
						summary: "民国25年秋季财政与健康结算",
						updatedAt: "2026-12-05T00:00:00.000Z",
						sourceRefs: ["main-a1b2c3d4"],
						numericChanges: [
							{
								targetId: "nanjing-gov",
								targetName: "国民政府",
								targetKind: "entity",
								metric: "treasury",
								label: "财政",
								unit: "万元",
								op: "formula",
								before: 1200,
								delta: -70,
								after: 1130,
								reason: "秋税减军费",
							},
							{
								targetId: "leader-zhang",
								targetName: "张督军",
								targetKind: "entity",
								metric: "influence",
								label: "影响力",
								unit: "点",
								op: "add",
								before: 62,
								delta: 38,
								after: 100,
								clamped: true,
							},
						],
					},
				],
				policies: [],
				maps: [],
				canonDocs: [],
			},
		});

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(createElement(BriefingPanel));
		});
		const text = container.textContent ?? "";
		expect(text).toContain("数值结算");
		expect(text).toContain("国民政府 · 财政");
		expect(text).toContain("1200 → 1130万元");
		expect(text).toContain("(-70)");
		expect(text).toContain("张督军 · 影响力");
		expect(text).toContain("(+38)");
		expect(text).toContain("[限幅]");
	});
});

it("全文脚注按首现编号，行内与结构化出处去重，点击仍传递原始出处", () => {
	const first = "group-main-1001-4302cca8";
	const second = "source-unknown";
	const open = vi.spyOn(useWenyouCanvasStore.getState(), "openSourceContext").mockResolvedValue();
	try {
		const overview: WenyouWorkspaceOverview = {
			cwd: "/mock-campaign",
			initialized: true,
			worldTitle: "民国推演",
			worldId: "roc",
			cursors: [],
			totalEvidenceCount: 1,
			unreportedCount: 0,
			briefings: [
				{
					id: "briefing-001",
					title: "南岸攻势",
					turnLabel: "民国25年秋",
					createdAt: "2026-12-01T00:00:00.000Z",
					headline: `守军已撤[${first}]。`,
					progressItems: [
						{
							title: "渡江",
							status: "pending_roll",
							detail: `已移师南岸。[${first}]`,
							sourceRefs: [first, second, second],
						},
					],
					diplomacySummary: "暂无",
					intelChecks: [],
					strategicJudgment: `核实「消息！」[${second}] [${first}]`,
					coveredSourceIds: [first, second],
					markdownPath: "",
					jsonPath: "",
				},
			],
			rollingLedger: [],
			policies: [],
			maps: [],
			canonDocs: [],
		};
		useWenyouCanvasStore.setState({ cwd: overview.cwd, overview, briefingSubView: "briefing" });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => root!.render(createElement(BriefingPanel)));
		const progress = container.querySelector('[aria-label="本轮进度"]')!;
		const notes = [...progress.querySelectorAll<HTMLButtonElement>("button[aria-label^='脚注']")];
		expect(notes.map((button) => button.textContent)).toEqual(["原话 1", "原话 2"]);
		expect(progress.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("待掷骰");
		expect(progress.textContent).not.toContain("已移师南岸");
		act(() => notes[1]!.click());
		expect(open).toHaveBeenCalledWith(second);
		const expandable = progress.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
		act(() => expandable.click());
		expect(progress.textContent).toContain("已移师南岸");
		const groups = [...container.querySelectorAll("sup")];
		expect(groups.map((group) => group.textContent)).toEqual(["1", "1", "21"]);
		expect(groups[1]?.parentElement?.textContent).toMatch(/岸。1$/);
		expect(groups[2]?.parentElement?.textContent).toMatch(/息！」21$/);
		expect(container.textContent).not.toContain(first);
		expect(container.querySelector("details:not([open])")?.textContent).toContain("briefing-001");
	} finally {
		open.mockRestore();
	}
});
