// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";
import { useWenyouCanvasStore, WENYOU_CANVAS_MAX_WIDTH } from "./wenyou-canvas";

const api = vi.hoisted(() => ({
	wenyouPullQq: vi.fn(),
	wenyouGetOverview: vi.fn(),
}));
vi.mock("../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("./toasts", () => ({ pushExtensionToast: vi.fn() }));

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	localStorage.removeItem("wenyou.canvas.width");
	useWenyouCanvasStore.setState(useWenyouCanvasStore.getInitialState());
});

it("本地拉摘要，SSH 旧运行时只收到 cwd", async () => {
	const local = "/mock/world";
	const remote = environmentEntityKey({ kind: "ssh", connectionId: "team", environmentId: "host" }, local);
	for (const cwd of [local, remote]) {
		useWenyouCanvasStore.setState({ cwd });
		api.wenyouPullQq.mockResolvedValueOnce({ cursors: [], newlyIngested: 0, skippedDuplicates: 0 });
		api.wenyouGetOverview.mockResolvedValueOnce({ cwd, briefings: [], policies: [], maps: [] });
		await useWenyouCanvasStore.getState().pullQqIncremental();
	}
	expect(api.wenyouPullQq.mock.calls).toStrictEqual([
		[{ cwd: local, includeMessages: false }],
		[{ cwd: remote }],
	]);
});

it("拖动一帧只发布最后一次宽度，松手立即提交并取消待执行帧", () => {
	const schedule = vi.fn((_callback: FrameRequestCallback) => 7);
	const cancel = vi.fn();
	vi.stubGlobal("requestAnimationFrame", schedule);
	vi.stubGlobal("cancelAnimationFrame", cancel);
	const changes: number[] = [];
	const unsubscribe = useWenyouCanvasStore.subscribe((state) => changes.push(state.width));
	try {
		const { previewWidth, commitWidth } = useWenyouCanvasStore.getState();
		previewWidth(619);
		previewWidth(650.6);
		expect(schedule).toHaveBeenCalledTimes(1);
		expect(changes).toEqual([]);
		schedule.mock.calls[0]?.[0](0);
		expect(changes).toEqual([651]);
		previewWidth(720);
		previewWidth(2000);
		commitWidth();
		expect(cancel).toHaveBeenCalledWith(7);
		expect(changes).toEqual([651, WENYOU_CANVAS_MAX_WIDTH]);
		expect(localStorage.getItem("wenyou.canvas.width")).toBe(String(WENYOU_CANVAS_MAX_WIDTH));
	} finally {
		unsubscribe();
	}
});

it("画布只拉摘要，按所有群的游标合计待汇报数", async () => {
	const cwd = "/mock/world";
	useWenyouCanvasStore.setState({ cwd });
	api.wenyouPullQq.mockResolvedValueOnce({
		newlyIngested: 3,
		skippedDuplicates: 2,
		totalEvidenceCount: 11,
		unreportedMessages: [],
		cursors: [{ unreportedCount: 5 }, { unreportedCount: 3 }],
	});
	api.wenyouGetOverview.mockResolvedValueOnce({ cwd, briefings: [], policies: [], maps: [] });
	await useWenyouCanvasStore.getState().pullQqIncremental("g1");
	expect(api.wenyouPullQq).toHaveBeenCalledExactlyOnceWith({ cwd, groupId: "g1", includeMessages: false });
	expect(useWenyouCanvasStore.getState().lastPullSummary).toMatchObject({
		newlyIngested: 3,
		skippedDuplicates: 2,
		unreportedCount: 8,
	});
});
