// @vitest-environment node
import {
	type EventTarget,
	type HTMLButtonElement,
	type HTMLDialogElement,
	type HTMLElement,
	type HTMLImageElement,
	type HTMLSelectElement,
	type HTMLTextAreaElement,
	Window,
} from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMobileManifest, renderMobileObserverHtml } from "./lan-mobile-page";

let page: Window;

afterEach(async () => {
	await page?.happyDOM.close();
});

/** 由生成的 HTML 自行执行内联脚本。只替换 HTTP 和 SSE，不访问页面闭包内的状态。 */
function mountPage(scheme = "light") {
	page = new Window({
		url: "http://localhost/?t=test",
		settings: {
			device: { prefersColorScheme: scheme },
			enableJavaScriptEvaluation: true,
			disableJavaScriptFileLoading: true,
		},
	});
	const { document } = page;
	let stream: EventTarget;
	class TestStream extends page.EventTarget {
		constructor() {
			super();
			stream = this;
		}
	}
	Object.assign(page, { EventSource: TestStream });
	let version = 0;
	let finishPrompt: () => void;
	const prompt = vi.fn(
		(_path: string, _body: unknown) =>
			new Promise<void>((resolve) => {
				finishPrompt = resolve;
			}),
	);
	const sessions = [
		{ sessionId: "a", name: "甲" },
		{ sessionId: "b", name: "乙" },
	];
	const snapshot = { remoteControl: true, list: sessions };
	const json = (value: unknown) => new page.Response(JSON.stringify(value));
	const overviewRequests: (string | null)[] = [];
	page.fetch = async (url, options) => {
		const request = new URL(String(url), page.location.href);
		const path = request.pathname;
		switch (path) {
			case "/api/wenyou/worlds":
				return json({
					worlds: [
						{ worldKey: "world", worldTitle: "测试", currentEra: "新纪元" },
						{ worldKey: "other", worldTitle: "另一世界" },
					],
				});
			case "/api/wenyou/overview":
				overviewRequests.push(request.searchParams.get("world"));
				return json({
					pendingRulings: [{ status: "pending", title: "提案", sourceRefs: ["qq-1"] }],
					worldState: {
						currentEra: "新纪元",
						currentTurn: 1,
						entities: [
							{
								name: "北方",
								metrics: [
									{ label: "军力", value: 10, unit: "万" },
									{ key: "港口", value: 2 },
								],
							},
						],
					},
					maps: [
						{ name: "北线", yearLabel: "元年", mobileUrl: "/api/wenyou/asset?path=north.png" },
						{ name: "南线", mobileUrl: "/api/wenyou/asset?path=south.png" },
					],
					canonDocs: [
						{ title: "甲", kind: "setting", relPath: "a.md" },
						{ title: "乙", kind: "chronicle", relPath: "b.md" },
					],
					rollingLedger: [
						{ category: "settlement", summary: "税收结算" },
						{ category: "treaty", summary: "签订条约" },
					],
					policies: [{ serialNo: "1", title: "国策", content: "正文" }],
				});
			case "/api/wenyou/canon":
				return json({ content: request.searchParams.get("path") + " 正文" });
			case "/api/wenyou/source":
				return json({ groupName: "主群", messages: [{ sender: "甲", text: "原话" }] });
			case "/api/snapshot":
				version++;
				return json({
					...snapshot,
					views: snapshot.list.map((entry) => ({ ...entry, currentTool: "进度 " + version })),
					pendingPermissions: [{ id: "p", title: "审批 " + version }],
				});
			case "/api/sessions/a/prompt":
				await prompt(path, JSON.parse(String(options?.body)));
				return json({});
			default:
				throw new Error("Unexpected request " + path);
		}
	};
	document.write(renderMobileObserverHtml());
	document.close();

	const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
	const input = () => document.querySelector<HTMLTextAreaElement>("#composer-input")!;
	const select = () => document.querySelector<HTMLSelectElement>("#chat-session")!;
	const waitForSnapshot = async (expected: number) => {
		await vi.waitFor(
			() => {
				expect(document.querySelector("#chat-permissions")?.textContent).toContain("审批 " + expected);
			},
			{ interval: 5 },
		);
	};
	return {
		document,
		button,
		input,
		select,
		prompt,
		snapshot,
		overviewRequests,
		async chat() {
			button('[data-tab="chat"]').click();
			await waitForSnapshot(1);
		},
		type(value: string) {
			input().value = value;
			input().dispatchEvent(new page.Event("input", { bubbles: true }));
		},
		switchTo(id: string) {
			select().value = id;
			select().dispatchEvent(new page.Event("change", { bubbles: true }));
		},
		delta(sessionId: string, delta: string) {
			const event = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } };
			stream.dispatchEvent(new page.MessageEvent("event", { data: JSON.stringify({ sessionId, event }) }));
		},
		async refresh(event: string) {
			const next = version + 1;
			stream.dispatchEvent(new page.Event(event));
			await waitForSnapshot(next);
		},
		async completeSend() {
			const next = version + 1;
			finishPrompt();
			await waitForSnapshot(next);
		},
	};
}

