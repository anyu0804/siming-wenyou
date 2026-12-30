// @vitest-environment happy-dom
import type { UIToolCall } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { zh } from "../../i18n/zh";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { MetaGroup } from "./MetaGroup";
import { isWenyouArtifactTool, WenyouArtifactStrip, WenyouToolCard } from "./WenyouToolCard";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => <span data-orb="" /> }));
vi.mock("../../i18n", () => ({
	useI18nStore: (select: (state: { language: "zh" }) => unknown) => select({ language: "zh" }),
	useT: () => (key: string) =>
		key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], zh) ?? key,
}));

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	useWenyouCanvasStore.setState({
		open: false,
		activeTab: "briefing",
		searchModeOpen: false,
		selectedBriefingId: null,
		selectedPolicyId: null,
	});
});

afterEach(async () => {
	await act(() => root?.unmount());
	container?.remove();
	vi.restoreAllMocks();
	useWenyouCanvasStore.setState(useWenyouCanvasStore.getInitialState());
	vi.unstubAllGlobals();
});

function doneTool(wenyou: NonNullable<UIToolCall["wenyou"]>): UIToolCall {
	const name = `wenyou_${wenyou.action}`;
	return { id: name, key: name, name, state: "done", args: "{}", output: "", wenyou };
}

it("结算业务失败用红色单行提示，折叠后不会浮出成功产物条", async () => {
	const tool = doneTool({ action: "world_state", subAction: "settle", ok: false });
	expect(isWenyouArtifactTool(tool)).toBe(false);
	await act(() => root!.render(<WenyouToolCard tool={tool} />));
	expect(container!.querySelector("summary .bg-err")).not.toBeNull();
	expect(container!.querySelector(".wy-agent-artifact")).toBeNull();
	expect(container!.textContent).toContain("未执行结算");
	expect(container!.textContent).not.toContain("回合数值已结算");
	await act(() =>
		root!.render(<MetaGroup viewKey="settle" items={[{ thinking: "", tools: [tool] }]} working={false} />),
	);
	expect(container!.querySelector(".wy-agent-artifact")).toBeNull();
});

it.each(["publish_briefing", "write_policy_docx"] as const)(
	"%s 在运行、旧记录、折叠卡片与产物条都不显示原始标题、轮次和含账号的文件名",
	async (action) => {
		const account = "9".repeat(15);
		const args = JSON.stringify({ title: `原始标题 QQ ${account}`, turnLabel: "原始轮次 QQ 99999" });
		const tool = { ...doneTool({ action, markdownPath: `docs/${account}.md` }), args };
		for (const state of ["running", "done"] as const) {
			await act(() => root!.render(<WenyouToolCard tool={{ ...tool, state, wenyou: undefined }} />));
			expect(container!.textContent).not.toMatch(/原始|99999/);
		}
		for (const Card of [WenyouToolCard, WenyouArtifactStrip]) {
			await act(() => root!.render(<Card tool={tool} />));
			expect(container!.textContent).toContain(action === "publish_briefing" ? "已发布局势书" : "国策文书");
			expect(container!.textContent).not.toMatch(/原始|99999/);
			const safe = { ...tool, wenyou: { action, title: "军报〔已隐藏〕", turnLabel: "春季" } };
			await act(() => root!.render(<Card tool={safe} />));
			expect(container!.textContent).toContain("军报〔已隐藏〕");
			expect(container!.textContent).toContain("春季");
			expect(container!.textContent).not.toMatch(/原始|99999/);
		}
	},
);

it.each([
	[{ count: 3, totalMatched: 40 }, "命中 40 条"],
	[{ count: 0, totalMatched: 0 }, "命中 0 条"],
	[{ count: 3, sourceId: "src" }, "上下文 3 条"],
] as const)("区分搜索总命中与出处上下文 %s", async (fields, expected) => {
	const tool = doneTool({ action: "lookup_source", ...fields });
	await act(() => root!.render(<WenyouToolCard tool={tool} />));
	expect(container!.textContent).toContain(expected);
	expect(container!.textContent).not.toContain("命中 3 条");
});

