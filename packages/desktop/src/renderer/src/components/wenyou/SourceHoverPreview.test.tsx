// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	wenyouLookupSource: vi.fn(),
	wenyouGlobalSearch: vi.fn(),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));

import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { useHoverPreviewStore } from "../../stores/wenyou-hover-preview";
import { SourceHoverTrigger } from "./SourceHoverPreview";

const openContext = vi.fn(async () => {});
const cwd = "campaign-a";
const exact = (
	<SourceHoverTrigger sourceIds={["src-2", "src-3"]} fallbackQuery="粮饷" highlightQuote="本月粮饷">
		进度
	</SourceHoverTrigger>
);
const result = {
	groupName: "议事群",
	targetSourceId: "src-2",
	targetIndex: 2,
	messages: ["更早的消息", "前一句", "粮饷已到", "后一句", "更晚的消息"].map((text, i) => ({
		sourceId: `src-${i}`,
		sender: `发言人${i}`,
		timestamp: "1704-03-02T08:30:00",
		text,
	})),
};
let host: HTMLDivElement;
let root: Root;
const bar = () => document.querySelector('[role="progressbar"]');
const card = () => document.querySelector<HTMLElement>('[aria-label="群聊原话预览"]');

function render(content: ReactNode = exact) {
	act(() => root.render(content));
	return host.firstElementChild!;
}

function pointer(element: Element, type = "pointerover", options: PointerEventInit = {}) {
	act(() => {
		element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", ...options }));
	});
}

async function advance(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useWenyouCanvasStore.setState({ cwd, openSourceContext: openContext });
	api.wenyouLookupSource.mockResolvedValue(result);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	useWenyouCanvasStore.setState(useWenyouCanvasStore.getInitialState());
	useHoverPreviewStore.setState(useHoverPreviewStore.getInitialState());
	localStorage.removeItem("wenyou.hoverPreview.delayMs");
	localStorage.removeItem("wenyou.hoverPreview.enabled");
	vi.restoreAllMocks();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("防误触 150ms，蓄力 300ms 后预取，移出立刻复位且不弹窗", async () => {
	const item = render();
	pointer(item);
	await advance(149);
	expect(bar()).toBeNull();
	await advance(1);
	expect(bar()).not.toBeNull();
	await advance(299);
	expect(api.wenyouLookupSource).not.toHaveBeenCalled();
	await advance(1);
	expect(api.wenyouLookupSource).toHaveBeenCalledWith({ cwd, sourceId: "src-2", window: 2 });
	pointer(item, "pointerout");
	expect(bar()).toBeNull();
	await advance(2000);
	expect(card()).toBeNull();
});

it("鼠标移向右下角时按最终停留位置定位，浮层向上翻转且不超出视口", async () => {
	const item = render();
	const { innerWidth: width, innerHeight: height } = window;
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		if (this === item) return new DOMRect(width - 480, height - 60, 470, 40);
		return new DOMRect(0, 0, 360, 220);
	});
	pointer(item, "pointerover", { clientX: width - 470, clientY: height - 40 });
	pointer(item, "pointermove", { clientX: width - 16, clientY: height - 40 });
	await advance(1650);
	const preview = card()!;
	expect(Number.parseFloat(preview.style.left) + 360).toBe(width - 8);
	expect(Number.parseFloat(preview.style.top) + 220).toBeLessThan(height - 60);
});

it("自动检索仅访问本地工作区，远端条目仍保留点击操作", async () => {
	const remote = environmentEntityKey({ kind: "ssh", connectionId: "team", environmentId: "host" }, cwd);
	useWenyouCanvasStore.setState({ cwd: remote });
	const onClick = vi.fn();
	const item = render(
		<SourceHoverTrigger fallbackQuery="商路" onClick={onClick}>
			商路
		</SourceHoverTrigger>,
	);
	pointer(item);
	await advance(1650);
	expect(card()).toBeNull();
	expect(api.wenyouGlobalSearch).not.toHaveBeenCalled();
	(item as HTMLButtonElement).click();
	expect(onClick).toHaveBeenCalledOnce();
});

it.each([1500, 2500])("蓄力 %ims 后只显示目标和紧邻两句，桥接到卡片可复制并打开上下文", async (ms) => {
	if (ms !== 1500) useHoverPreviewStore.getState().setHoverPreviewDelayMs(ms);
	const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	const item = render();
	pointer(item);
	await advance(150 + ms - 1);
	expect(bar()).not.toBeNull();
	expect(card()).toBeNull();
	await advance(1);
	expect(bar()).toBeNull();
	const preview = card()!;
	for (const text of ["议事群", "发言人2", "08:30", "前一句", "粮饷已到", "后一句"]) {
		expect(preview.textContent).toContain(text);
	}
	expect(preview.textContent).not.toMatch(/更早|更晚|关键词匹配/);
	expect(api.wenyouGlobalSearch).not.toHaveBeenCalled();
	pointer(item, "pointerout");
	await advance(170);
	pointer(preview);
	await advance(500);
	expect(card()).toBe(preview);
	const [copyButton, openButton] = preview.querySelectorAll("button");
	expect(copyButton!.getAttribute("aria-label")).toBe("复制引用");
	expect(preview.textContent).not.toContain("[src-2]");
	await act(async () => copyButton!.click());
	expect(copy).toHaveBeenCalledWith("[src-2]");
	expect(openButton!.textContent).toBe("看上下文");
	act(() => openButton!.click());
	expect(openContext).toHaveBeenCalledWith("src-2", "本月粮饷");
	expect(card()).toBeNull();
});