async function mountWorld() {
	const ui = mountPage();
	await vi.waitFor(() => expect(ui.document.querySelector(".mapwrap img")).not.toBeNull(), { interval: 5 });
	return ui;
}

describe("手机伴侣页", () => {
	it("轻量世界列表仅加载首个总览，切换世界重置地图和典籍但保留分区", async () => {
		const { document, button, overviewRequests } = await mountWorld();
		const worlds = document.querySelector<HTMLSelectElement>("#world-select")!;
		expect(Array.from(worlds.options, (option) => option.textContent)).toEqual(["测试 · 新纪元", "另一世界"]);
		expect(overviewRequests).toEqual(["world"]);
		button('[data-tab="atlas"]').click();
		const sections = Array.from(document.querySelectorAll("#panel-atlas > *"));
		expect(sections.map((section) => section.id)).toEqual([
			"atlas-state",
			"atlas-map",
			"atlas-docs",
			"doc-view",
		]);
		button("#atlas-map button:last-child").click();
		button("#atlas-map button:nth-child(2)").click();
		button("#atlas-docs button").click();
		worlds.value = "other";
		worlds.dispatchEvent(new page.Event("change"));
		await vi.waitFor(() => expect(document.querySelector(".mapwrap img")?.getAttribute("alt")).toBe("北线"));
		expect(overviewRequests).toEqual(["world", "other"]);
		for (const section of sections) expect(document.getElementById(section.id)).toBe(section);
		expect(document.querySelector<HTMLImageElement>(".mapwrap img")!.style.width).toBe("100%");
		expect(document.getElementById("doc-view")!.textContent).toBe("");
	});

	it("地图原地缩放和切图，保留焦点、典籍和指标，边界不重复写入", async () => {
		const { document, button } = await mountWorld();
		button('[data-tab="atlas"]').click();
		const wrap = document.querySelector<HTMLElement>(".mapwrap")!;
		const image = wrap.querySelector<HTMLImageElement>("img")!;
		const changes = new page.MutationObserver(() => {});
		changes.observe(image, { attributes: true, attributeFilter: ["style", "src"] });
		const writes = () => changes.takeRecords().map((record) => record.attributeName);
		const table = document.querySelector("table.metrics");
		const caption = document.querySelector("#atlas-map .hint")!;
		expect(caption.textContent).toBe("北线 · 元年");
		button("#atlas-docs button").click();
		await vi.waitFor(() => expect(document.querySelector("#doc-view .doc")?.textContent).toBe("a.md 正文"));
		const doc = document.querySelector("#doc-view .doc");
		const activate = (index: number) => {
			const control = button(`#atlas-map button:nth-child(${index})`);
			control.focus();
			control.click();
			expect(document.activeElement).toBe(control);
			expect(document.querySelector(".mapwrap img")).toBe(image);
			expect(document.querySelector("#doc-view .doc")).toBe(doc);
			expect(document.querySelector("table.metrics")).toBe(table);
		};
		activate(1);
		expect(writes()).toEqual([]);
		for (const expected of ["140%", "180%", "220%", "260%"]) {
			activate(2);
			expect(image.style.width).toBe(expected);
			expect(writes()).toEqual(["style"]);
		}
		activate(2);
		expect(writes()).toEqual([]);
		wrap.scrollLeft = 25;
		wrap.scrollTop = 15;
		activate(1);
		expect(image.style.width).toBe("220%");
		expect([wrap.scrollLeft, wrap.scrollTop]).toEqual([25, 15]);
		expect(writes()).toEqual(["style"]);
		activate(3);
		expect(writes().filter((name) => name === "src")).toHaveLength(1);
		changes.disconnect();
		expect(image.src).toContain("path=south.png&t=test");
		expect(image.alt).toBe("南线");
		expect(caption.textContent).toBe("南线");
		expect(image.style.width).toBe("100%");
		expect([wrap.scrollLeft, wrap.scrollTop]).toEqual([0, 0]);
		activate(3);
		expect(image.alt).toBe("北线");
		expect(caption.textContent).toBe("北线 · 元年");
	});

	it("指标表具备列标题和逐行指标名，典籍按钮互斥展开并可收起", async () => {
		const { document, button } = await mountWorld();
		button('[data-tab="atlas"]').click();
		const cells = (selector: string) =>
			Array.from(document.querySelectorAll(`table.metrics ${selector}`), (cell) => cell.textContent);
		expect(cells('thead th[scope="col"]')).toEqual(["指标", "数值"]);
		expect(cells('tbody tr th[scope="row"]')).toEqual(["军力", "港口"]);
		expect(cells("tbody tr td")).toEqual(["10万", "2"]);
		const docs = Array.from(document.querySelectorAll<HTMLButtonElement>("#atlas-docs button"));
		const expanded = () => docs.map((doc) => doc.getAttribute("aria-expanded"));
		expect(docs.map((doc) => doc.getAttribute("aria-controls"))).toEqual(["doc-view", "doc-view"]);
		expect(expanded()).toEqual(["false", "false"]);
		docs[0]!.click();
		expect(expanded()).toEqual(["true", "false"]);
		docs[1]!.click();
		expect(expanded()).toEqual(["false", "true"]);
		await vi.waitFor(() => expect(document.querySelector("#doc-view .doc")?.textContent).toBe("b.md 正文"));
		docs[1]!.click();
		expect(expanded()).toEqual(["false", "false"]);
		expect(document.getElementById("doc-view")!.textContent).toBe("");
	});

	it("表单标签、页签关联和键盘循环导航保持同步", async () => {
		const { document } = await mountWorld();
		for (const id of ["token-input", "composer-input"]) {
			expect(document.getElementById(id)).not.toBeNull();
			expect(document.querySelector(`label[for="${id}"]`)?.textContent.trim()).toBeTruthy();
		}
		expect(document.getElementById("world-select")!.getAttribute("aria-label")).toBe("切换文游世界");
		expect(document.getElementById("chat-session")!.getAttribute("aria-label")).toBe("切换会话");
		const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('nav.tabs [role="tab"]'));
		expect(tabs).toHaveLength(4);
		const check = (selected: number) => {
			tabs.forEach((tab, index) => {
				const panel = document.querySelector<HTMLElement>(`#panel-${tab.getAttribute("data-tab")}`)!;
				expect(tab.id).toBeTruthy();
				expect(tab.getAttribute("aria-controls")).toBe(panel.id);
				expect(tab.querySelector(".glyph")!.getAttribute("aria-hidden")).toBe("true");
				expect(panel.getAttribute("role")).toBe("tabpanel");
				expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
				expect(tab.getAttribute("aria-selected")).toBe(String(index === selected));
				expect(tab.tabIndex).toBe(index === selected ? 0 : -1);
				expect(panel.hidden).toBe(index !== selected);
			});
		};
		check(0);
		tabs[1]!.click();
		check(1);
		tabs[1]!.focus();
		const press = (key: string, selected: number) => {
			const event = new page.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
			document.activeElement!.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(true);
			expect(document.activeElement).toBe(tabs[selected]);
			check(selected);
		};
		press("ArrowRight", 2);
		press("Home", 0);
		press("ArrowLeft", 3);
		press("ArrowRight", 0);
		press("End", 3);
		await vi.waitFor(() =>
			expect(document.getElementById("chat-permissions")?.textContent).toContain("审批 2"),
		);
	});

	it.each([true, false])("原话抽屉聚焦、关闭与焦点归还（原生支持：%s）", async (native) => {
		const { document, button } = await mountWorld();
		const drawer = document.querySelector<HTMLDialogElement>("dialog#drawer")!;
		expect(drawer?.getAttribute("aria-label")).toBe("原话上下文");
		expect(document.getElementById("scrim")).toBeNull();
		const show = native ? vi.spyOn(drawer, "showModal") : null;
		if (!native)
			Object.defineProperties(drawer, { showModal: { value: undefined }, close: { value: undefined } });
		const trigger = button("#panel-briefing .src");
		const close = button("#drawer-close");
		trigger.focus();
		for (const action of ["button", "Escape", "cancel", "backdrop"]) {
			trigger.click();
			expect(drawer.hasAttribute("open")).toBe(true);
			expect(document.activeElement).toBe(close);
			if (!native) {
				const tab = new page.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
				close.dispatchEvent(tab);
				expect(tab.defaultPrevented).toBe(true);
			}
			if (action === "button") {
				await vi.waitFor(() => expect(drawer.querySelector(".msg")?.textContent).toContain("原话"));
				drawer.querySelector<HTMLElement>(".msg")!.click();
				expect(drawer.hasAttribute("open")).toBe(true);
				close.click();
			} else if (action === "Escape") {
				close.dispatchEvent(new page.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			} else if (action === "cancel") {
				drawer.dispatchEvent(new page.Event("cancel", { cancelable: true }));
			} else {
				drawer.dispatchEvent(new page.MouseEvent("click", { clientY: 1 }));
			}
			expect(drawer.hasAttribute("open")).toBe(false);
			expect(document.activeElement).toBe(trigger);
		}
		if (show) expect(show).toHaveBeenCalledTimes(4);
	});

	it("交错的 SSE 增量只改对应正文，连续快照也保留输入框、焦点、选区和草稿", async () => {
		const ui = mountPage();
		await ui.chat();
		const input = ui.input();
		expect(input.closest("[hidden]")).toBeNull();
		const draft = " 还没写完\n第二行 ";
		input.focus();
		ui.type(draft);
		input.setSelectionRange(2, 5);
		const cards = ui.document.querySelectorAll("#chat-messages section");
		expect(cards).toHaveLength(2);
		const first = cards[0]!;
		const second = cards[1]!;
		const otherHead = second.querySelector("h2")!;
		const approval = ui.document.querySelector("#chat-permissions button")!;
		const checkDraft = () => {
			expect(ui.input()).toBe(input);
			expect(input.isConnected).toBe(true);
			expect(ui.document.activeElement).toBe(input);
			expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
			expect(input.value).toBe(draft);
		};
		ui.delta("a", "第一段");
		expect(first.textContent).toContain("第一段");
		expect(second.textContent).not.toContain("第一段");
		expect(second.querySelector("h2")).toBe(otherHead);
		checkDraft();
		ui.delta("b", "其他会话回复");
		ui.delta("a", "第二段");
		expect(second.textContent).toContain("其他会话回复");
		expect(first.textContent).toContain("第一段第二段");
		expect(ui.document.querySelector("#chat-permissions button")).toBe(approval);
		checkDraft();
		for (const event of ["view", "list", "perm", "perm_resolved"]) {
			await ui.refresh(event);
			checkDraft();
		}
		expect(first.textContent).toContain("进度 5");
		ui.delta("b", "追加");
		expect(second.textContent).toContain("其他会话回复追加");
		checkDraft();
	});

	it("会话各自恢复草稿，远程控制关闭后隐藏控件，恢复时复用同一输入框", async () => {
		const ui = mountPage();
		await ui.chat();
		const input = ui.input();
		ui.type("甲草稿");
		ui.switchTo("b");
		expect(input.value).toBe("");
		ui.type("乙草稿");
		ui.switchTo("a");
		expect(input.value).toBe("甲草稿");
		ui.snapshot.remoteControl = false;
		await ui.refresh("view");
		expect(ui.button("#composer-send").disabled).toBe(true);
		expect(input.closest("[hidden]")).not.toBeNull();
		ui.snapshot.remoteControl = true;
		await ui.refresh("view");
		expect(ui.input()).toBe(input);
		expect(input.closest("[hidden]")).toBeNull();
		expect(input.value).toBe("甲草稿");
		ui.switchTo("b");
		expect(input.value).toBe("乙草稿");
	});

	it("慢请求返回时保留同会话输入的新草稿，包括只改了空白的情况", async () => {
		const ui = mountPage();
		await ui.chat();
		ui.type(" 原文 ");
		ui.button("#composer-send").click();
		expect(ui.prompt).toHaveBeenCalledExactlyOnceWith("/api/sessions/a/prompt", { text: "原文" });
		ui.type("原文");
		await ui.completeSend();
		expect(ui.input().value).toBe("原文");
		ui.switchTo("b");
		ui.switchTo("a");
		expect(ui.input().value).toBe("原文");
		ui.button("#composer-send").click();
		await ui.completeSend();
		expect(ui.input().value).toBe("");
	});

	it("发送中切换会话，相同内容也只清除已发会话的草稿", async () => {
		const ui = mountPage();
		await ui.chat();
		ui.type("相同的文字");
		ui.button("#composer-send").click();
		ui.switchTo("b");
		ui.type("相同的文字");
		await ui.completeSend();
		expect(ui.input().value).toBe("相同的文字");
		ui.switchTo("a");
		expect(ui.input().value).toBe("");
	});

	it("筛选只更新台账条目和选中态，按钮焦点与国策节点保留", async () => {
		const ui = mountPage();
		ui.button('[data-tab="ledger"]').click();
		const ledger = ui.document.querySelector("#panel-ledger")!;
		await vi.waitFor(() => expect(ledger.textContent).toContain("签订条约"), { interval: 5 });
		const policy = ledger.querySelector(".policy")!;
		const filter = ui.button('#ledger-filters button[value="settlement"]');
		filter.focus();
		filter.click();
		expect(ledger.textContent).toContain("税收结算");
		expect(ledger.textContent).not.toContain("签订条约");
		expect(ledger.querySelector("button.primary")).toBe(filter);
		expect(filter.getAttribute("aria-pressed")).toBe("true");
		expect(ui.document.activeElement).toBe(filter);
		expect(policy.isConnected).toBe(true);
	});

	it.each([
		["light", "#ffffff", "#8a5a12"],
		["dark", "#14161a", "#f0c060"],
	])("%s 模式下主按钮前景和背景配色正确", async (scheme, foreground, background) => {
		const ui = mountPage(scheme);
		await ui.chat();
		const style = page.getComputedStyle(ui.button("#composer-send"));
		expect(style.color).toBe(foreground);
		expect(style.backgroundColor).toBe(background);
	});

	it("独立窗口允许横竖屏", () => {
		const manifest = JSON.parse(renderMobileManifest());
		expect(manifest.display).toBe("standalone");
		expect([undefined, "any"]).toContain(manifest.orientation);
	});

	it("发送中阻止同会话连点重复提交，切换到其他会话仍可发送，完成后恢复按钮", async () => {
		const ui = mountPage();
		await ui.chat();
		ui.type("待发消息");
		ui.button("#composer-send").click();
		expect(ui.button("#composer-send").disabled).toBe(true);
		ui.button("#composer-send").click();
		expect(ui.prompt).toHaveBeenCalledTimes(1);

		ui.switchTo("b");
		expect(ui.button("#composer-send").disabled).toBe(false);
		ui.switchTo("a");
		expect(ui.button("#composer-send").disabled).toBe(true);

		await ui.completeSend();
		expect(ui.button("#composer-send").disabled).toBe(false);
	});
});
