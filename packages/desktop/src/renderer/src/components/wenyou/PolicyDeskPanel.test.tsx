// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import {
	DRAFT_POLICY_PROMPT,
	PolicyDeskPanel,
	parsePolicyParagraphs,
	renderPolicyInlineRichText,
	sanitizePolicyFileName,
} from "./PolicyDeskPanel";

const api = vi.hoisted(() => ({
	wenyouExportDocxDialog: vi.fn(async () => null),
	wenyouRevealFile: vi.fn(async () => undefined),
}));
vi.mock("../../api", () => ({ getPi: () => api }));

describe("PolicyDeskPanel 工具栏", () => {
	it("保留 Word 导出入口，菜单支持键盘关闭、切换文书和定位当前文件", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = document.body.appendChild(document.createElement("div"));
		const root = createRoot(container);
		const cwd = "/mock-campaign";
		const savedState = useWenyouCanvasStore.getState();
		const policy = {
			id: "policy-a",
			serialNo: "001",
			title: "水利",
			content: "修缮沟渠。",
			excerpt: "",
			createdAt: "2026-01-01T00:00:00Z",
			markdownPath: "a.md",
			docxPath: "a.docx",
		};
		try {
			useWenyouCanvasStore.setState({
				cwd,
				selectedPolicyId: policy.id,
				overview: {
					cwd,
					initialized: true,
					worldId: "test",
					worldTitle: "测试",
					totalEvidenceCount: 0,
					unreportedCount: 0,
					cursors: [],
					briefings: [],
					rollingLedger: [],
					maps: [],
					canonDocs: [],
					policies: [
						policy,
						{
							...policy,
							id: "policy-b",
							serialNo: "002",
							title: "漕运",
							markdownPath: "b.md",
							docxPath: undefined,
						},
					],
				},
			});
			React.act(() => root.render(<PolicyDeskPanel />));
			const buttons = container.querySelectorAll<HTMLButtonElement>(".wy-toolbar button");
			expect(buttons).toHaveLength(2);
			const [word, more] = buttons;
			if (!word || !more) throw new Error("缺少导出或更多国策操作按钮");
			expect(word.textContent).toBe("另存为 Word");
			expect(more.getAttribute("aria-expanded")).toBe("false");
			expect(container.querySelector('[role="menu"]')).toBeNull();
			await React.act(async () => word.click());
			expect(api.wenyouExportDocxDialog).toHaveBeenCalledWith({
				cwd,
				relPath: "a.docx",
				defaultName: "001-水利.docx",
			});
			React.act(() => more.click());
			expect(document.activeElement?.textContent).toBe("起草国策");
			const press = (key: string) =>
				React.act(() => {
					document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
				});
			press("ArrowDown");
			expect(document.activeElement?.textContent).toBe("所在目录");
			press("Escape");
			expect(document.activeElement).toBe(more);
			expect(more.getAttribute("aria-expanded")).toBe("false");
			press("ArrowDown");
			React.act(() =>
				container.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="false"]')?.click(),
			);
			expect(container.querySelector("article h2")?.textContent).toBe("漕运");
			expect(word.disabled).toBe(true);
			React.act(() => more.click());
			await React.act(async () =>
				container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]?.click(),
			);
			expect(api.wenyouRevealFile).toHaveBeenCalledWith({ cwd, relPath: "b.md" });
		} finally {
			React.act(() => root.unmount());
			container.remove();
			useWenyouCanvasStore.setState(savedState);
			vi.unstubAllGlobals();
		}
	});

	it("更多菜单提供系统宋体（SimSun）兼容版 Word 导出，无 docx 时自动禁用", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = document.body.appendChild(document.createElement("div"));
		const root = createRoot(container);
		const cwd = "/mock-campaign";
		const savedState = useWenyouCanvasStore.getState();
		const policy = {
			id: "policy-a",
			serialNo: "001",
			title: "春修水利",
			content: "先通旧渠，后议新堰。",
			excerpt: "",
			createdAt: "2026-01-01T00:00:00Z",
			markdownPath: "03-国策与文书/001-春修水利.md",
			docxPath: "03-国策与文书/001-春修水利.docx",
		};
		try {
			api.wenyouExportDocxDialog.mockClear();
			useWenyouCanvasStore.setState({
				cwd,
				selectedPolicyId: policy.id,
				overview: {
					cwd,
					initialized: true,
					worldId: "test",
					worldTitle: "测试",
					totalEvidenceCount: 0,
					unreportedCount: 0,
					cursors: [],
					briefings: [],
					rollingLedger: [],
					maps: [],
					canonDocs: [],
					policies: [policy, { ...policy, id: "policy-b", serialNo: "002", docxPath: undefined }],
				},
			});
			React.act(() => root.render(<PolicyDeskPanel />));
			const more = container.querySelector<HTMLButtonElement>('button[aria-label="更多国策操作"]')!;
			React.act(() => more.click());
			const simsunItem = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
				el.textContent?.includes("宋体兼容"),
			);
			expect(simsunItem).toBeDefined();
			expect(simsunItem?.disabled).toBe(false);
			await React.act(async () => simsunItem!.click());
			expect(api.wenyouExportDocxDialog).toHaveBeenCalledWith({
				cwd,
				relPath: "03-国策与文书/001-春修水利.docx",
				defaultName: "001-春修水利-宋体兼容.docx",
				font: "simsun",
			});

			React.act(() => useWenyouCanvasStore.setState({ selectedPolicyId: "policy-b" }));
			React.act(() => more.click());
			const disabledSimsun = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) =>
				el.textContent?.includes("宋体兼容"),
			);
			expect(disabledSimsun?.disabled).toBe(true);
		} finally {
			React.act(() => root.unmount());
			container.remove();
			useWenyouCanvasStore.setState(savedState);
			vi.unstubAllGlobals();
		}
	});
});