it("看档案、核对实册、查看体检分别直达文件、核心状态和体检页", async () => {
	const cwd = "/mock/world";
	const path = "04-编年史与条约/盟约.md";
	const runWorldLint = vi.fn().mockResolvedValue(null);
	useWenyouCanvasStore.setState({
		cwd,
		open: true,
		archiveSubTab: "lint",
		searchModeOpen: true,
		runWorldLint,
	});
	const jump = async (tool: UIToolCall, label: string) => {
		await act(() => root!.render(<WenyouToolCard tool={tool} />));
		const button = container!.querySelector("summary button")!;
		expect(button.textContent).toContain(label);
		await act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
		const state = useWenyouCanvasStore.getState();
		expect(state).toMatchObject({ activeTab: "archive-export", searchModeOpen: false });
		return state;
	};
	const canon = await jump(doneTool({ action: "write_canon_markdown", path }), "看档案");
	expect(canon).toMatchObject({ archiveSubTab: "canon", pendingCanonDoc: { cwd, relPath: path } });
	const state = await jump(doneTool({ action: "world_state", subAction: "settle", ok: true }), "核对实册");
	expect(state).toMatchObject({ archiveSubTab: "state", pendingCanonDoc: null });
	const lint = await jump(doneTool({ action: "lint_world", ok: true }), "查看体检");
	expect(lint.archiveSubTab).toBe("lint");
	expect(runWorldLint).toHaveBeenCalledOnce();
});

it("检索类文游工具渲染安静单行摘要，展开查看原始参数与输出", async () => {
	const tool: UIToolCall = {
		key: "t-pull",
		id: "t-pull",
		name: "wenyou_pull_qq",
		args: '{"mode":"digest"}',
		output: "已同步 18 条消息",
		state: "done",
		wenyou: {
			action: "pull_qq",
			mode: "digest",
			newlyIngested: 18,
			unreportedCount: 6,
			noiseFilteredCount: 11,
		},
	};
	await act(() => root!.render(<WenyouToolCard tool={tool} />));
	expect(container!.querySelector(".wy-agent-artifact")).toBeNull();
	expect(container!.textContent).toContain("拉取多群增量消息");
	expect(container!.textContent).toContain("新增 18 条 · 未报 6 条 · 滤噪 11");
	expect(container!.textContent).not.toContain("wenyou_pull_qq");

	const summary = container!.querySelector("summary")!;
	await act(() => summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(container!.textContent).toContain("已同步 18 条消息");
});

it("产物类文游工具渲染宣纸产物条，点击跳转按钮直达对应案头卷册", async () => {
	const tool: UIToolCall = {
		key: "t-policy",
		id: "t-policy",
		name: "wenyou_write_policy_docx",
		args: '{"title":"春修水利条陈"}',
		output: "docx ok",
		state: "done",
		wenyou: {
			action: "write_policy_docx",
			artifactId: "pol-001",
			title: "春修水利条陈",
			turnLabel: "第 4 回合",
			docxPath: "policies/001.docx",
		},
	};
	await act(() => root!.render(<WenyouToolCard tool={tool} />));
	expect(container!.querySelector(".wy-agent-artifact")).not.toBeNull();
	expect(container!.textContent).toContain("春修水利条陈");
	expect(container!.textContent).toContain("第 4 回合 · 思源宋体 .docx 已就绪");

	const jumpBtn = [...container!.querySelectorAll("button")].find((b) => b.textContent?.includes("审阅书案"));
	expect(jumpBtn).toBeDefined();
	await act(() => jumpBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	const state = useWenyouCanvasStore.getState();
	expect(state.open).toBe(true);
	expect(state.activeTab).toBe("policy-desk");
	expect(state.selectedPolicyId).toBe("pol-001");
});

it("MetaGroup 折叠态自动浮出已完成的文游产物条且不增加额外 details 节点", async () => {
	const tools: UIToolCall[] = [
		{
			key: "t-1",
			id: "t-1",
			name: "wenyou_pull_qq",
			args: "{}",
			output: "ok",
			state: "done",
			wenyou: { action: "pull_qq", newlyIngested: 4, unreportedCount: 4 },
		},
		{
			key: "t-2",
			id: "t-2",
			name: "wenyou_publish_briefing",
			args: "{}",
			output: "ok",
			state: "done",
			wenyou: {
				action: "publish_briefing",
				briefingId: "b-02",
				title: "关中冬防局势书",
				turnLabel: "第 12 回合",
				remainingUnreportedCount: 0,
			},
		},
	];
	await act(() =>
		root!.render(<MetaGroup viewKey="wy-turn" items={[{ thinking: "", tools }]} working={false} />),
	);
	expect(container!.querySelectorAll("details")).toHaveLength(1);
	expect(container!.querySelector(".wy-agent-artifact")).not.toBeNull();
	expect(container!.textContent).toContain("拉取多群增量消息 ×1");
	expect(container!.textContent).toContain("关中冬防局势书");
	expect(container!.textContent).toContain("积压已清");
	expect(container!.textContent).not.toContain("wenyou_");
});