it("无出处只匹配群聊证据，灰标提示且能打开第二条命中", async () => {
	api.wenyouGlobalSearch.mockResolvedValue({
		hits: ["甲", "乙", "丙"].map((sender, i) => ({
			category: "evidence",
			title: sender,
			subtitle: "议事群",
			sourceId: `hit-${i}`,
			snippet: `商路摘录${i}`,
			timestamp: "1704-03-01T10:20:00",
		})),
	});
	pointer(render(<SourceHoverTrigger fallbackQuery="商路">商路</SourceHoverTrigger>));
	await advance(1650);
	expect(api.wenyouLookupSource).not.toHaveBeenCalled();
	expect(api.wenyouGlobalSearch).toHaveBeenCalledWith({
		cwd,
		query: "商路",
		scope: "evidence",
		excludeNoise: true,
		limit: 3,
	});
	const preview = card()!;
	for (const text of ["按关键词匹配", "乙", "10:20", "商路摘录1"]) {
		expect(preview.textContent).toContain(text);
	}
	const hits = preview.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
	expect(hits).toHaveLength(3);
	act(() => hits[1]!.click());
	const links = Array.from(preview.querySelectorAll("button")).filter((b) => b.textContent === "看上下文");
	expect(links).toHaveLength(1);
	act(() => links[0]!.click());
	expect(openContext).toHaveBeenCalledWith("hit-1", undefined);
	expect(card()).toBeNull();
});

it("同一工作区复用结果，切走再返回即使未悬停其他条目也清空缓存", async () => {
	const item = render();
	for (let i = 0; i < 2; i++) {
		pointer(item);
		await advance(1650);
		expect(card()).not.toBeNull();
		pointer(item, "pointerout");
		await advance(180);
		expect(card()).toBeNull();
	}
	expect(api.wenyouLookupSource).toHaveBeenCalledTimes(1);
	useWenyouCanvasStore.setState({ cwd: "campaign-b" });
	useWenyouCanvasStore.setState({ cwd });
	pointer(item);
	await advance(450);
	expect(api.wenyouLookupSource).toHaveBeenCalledTimes(2);
});

it("预取过程中切换工作区，迟到的原话不能覆盖新工作区空结果", async () => {
	let resolveOld!: (data: typeof result) => void;
	api.wenyouLookupSource
		.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveOld = resolve;
			}),
		)
		.mockResolvedValueOnce(null);
	const item = render();
	pointer(item);
	await advance(450);
	act(() => useWenyouCanvasStore.setState({ cwd: "campaign-b" }));
	expect(bar()).toBeNull();
	pointer(item);
	await advance(1650);
	await act(async () => resolveOld(result));
	expect(card()?.textContent).toContain("本地群聊证据库中未检索到对应原话");
	expect(card()?.textContent).not.toContain("粮饷已到");
	expect(api.wenyouGlobalSearch).not.toHaveBeenCalled();
});

it("嵌套胶囊独占预览，Escape 先关预览，胶囊点击仍可用", async () => {
	const onClick = vi.fn();
	const row = render(
		<SourceHoverTrigger fallbackQuery="父条目">
			原话
			<SourceHoverTrigger sourceIds={["src-2"]} onClick={onClick}>
				<span>[src-2]</span>
			</SourceHoverTrigger>
		</SourceHoverTrigger>,
	);
	const pill = row.querySelector("button")!;
	pointer(row);
	await advance(250);
	pointer(row, "pointerout", { relatedTarget: pill });
	pointer(pill.querySelector("span")!, "pointerover", { relatedTarget: row });
	await advance(1650);
	expect(api.wenyouGlobalSearch).not.toHaveBeenCalled();
	expect(card()?.textContent).toContain("粮饷已到");
	const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
	act(() => {
		window.dispatchEvent(escapeEvent);
	});
	expect(escapeEvent.defaultPrevented).toBe(true);
	expect(card()).toBeNull();
	pill.click();
	expect(onClick).toHaveBeenCalledOnce();
});

it("触屏、按住鼠标划选、编辑控件和关闭开关都不检索", async () => {
	const item = render(
		<SourceHoverTrigger sourceIds={["src-2"]}>
			<input />
		</SourceHoverTrigger>,
	);
	pointer(item, "pointerover", { pointerType: "touch" });
	pointer(item, "pointerover", { buttons: 1 });
	pointer(item.querySelector("input")!);
	await advance(1700);
	expect(card()).toBeNull();
	pointer(item);
	await advance(150);
	expect(bar()).not.toBeNull();
	act(() => useHoverPreviewStore.getState().setHoverPreviewEnabled(false));
	expect(bar()).toBeNull();
	pointer(item);
	await advance(1700);
	expect(card()).toBeNull();
	expect(api.wenyouLookupSource).not.toHaveBeenCalled();
});