describe("PolicyDeskPanel 默认起草", () => {
	it("用白话第三人称写玩家行动，并区分场外分期、裁定和计划", () => {
		expect(DRAFT_POLICY_PROMPT).toContain("现代白话、客观的第三人称");
		expect(DRAFT_POLICY_PROMPT).toContain("只有玩家明确指定时");
		expect(DRAFT_POLICY_PROMPT).toContain("区分已裁定事实和拟采取的行动");
		expect(DRAFT_POLICY_PROMPT).toContain("考古分期");
		expect(DRAFT_POLICY_PROMPT).toContain("不替玩家新增立场、行动或结果");
		expect(DRAFT_POLICY_PROMPT).toContain("wenyou_write_policy_docx");
	});
});

describe("PolicyDeskPanel 纸面预览分段与富文本", () => {
	it("按条陈与列表项（一、/1、/1./- /冒号条目）独立分段，不再压成一行", () => {
		const content = [
			"# 河西经略方略",
			"一、整饬边防：增调步骑三千驻守凉州。",
			"二、兴修水利：疏浚河西灌渠。",
			"1. **粮草调拨**：由关中转运十万石。",
			"2. **军械补给**：优先配发弓弩。",
			"1、先遣斥候探明敌情。",
			"- 保持与吐谷浑通商",
			"- 严密监视北周动向",
			"外交策应：遣使通好西域诸城。",
			"财政纪律: 核减冗费三成。",
		].join("\n");

		const parsed = parsePolicyParagraphs(content);
		expect(parsed.heading).toBe("河西经略方略");
		expect(parsed.blocks).toHaveLength(9);
		expect(parsed.blocks[0]?.text).toBe("一、整饬边防：增调步骑三千驻守凉州。");
		expect(parsed.blocks[1]?.text).toBe("二、兴修水利：疏浚河西灌渠。");
		expect(parsed.blocks[5]).toMatchObject({ kind: "list-item", bullet: true, text: "保持与吐谷浑通商" });
		expect(parsed.blocks[6]).toMatchObject({ kind: "list-item", bullet: true, text: "严密监视北周动向" });
		expect(parsed.blocks[7]?.text).toBe("外交策应：遣使通好西域诸城。");
		expect(parsed.blocks[8]?.text).toBe("财政纪律: 核减冗费三成。");
	});

	it("将 **加粗** 与 *斜体* 渲染为真实富文本节点，不裸露星号且不误伤算式乘号", () => {
		const html = renderToStaticMarkup(
			React.createElement(
				"p",
				null,
				...renderPolicyInlineRichText("**粮草调拨**：优先保障 *河西走廊*，配额 3 * 4 = 12 万石。"),
			),
		);
		expect(html).toContain("<strong");
		expect(html).toContain("粮草调拨");
		expect(html).toContain("<em");
		expect(html).toContain("河西走廊");
		expect(html).toContain("3 * 4 = 12");
		expect(html).not.toContain("**");
	});

	it("清洗国策另存为 .docx 的非法文件名字符、尾随点空格与保留设备名", () => {
		expect(sanitizePolicyFileName("001-河西/北周: 停战协议?.docx")).toBe("001-河西-北周-停战协议.docx");
		expect(sanitizePolicyFileName('002-多行\n标题*<>|"...  ')).toBe("002-多行-标题.docx");
		expect(sanitizePolicyFileName("CON.docx")).toBe("CON-doc.docx");
		expect(sanitizePolicyFileName("   /:*?   ")).toBe("国策文书.docx");
	});
});
