// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LazyPanel, LazyPanelErrorBoundary } from "./LazyPanelErrorBoundary";

it("懒加载失败只替换当前面板，重试重新加载，关闭交给宿主处理", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	const root = createRoot(container, { onCaughtError: () => {} });
	const dismiss = vi.fn();
	const load = vi.fn(async () => ({ default: () => <p>已打开档案</p> }));
	load.mockRejectedValueOnce(new Error("chunk unavailable"));
	const render = (key: string) =>
		root.render(
			<>
				<input defaultValue="未发送草稿" />
				<LazyPanelErrorBoundary key={key} onDismiss={dismiss}>
					<LazyPanel load={load} panelProps={{}} />
				</LazyPanelErrorBoundary>
			</>,
		);
	const click = (label: string) => {
		const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
		button!.click();
	};
	try {
		await act(async () => render("first"));
		const draft = container.querySelector("input")!;
		expect(draft.value).toBe("未发送草稿");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("暂时无法打开");
		expect(container.textContent).not.toContain("chunk unavailable");
		await act(async () => click("重试"));
		expect(load).toHaveBeenCalledTimes(2);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(container.textContent).toContain("已打开档案");
		expect(container.querySelector("input")).toBe(draft);
		load.mockRejectedValueOnce(new Error("offline"));
		await act(async () => render("second"));
		await act(async () => click("关闭"));
		expect(dismiss).toHaveBeenCalledOnce();
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
