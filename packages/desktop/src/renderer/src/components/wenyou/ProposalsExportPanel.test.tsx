// @vitest-environment happy-dom
import type { WorldLintReport } from "@percho/shared";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const execMocks = vi.hoisted(() => ({
	wenyouReadCanonDoc: vi.fn(),
	wenyouLintWorld: vi.fn(),
	wenyouCorrectWorldValue: vi.fn(),
}));

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => execMocks,
}));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import {
	buildLintFixPrompt,
	formatEntityMetricText,
	formatLintRuleLabel,
	ProposalsExportPanel,
} from "./ProposalsExportPanel";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	execMocks.wenyouReadCanonDoc.mockReset();
	execMocks.wenyouLintWorld.mockReset();
	execMocks.wenyouCorrectWorldValue.mockReset();
	useWenyouCanvasStore.setState({
		cwd: null,
		archiveSubTab: "canon",
		overview: null,
		worldLintReport: null,
		worldLintScope: "all",
		lintingWorld: false,
		worldLintError: null,
	});
});

function mountPanel(): HTMLDivElement {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(ProposalsExportPanel));
	});
	return container;
}

describe("ProposalsExportPanel 核心状态与 World Lint 交互渲染", () => {
	it("挂载和已打开时都能按跳转目标切页，档案直跳读取指定文件", async () => {
		const cwd = "/mock-campaign";
		const relPath = "04-编年史与条约/盟约.md";
		useWenyouCanvasStore.setState({ cwd, archiveSubTab: "state" });
		const panel = mountPanel();
		const selected = () => panel.querySelector('.wy-segmented [aria-pressed="true"]')?.textContent;
		expect(selected()).toContain("核心状态");
		act(() => useWenyouCanvasStore.getState().setArchiveSubTab("lint"));
		expect(selected()).toContain("世界观体检");
		execMocks.wenyouReadCanonDoc.mockResolvedValueOnce({ relPath, content: "盟约正文" });
		await act(async () => useWenyouCanvasStore.getState().openCanonDoc(relPath));
		expect(selected()).toContain("设定档案");
		expect(execMocks.wenyouReadCanonDoc).toHaveBeenCalledExactlyOnceWith({ cwd, relPath });
		expect(panel.textContent).toContain("盟约正文");
	});

	it("格式化指标文本与规则中文标签，并生成带精确定位的修复指令", () => {
		expect(formatLintRuleLabel("forbidden_term")).toBe("禁用概念残留");
		expect(formatLintRuleLabel("calendar_mismatch")).toBe("历法换算矛盾");
		expect(formatEntityMetricText("hp", { value: 78, label: "健康(HP)", unit: "点", min: 0, max: 100 })).toBe(
			"健康(HP) 78点 (0~100)",
		);
		expect(formatEntityMetricText("treasury", { value: 280000, unit: "两" })).toBe("treasury 280000两");

		const report: WorldLintReport = {
			ok: false,
			errorCount: 1,
			warningCount: 1,
			infoCount: 0,
			scannedFiles: 3,
			checkedAt: "2026-12-05T00:00:00.000Z",
			hasWorldState: true,
			issues: [
				{
					ruleId: "forbidden_term",
					severity: "error",
					relPath: "01-设定与国力实册/总览.md",
					line: 12,
					message: "检出禁用概念残留「英美」",
					actual: "英美",
				},
				{
					ruleId: "cross_file_numeric_drift",
					severity: "warning",
					relPath: "01-设定与国力实册/总览.md",
					line: 20,
					message: "财政数值不一致",
					expected: "1200万元",
					actual: "1500万元",
				},
			],
		};
		const prompt = buildLintFixPrompt(report);
		expect(prompt).toContain("1 个错误、1 个警告");
		expect(prompt).toContain("[禁用概念残留] 01-设定与国力实册/总览.md:12");
		expect(prompt).toContain("期望 1200万元，实测 1500万元");
		expect(prompt).toContain("wenyou_lint_world");
	});

	it("右侧核心状态可打开编辑、取消并保存，取消不会发请求", async () => {
		const cwd = "/mock-campaign";
		const version = "2026-12-05T00:00:00.000Z";
		useWenyouCanvasStore.setState({
			cwd,
			overview: {
				cwd,
				initialized: true,
				worldTitle: "测试世界",
				worldId: "test",
				cursors: [],
				totalEvidenceCount: 0,
				unreportedCount: 0,
				briefings: [],
				rollingLedger: [],
				policies: [],
				maps: [],
				canonDocs: [],
				worldState: {
					schemaVersion: 1,
					updatedAt: version,
					calendar: { currentEra: "景平", currentTurn: 6 },
					clocks: [],
					entities: {},
				},
			},
		});
		const refresh = vi.spyOn(useWenyouCanvasStore.getState(), "refreshOverview").mockResolvedValue();
		try {
			const panel = mountPanel();
			const click = (label: string) => {
				const btn = Array.from(panel.querySelectorAll("button")).find(
					(b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
				);
				expect(btn).toBeDefined();
				act(() => btn!.click());
			};
			click("核心状态");
			click("修改当前回合");
			click("取消");
			expect(execMocks.wenyouCorrectWorldValue).not.toHaveBeenCalled();
			click("修改当前回合");
			const input = panel.querySelector<HTMLInputElement>('input[aria-label="当前回合"]')!;
			const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			act(() => {
				nativeSetter!.call(input, "7");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			execMocks.wenyouCorrectWorldValue.mockResolvedValue({});
			await act(async () => {
				input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			expect(execMocks.wenyouCorrectWorldValue).toHaveBeenCalledWith({
				cwd,
				version,
				kind: "turn",
				value: "7",
			});
			expect(refresh).toHaveBeenCalledWith(cwd, { silent: true });
		} finally {
			refresh.mockRestore();
		}
	});

	it("支持在「设定档案」「核心状态」「世界观体检」三个子视图间切换并展示硬数值与体检问题", async () => {
		useWenyouCanvasStore.setState({
			cwd: "/mock-campaign",
			overview: {
				cwd: "/mock-campaign",
				initialized: true,
				worldTitle: "沧澜纪元",
				worldId: "canglan",
				currentEra: "景平六年春",
				cursors: [],
				totalEvidenceCount: 0,
				unreportedCount: 0,
				briefings: [],
				rollingLedger: [],
				policies: [],
				maps: [],
				canonDocs: [
					{
						relPath: "01-设定与国力实册/北周国力实册.md",
						title: "北周国力实册",
						kind: "setting",
						turn: 5,
						era: "景平五年秋",
						excerpt: "北周辖河朔六州、四十二县。",
					},
				],
				worldState: {
					schemaVersion: 1,
					updatedAt: "2026-12-05T00:00:00.000Z",
					calendar: {
						currentTurn: 6,
						currentEra: "景平六年春",
						baseYear: 6,
						eraSystems: [{ id: "jingping", name: "景平", offsetToBase: 0 }],
					},
					clocks: [{ id: "clock-1", title: "临河渡战事升级", current: 3, max: 6, visibility: "public" }],
					entities: {
						"north-zhou": {
							id: "north-zhou",
							kind: "faction",
							name: "北周",
							metrics: { treasury: { value: 280000, label: "库存现银", unit: "两" } },
						},
					},
				},
			},
			worldLintReport: {
				ok: false,
				errorCount: 1,
				warningCount: 2,
				infoCount: 0,
				scannedFiles: 2,
				checkedAt: "2026-12-05T00:00:00.000Z",
				hasWorldState: true,
				issues: [
					{
						ruleId: "forbidden_term",
						severity: "error",
						relPath: "01-设定与国力实册/北周国力实册.md",
						line: 9,
						message: "检出禁用概念残留「火枪营」",
						actual: "火枪营",
					},
				],
			},
		});

		const el = mountPanel();
		expect(el.textContent).toContain("设定档案 (1)");
		expect(el.textContent).toContain("设定实册 · 景平五年秋 · 第 5 回合");
		expect(el.textContent).toContain("北周辖河朔六州、四十二县。");
		expect(execMocks.wenyouReadCanonDoc).not.toHaveBeenCalled();
		expect(el.textContent).toContain("核心状态 (1)");
		expect(el.textContent).toContain("世界观体检");
		expect(el.textContent).toContain("3");
		expect(el.textContent).not.toContain("01-设定与国力实册/");
		execMocks.wenyouReadCanonDoc.mockResolvedValue({
			content: [
				"# 北周国力实册",
				"",
				"**库存现银** 二十八万两。[group-main-1001-4302cca8]",
				"",
				"![外部图](https://example.org/disabled.png)",
				"",
				"<iframe src='https://example.org/'></iframe>",
			].join("\n"),
		});
		const doc = [...el.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("北周国力实册"),
		);
		await act(async () => doc!.click());
		const preview = el.querySelector("article");
		expect(preview?.querySelector("h1")?.textContent).toContain("北周国力实册");
		expect(preview?.querySelector("strong")?.textContent).toContain("库存现银");
		expect(preview?.querySelector("sup button")?.textContent).toBe("1");
		expect(preview?.querySelector("img, iframe")).toBeNull();
		expect(el.querySelector("details:not([open])")?.textContent).toContain("01-设定与国力实册/");

		// 切到「核心状态」子视图，验证纪年、时钟与实体硬数值渲染
		const buttons = [...el.querySelectorAll("button")];
		const stateBtn = buttons.find((b) => b.textContent?.includes("核心状态"));
		expect(stateBtn).toBeDefined();
		act(() => {
			stateBtn!.click();
		});
		expect(el.textContent).toContain("景平六年春");
		expect(el.textContent).toContain("临河渡战事升级");
		expect(el.textContent).toContain("3 / 6");
		expect(el.textContent).toContain("库存现银 280000两");
		expect(el.textContent).not.toContain("修改");

		// 切到「世界观体检」子视图，验证检出问题与修复按钮渲染
		const lintBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("世界观体检"));
		expect(lintBtn).toBeDefined();
		act(() => {
			lintBtn!.click();
		});
		expect(el.textContent).toContain("检出 1 个错误、2 个警告");
		expect(el.textContent).toContain("禁用概念残留");
		expect(el.textContent).toContain("01-设定与国力实册/北周国力实册.md:9");
		expect(el.textContent).toContain("让司命按清单修复");
	});
});
