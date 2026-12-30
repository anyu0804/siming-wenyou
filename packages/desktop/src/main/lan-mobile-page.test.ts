// @vitest-environment node
import {
	type EventTarget,
	type HTMLButtonElement,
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
	const prompt = vi.fn((_path: string, _body: unknown) =>
		new Promise<void>((resolve) => {
			finishPrompt = resolve;
		}),
	);
	const sessions = [{ sessionId: "a", name: "甲" }, { sessionId: "b", name: "乙" }];
	const snapshot = { remoteControl: true, list: sessions };
	const json = (value: unknown) => new page.Response(JSON.stringify(value));
	page.fetch = async (url, options) => {
		const path = new URL(String(url), page.location.href).pathname;
		switch (path) {
			case "/api/wenyou/worlds":
				return json({ worlds: [{ worldKey: "world", worldTitle: "测试" }] });
			case "/api/wenyou/overview":
				return json({
					rollingLedger: [
						{ category: "settlement", summary: "税收结算" },
						{ category: "treaty", summary: "签订条约" },
					],
					policies: [{ serialNo: "1", title: "国策", content: "正文" }],
				});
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
		await vi.waitFor(() => {
			expect(document.querySelector("#chat-permissions")?.textContent).toContain("审批 " + expected);
		}, { interval: 5 });
	};
	return {
		document, button, input, select, prompt, snapshot,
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

describe("手机伴侣页", () => {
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
