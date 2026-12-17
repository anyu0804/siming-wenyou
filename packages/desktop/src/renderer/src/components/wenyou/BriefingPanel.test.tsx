// @vitest-environment happy-dom
import type { WenyouWorkspaceOverview } from "@percho/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const piMocks = vi.hoisted(() => ({
	wenyouNtqqGetCampaignBindings: vi.fn(async () => []),
}));

vi.mock("../../api", () => ({
	getPi: () => piMocks,
}));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { BriefingPanel, isLikelySourceId, parseSourceLinkSegments } from "./BriefingPanel";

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
	});
}

function findButtonByText(text: string): HTMLButtonElement | null {
	const buttons = Array.from(document.querySelectorAll("button"));
	return buttons.find((btn) => (btn.textContent ?? "").trim() === text) ?? null;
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

describe("BriefingPanel [sourceId] 溯源胶囊识别与台账数值明细", () => {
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

describe("BriefingPanel 待裁定醒目公告条", () => {
	function renderPanel(): void {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(createElement(BriefingPanel));
		});
	}

	function makeOverview(pendingRulings: WenyouWorkspaceOverview["pendingRulings"]): void {
		useWenyouCanvasStore.setState({
			cwd: "/mock-campaign",
			briefingSubView: "briefing",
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
				rollingLedger: [],
				pendingRulings,
				policies: [],
				maps: [],
				canonDocs: [],
			},
		});
	}

	it("pending > 0 时醒目渲染琥珀公告条与最新标题预览，点击打开待裁定信箱", () => {
		makeOverview([
			{
				id: "briefing-progress:briefing-001:1",
				origin: "briefing_progress",
				originLabel: "待掷骰",
				title: "南岸攻势侦察检定",
				detail: "等待掷骰",
				turnLabel: "民国25年秋",
				sourceRefs: ["dice-r1"],
				createdAt: "2026-12-01T00:00:00.000Z",
				status: "pending",
			},
			{
				id: "briefing-intel:briefing-001:0",
				origin: "briefing_intel",
				originLabel: "未定案草案",
				title: "西凉密使到访",
				detail: "仅小群转述",
				sourceRefs: [],
				createdAt: "2026-11-01T00:00:00.000Z",
				status: "pending",
			},
			{
				id: "ledger:ledger-aaa11111",
				origin: "ledger_draft",
				originLabel: "台账草案",
				title: "夜袭方案",
				detail: "夜袭方案",
				sourceRefs: [],
				createdAt: "2026-10-01T00:00:00.000Z",
				status: "resolved",
				resolutionNote: "已裁定",
				resolvedAt: "2026-11-02T00:00:00.000Z",
			},
		]);
		renderPanel();

		const text = container!.textContent ?? "";
		expect(text).toContain("有 2 条待裁定事项待确认");
		// 最新 1 条 pending 预览（createdAt 降序第一条）
		expect(text).toContain("南岸攻势侦察检定");
		// 已裁定历史不计入公告条
		expect(text).not.toContain("有 3 条待裁定事项待确认");

		const openButton = findButtonByText("查看待裁定信箱");
		expect(openButton).not.toBeNull();
		act(() => {
			openButton!.click();
		});
		expect(useWenyouCanvasStore.getState().pendingRulingsOpen).toBe(true);

		const registerButton = findButtonByText("+ 登记");
		expect(registerButton).not.toBeNull();
		act(() => {
			registerButton!.click();
		});
		expect(useWenyouCanvasStore.getState().pendingRulingsComposeOpen).toBe(true);
	});

	it("pending === 0 时不渲染公告条，仅留轻量入口与已处理数量提示", () => {
		makeOverview([
			{
				id: "ledger:ledger-aaa11111",
				origin: "ledger_draft",
				originLabel: "台账草案",
				title: "夜袭方案",
				detail: "夜袭方案",
				sourceRefs: [],
				createdAt: "2026-10-01T00:00:00.000Z",
				status: "dismissed",
				resolvedAt: "2026-11-02T00:00:00.000Z",
			},
		]);
		renderPanel();

		const text = container!.textContent ?? "";
		expect(text).not.toContain("待裁定事项待确认");
		expect(text).toContain("待裁定信箱");
		expect(text).toContain("已处理 1 条");

		const entryButton = findButtonByText("待裁定信箱");
		act(() => {
			entryButton!.click();
		});
		expect(useWenyouCanvasStore.getState().pendingRulingsOpen).toBe(true);
	});
});
