// @vitest-environment happy-dom
import type {
	CampaignNtqqGroupBinding,
	PiApi,
	ModelPrefs,
	NtqqGroupSummary,
	NtqqStatusSnapshot,
	NtqqSyncCampaignResult,
	WenyouPullQqResult,
	WenyouWorkspaceOverview,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WenyouBootstrapDigestResult, WenyouLocalWorldStats } from "./world-bootstrap";

const piMocks = vi.hoisted(() => ({
	wenyouOpenDemoCampaign: vi.fn<() => Promise<string>>(),
	wenyouGetDefaultWorldsDir: vi.fn<() => Promise<string>>(),
	wenyouCreateWorldDir:
		vi.fn<
			(args: { worldTitle?: string; parentDir?: string }) => Promise<{ cwd: string; worldTitle: string }>
		>(),
	wenyouNtqqGetStatus: vi.fn<() => Promise<NtqqStatusSnapshot>>(),
	wenyouNtqqListGroups: vi.fn<() => Promise<{ groups: NtqqGroupSummary[]; elapsedMs: number }>>(),
	wenyouNtqqGetCampaignBindings: vi.fn<(args: { cwd: string }) => Promise<CampaignNtqqGroupBinding[]>>(),
	wenyouNtqqSaveCampaignBindings:
		vi.fn<
			(args: { cwd: string; bindings: CampaignNtqqGroupBinding[] }) => Promise<CampaignNtqqGroupBinding[]>
		>(),
	wenyouNtqqSyncCampaign:
		vi.fn<
			(args: {
				cwd: string;
				groupId?: string;
				limit?: number;
				force?: boolean;
				since?: string;
			}) => Promise<NtqqSyncCampaignResult>
		>(),
	wenyouPickChatExport: vi.fn<PiApi["wenyouPickChatExport"]>(),
	wenyouStageChatExport: vi.fn<(args: { cwd: string; id: string }) => Promise<void>>(),
	pickDirectory: vi.fn<() => Promise<string | null>>(),
}));

const execMocks = vi.hoisted(() => ({
	wenyouInitCampaign:
		vi.fn<
			(args: { cwd: string; worldTitle?: string; currentEra?: string }) => Promise<WenyouWorkspaceOverview>
		>(),
	wenyouGetOverview: vi.fn<(args: { cwd: string }) => Promise<WenyouWorkspaceOverview>>(),
	wenyouPullQq:
		vi.fn<
			(args: {
				cwd: string;
				groupId?: string;
				since?: string;
				until?: string;
				skipNtqq?: boolean;
			}) => Promise<WenyouPullQqResult>
		>(),
	wenyouGetLocalStats:
		vi.fn<(args: { cwd: string; since?: string; until?: string }) => Promise<WenyouLocalWorldStats>>(),
	wenyouBuildBootstrapDigest:
		vi.fn<
			(args: {
				cwd: string;
				mode?: "light" | "heavy";
				since?: string;
				until?: string;
				maxChars?: number;
			}) => Promise<WenyouBootstrapDigestResult>
		>(),
	wenyouPreviewDigest:
		vi.fn<
			(args: {
				cwd: string;
				mode?: "light" | "heavy";
				since?: string;
				until?: string;
				maxChars?: number;
			}) => Promise<WenyouBootstrapDigestResult>
		>(),
	getModelPrefs: vi.fn<() => Promise<ModelPrefs>>(),
	ensureProjectTrust: vi.fn<() => Promise<void>>(),
	prompt: vi.fn<(args: { sessionId: string; text: string }) => Promise<void>>(),
}));

const projectsMocks = vi.hoisted(() => ({
	addKnownProject: vi.fn<(cwd: string) => void>(),
}));

const sessionsState = vi.hoisted(() => ({
	activeSessionId: null as string | null,
	sessions: [] as Array<{ sessionId: string; cwd: string | null }>,
	newSessionDraft: {
		cwd: null as string | null,
		environment: { kind: "local" as const },
		model: { provider: "deepseek", modelId: "deepseek-chat" } as { provider: string; modelId: string } | null,
	},
	models: [{ provider: "deepseek", modelId: "deepseek-chat", authed: true }],
	activateNewSessionDraftForCwd: vi.fn<(cwd: string) => void>(),
	createSession: vi.fn<() => Promise<string | null>>(),
}));

const transcriptMocks = vi.hoisted(() => ({
	markAgentActive: vi.fn(),
	appendOptimisticUser: vi.fn(() => "opt-1"),
	removeOptimisticUser: vi.fn(),
}));

const draftMocks = vi.hoisted(() => ({
	updateDraft: vi.fn(),
}));

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("../../api", () => ({
	getPi: () => piMocks,
}));

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => execMocks,
}));

vi.mock("../../stores/projects", () => ({
	useProjectsStore: {
		getState: () => projectsMocks,
	},
}));

vi.mock("../../stores/sessions", () => ({
	useSessionsStore: {
		getState: () => sessionsState,
	},
}));

vi.mock("../../stores/transcript", () => ({
	useTranscriptStore: {
		getState: () => transcriptMocks,
	},
}));

vi.mock("../../stores/drafts", () => ({
	COMPOSER_FOCUS_EVENT: "pi:composer-focus",
	newSessionDraftKey: (_env: unknown, cwd: string | null) => `draft:${cwd ?? ""}`,
	withDraftText: (entry: unknown, text: string) => ({ ...(entry as object), text }),
	useDraftStore: {
		getState: () => draftMocks,
	},
}));

vi.mock("../../stores/toasts", () => ({
	pushExtensionToast: toastMock,
}));

import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { CreateWorldDialog } from "./CreateWorldDialog";
import { NtqqGroupBindDialog } from "./NtqqGroupBindDialog";
import {
	bootstrapCampaignWorld,
	buildWorldBootstrapPrompt,
	openDemoCampaign,
	resolveDateFilterSince,
} from "./world-bootstrap";

function makeSnapshot(ready: boolean, overrides?: Partial<NtqqStatusSnapshot["status"]>): NtqqStatusSnapshot {
	return {
		config: { qqUin: ready ? "10001" : null, dbDir: null, keyMapPath: null, pythonPath: null },
		status: {
			platformSupported: true,
			qqUin: ready ? "10001" : null,
			resolvedDbDir: ready ? "C:\\mock\\nt_db" : null,
			dbDirAutoDetected: ready,
			msgDbExists: ready,
			groupDbExists: ready,
			walSizeBytes: 0,
			resolvedKeyMapPath: ready ? "C:\\mock\\key_map.json" : null,
			keyMapExists: ready,
			canExtractKey: true,
			pythonPath: "python",
			pythonVersion: "3.13.9",
			assetsDir: "C:\\mock\\ntqq-vfs",
			assetsReady: true,
			ready,
			missingReasons: ready ? [] : ["尚未配置 QQ 号"],
			...overrides,
		},
	};
}

function makeOverview(cwd: string, worldTitle: string): WenyouWorkspaceOverview {
	return {
		cwd,
		initialized: true,
		worldId: "world-1",
		worldTitle,
		currentEra: "起始建档",
		cursors: [],
		totalEvidenceCount: 0,
		unreportedCount: 0,
		briefings: [],
		rollingLedger: [],
		policies: [],
		maps: [],
		canonDocs: [],
	};
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	sessionsState.activeSessionId = null;
	sessionsState.newSessionDraft = {
		cwd: null,
		environment: { kind: "local" },
		model: { provider: "deepseek", modelId: "deepseek-chat" },
	};
	sessionsState.models = [{ provider: "deepseek", modelId: "deepseek-chat", authed: true }];
	sessionsState.activateNewSessionDraftForCwd.mockImplementation((cwd: string) => {
		sessionsState.newSessionDraft.cwd = cwd;
	});
	sessionsState.sessions = [];
	sessionsState.createSession.mockImplementation(async () => {
		const sessionId = "sess-new-world-1";
		sessionsState.activeSessionId = sessionId;
		sessionsState.sessions = [{ sessionId, cwd: sessionsState.newSessionDraft.cwd }];
		return sessionId;
	});

	piMocks.wenyouGetDefaultWorldsDir.mockResolvedValue("C:\\mock\\.wenyou-pro\\worlds");
	piMocks.wenyouCreateWorldDir.mockImplementation(async ({ worldTitle }) => ({
		cwd: `C:\\mock\\.wenyou-pro\\worlds\\${worldTitle || "新世界"}`,
		worldTitle: worldTitle || "新世界",
	}));
	piMocks.wenyouNtqqGetStatus.mockResolvedValue(makeSnapshot(true));
	piMocks.wenyouNtqqListGroups.mockResolvedValue({
		groups: [
			{ groupId: "100000001", groupName: "示例推演主群" },
			{ groupId: "100000002", groupName: "示例内阁" },
		],
		elapsedMs: 12,
	});
	piMocks.wenyouNtqqSaveCampaignBindings.mockImplementation(async ({ bindings }) => bindings);
	piMocks.wenyouNtqqSyncCampaign.mockResolvedValue({
		cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
		newlyIngested: 42,
		skippedDuplicates: 0,
		totalEvidenceCount: 42,
		unreportedCount: 42,
		elapsedMs: 85,
		backend: "vfs",
		pagesDecrypted: 4,
		pagesFromWal: 1,
		groups: [],
	});

	execMocks.ensureProjectTrust.mockResolvedValue(undefined);
	execMocks.wenyouInitCampaign.mockImplementation(async ({ cwd, worldTitle }) =>
		makeOverview(cwd, worldTitle ?? "新建文游世界"),
	);
	execMocks.wenyouGetOverview.mockImplementation(async ({ cwd }) => makeOverview(cwd, "示例推演主群"));
	execMocks.wenyouPullQq.mockImplementation(async ({ cwd }) => ({
		cwd,
		newlyIngested: 0,
		skippedDuplicates: 42,
		totalEvidenceCount: 42,
		unreportedMessages: [],
		cursors: [],
	}));
	execMocks.wenyouGetLocalStats.mockImplementation(async ({ cwd }) => ({
		cwd,
		totalEvidenceCount: 42,
		meaningfulEvidenceCount: 28,
		groups: [
			{
				groupId: "100000001",
				groupName: "示例推演主群",
				role: "main",
				totalCount: 42,
				meaningfulCount: 28,
				earliestTimestamp: "2026-04-01T10:00:00Z",
				latestTimestamp: "2026-04-10T12:00:00Z",
			},
		],
		topSpeakers: [],
		topBulletins: [],
		updatedAt: "2026-04-10T12:00:00Z",
	}));
	execMocks.wenyouBuildBootstrapDigest.mockImplementation(async ({ mode, since }) => ({
		mode: mode ?? "light",
		...(since ? { since } : {}),
		rawMessageCount: 42,
		keptUnitCount: 24,
		noiseFilteredCount: 18,
		digestChars: 3200,
		estimatedTokensDs: 2100,
		estimatedTokensOai: 4100,
		groupWatermarks: [],
		digestId: "dg-20260410-01",
		digestText: "[100000001-aaaa1111] 裁判：第一回合开局，示例政权据守关中。",
	}));
	execMocks.prompt.mockResolvedValue(undefined);

	useLocalSettingsStore.setState({
		modelPrefs: { hiddenModels: {}, subagentModels: {} },
	});
	useWenyouCanvasStore.setState({
		open: false,
		createWorldDialogOpen: true,
		searchModeOpen: false,
		searchInitialQuery: "",
		cwd: null,
		overview: null,
		activeTab: "briefing",
	});
	useUiPreferencesStore.setState({
		onboardingCompleted: true,
		onboardingForceOpen: false,
		onboardingInitialStep: 1,
	});

	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function goToSettings() {
	const next = [...document.querySelectorAll("button")].find((b) => b.textContent === "下一步");
	expect(next).toBeDefined();
	await act(async () => next!.click());
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("上一步");
}

function sourceButton(name: string) {
	return [...document.querySelectorAll<HTMLButtonElement>('[aria-label="开局方式"] button')].find(
		(button) => button.textContent?.trim() === name,
	)!;
}

async function selectOption(label: string, option: string) {
	const trigger = document.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label*="${label}"]`);
	expect(trigger).not.toBeNull();
	await act(async () => trigger!.click());
	const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
		(b) => b.textContent?.trim() === option,
	);
	expect(choice).toBeDefined();
	await act(async () => choice!.click());
}

describe("CreateWorldDialog", () => {
	it("示例直接打开本地副本，不初始化、不采群、不发起模型请求", async () => {
		const cwd = "/mock/示例";
		piMocks.wenyouOpenDemoCampaign.mockResolvedValue(cwd);
		sessionsState.newSessionDraft.model = null;
		sessionsState.models = [];
		await Promise.all([openDemoCampaign(), openDemoCampaign()]);
		expect(piMocks.wenyouOpenDemoCampaign).toHaveBeenCalledOnce();
		expect(sessionsState.activateNewSessionDraftForCwd).toHaveBeenCalledWith(cwd, { kind: "local" });
		expect(projectsMocks.addKnownProject).toHaveBeenCalledWith(cwd);
		expect(useWenyouCanvasStore.getState()).toMatchObject({ open: true, activeTab: "briefing", cwd });
		expect(execMocks.wenyouInitCampaign).not.toHaveBeenCalled();
		expect(execMocks.wenyouPullQq).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(useUiPreferencesStore.getState().onboardingForceOpen).toBe(false);
	});

	it("改选群聊时世界名跟随当前选择，移除原主群后不带入旧名字", async () => {
		await act(async () => root.render(<CreateWorldDialog />));
		const [first, second] = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
		const name = document.querySelector<HTMLInputElement>('input[placeholder*="留空则自动使用主群名"]')!;
		await act(async () => first!.click());
		await act(async () => second!.click());
		await act(async () => first!.click());
		expect(name.value).toBe("示例内阁");
		await act(async () => second!.click());
		expect(name.value).toBe("");
	});

	it("上一步保留手工填写内容，另选空白开局不夹带原来勾选的群", async () => {
		await act(async () => root.render(<CreateWorldDialog />));
		const button = (s: string) =>
			[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === s)!;
		const input = () =>
			document.querySelector<HTMLInputElement>('input[placeholder*="留空则自动使用主群名"]')!;
		await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
		await act(async () => setInputValue(input(), "北廷"));
		await goToSettings();
		expect(piMocks.wenyouCreateWorldDir).not.toHaveBeenCalled();
		await act(async () => button("上一步").click());
		expect(input().value).toBe("北廷");
		await act(async () => button("空白").click());
		await goToSettings();
		await act(async () => button("创建空白世界").click());
		expect(piMocks.wenyouCreateWorldDir).toHaveBeenCalledWith({ worldTitle: "北廷" });
		expect(piMocks.wenyouNtqqSaveCampaignBindings).not.toHaveBeenCalled();
		expect(execMocks.wenyouPullQq).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
	});

	it("QQ 状态读取失败时可直接导入文件，展开和收起手机迁移指引不改变开局方式", async () => {
		piMocks.wenyouNtqqGetStatus.mockRejectedValueOnce(new Error("QQ 不可用"));
		await act(async () => root.render(<CreateWorldDialog />));
		const guide = [...document.querySelectorAll("button")].find((b) => b.textContent === "记录只在手机上？")!;
		expect(guide.getAttribute("aria-expanded")).toBe("false");
		expect(guide.querySelector("svg")).not.toBeNull();
		await act(async () => guide.click());
		expect(guide.getAttribute("aria-expanded")).toBe("true");
		expect(document.body.textContent).toContain("搜一条手机上的旧消息");
		expect(sourceButton("导入文件").getAttribute("aria-pressed")).toBe("true");
		expect(document.querySelector('[aria-label="选择聊天记录文件"]')).not.toBeNull();
		await act(async () => guide.click());
		expect(guide.getAttribute("aria-expanded")).toBe("false");
		expect(document.body.textContent).not.toContain("搜一条手机上的旧消息");
	});

	it("QQ 就绪迟到时保留手选，关掉重开后重新按就绪情况默认选项", async () => {
		let finish!: (snapshot: NtqqStatusSnapshot) => void;
		piMocks.wenyouNtqqGetStatus.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await act(async () => root.render(<CreateWorldDialog />));
		await act(async () => sourceButton("空白").click());
		await act(async () => finish(makeSnapshot(true)));
		expect(sourceButton("空白").getAttribute("aria-pressed")).toBe("true");
		await act(async () => useWenyouCanvasStore.getState().setCreateWorldDialogOpen(false));
		await act(async () => useWenyouCanvasStore.getState().setCreateWorldDialogOpen(true));
		expect(sourceButton("QQ 同步").getAttribute("aria-pressed")).toBe("true");
	});

	it("导入入口可展开手机备份指引，明确先在电脑 QQ 验证旧消息", async () => {
		await act(async () => root.render(<CreateWorldDialog />));
		const button = (label: string) =>
			[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
		const open = button("记录只在手机上？");
		expect(open.getAttribute("aria-expanded")).toBe("false");
		await act(async () => open.click());
		expect(open.getAttribute("aria-expanded")).toBe("true");
		expect(document.body.textContent).toContain("搜一条手机上的旧消息");
		expect(document.body.textContent).toContain("司命目前打不开 QQ 原生备份包");
		const refresh = button("电脑 QQ 能找到旧消息，刷新群列表");
		await act(async () => refresh.click());
		expect(piMocks.wenyouNtqqListGroups).toHaveBeenLastCalledWith({ force: true });
		await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
		await goToSettings();
		expect(document.body.textContent).toContain("创建并本地同步");
	});

	it("选择已导出文件可先预览，确认才导入，且不调用本机直读或模型", async () => {
		piMocks.wenyouPickChatExport.mockResolvedValueOnce({
			id: "fixture-ticket",
			name: "示例主群.txt",
			preview: "示例主持：第一回合开始。",
			totalCount: 1,
			messages: [{ sender: "示例主持", timestamp: "20:01:00", text: "第一回合开始。" }],
		});
		piMocks.wenyouStageChatExport.mockResolvedValueOnce(undefined);
		execMocks.wenyouPullQq.mockImplementationOnce(async ({ cwd }) => ({
			cwd,
			newlyIngested: 1,
			skippedDuplicates: 0,
			totalEvidenceCount: 1,
			unreportedMessages: [],
			cursors: [],
		}));
		await act(async () => root.render(<CreateWorldDialog />));
		const dialog = document.querySelector('[role="dialog"]')!;
		const button = (s: string) => [...dialog.querySelectorAll("button")].find((b) => b.textContent === s)!;
		await act(async () => button("导入文件").click());
		expect(button("下一步").disabled).toBe(true);
		await act(async () =>
			dialog.querySelector<HTMLButtonElement>('[aria-label="选择聊天记录文件"]')!.click(),
		);
		expect(dialog.textContent).toContain("共 1 条");
		expect(dialog.textContent).toContain("第一回合开始。");
		expect(piMocks.wenyouStageChatExport).not.toHaveBeenCalled();
		await goToSettings();
		await act(async () => button("创建并导入文件").click());
		expect(piMocks.wenyouStageChatExport).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\新世界",
			id: "fixture-ticket",
		});
		expect(execMocks.wenyouPullQq).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\新世界",
			skipNtqq: true,
		});
		expect(piMocks.wenyouNtqqSyncCampaign).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(toastMock).toHaveBeenCalledWith("info", expect.stringContaining("已从文件导入 1 条"), "司命");
	});

	it("拖入多个文件只展示解析到的消息，拦截窗口级附件处理，确认前不入库", async () => {
		const files = [new File(["a"], "主群.txt"), new File(["b"], "内阁.jsonl")];
		const messages = [
			{ sender: "甲", timestamp: "2026-06-16 20:00:00", text: "第一条消息" },
			{ sender: "乙", timestamp: "2026-06-16 20:01:00", text: "第二条消息" },
		];
		piMocks.wenyouPickChatExport.mockResolvedValueOnce({
			id: "dropped-files",
			name: "2 个聊天记录文件",
			preview: "raw preview",
			messages,
		});
		await act(async () => root.render(<CreateWorldDialog />));
		const dialog = document.querySelector('[role="dialog"]')!;
		const button = (label: string) =>
			[...dialog.querySelectorAll("button")].find((b) => b.textContent === label)!;
		await act(async () => button("导入文件").click());
		expect(dialog.textContent).not.toContain("64 MB");
		const composerDrop = vi.fn();
		window.addEventListener("drop", composerDrop);
		try {
			const drop = new Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(drop, "dataTransfer", { value: { files, types: ["Files"] } });
			await act(async () => {
				dialog.querySelector('[aria-label="选择聊天记录文件"]')!.dispatchEvent(drop);
			});
			expect(drop.defaultPrevented).toBe(true);
			expect(composerDrop).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener("drop", composerDrop);
		}
		expect(piMocks.wenyouPickChatExport).toHaveBeenCalledWith({ files });
		expect(dialog.textContent).toContain("预览 2 条");
		expect(dialog.textContent).toContain("第一条消息");
		expect(dialog.textContent).toContain("第二条消息");
		expect(dialog.textContent).not.toContain("raw preview");
		await goToSettings();
		expect(dialog.textContent).toContain("2 个聊天记录文件");
		expect(dialog.textContent).not.toContain("第一条消息");
		expect(piMocks.wenyouStageChatExport).not.toHaveBeenCalled();
		expect(piMocks.wenyouCreateWorldDir).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
	});

	it("等待文件导入时切走，仍报告结果且不抢回当前页面", async () => {
		piMocks.wenyouPickChatExport.mockResolvedValueOnce({
			id: "fixture-ticket",
			name: "示例主群.txt",
			preview: "示例主持：第一回合开始。",
		});
		piMocks.wenyouStageChatExport.mockImplementationOnce(async () => {
			sessionsState.newSessionDraft.cwd = "C:\\mock\\另一世界";
		});
		execMocks.wenyouPullQq.mockImplementationOnce(async ({ cwd }) => ({
			cwd,
			newlyIngested: 1,
			skippedDuplicates: 0,
			totalEvidenceCount: 1,
			unreportedMessages: [],
			cursors: [],
		}));
		await act(async () => root.render(<CreateWorldDialog />));
		const dialog = document.querySelector('[role="dialog"]')!;
		const button = (s: string) => [...dialog.querySelectorAll("button")].find((b) => b.textContent === s)!;
		await act(async () => button("导入文件").click());
		await act(async () =>
			dialog.querySelector<HTMLButtonElement>('[aria-label="选择聊天记录文件"]')!.click(),
		);
		await goToSettings();
		await act(async () => button("创建并导入文件").click());
		expect(toastMock).toHaveBeenCalledWith("info", expect.stringContaining("已从文件导入 1 条"), "司命");
		expect(sessionsState.newSessionDraft.cwd).toBe("C:\\mock\\另一世界");
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(false);
	});

	it("本机同步抛错时提示失败，不把已有记录或零条显示为同步成功", async () => {
		piMocks.wenyouNtqqSyncCampaign.mockRejectedValueOnce(new Error("请先登录电脑版 QQ"));
		await act(async () => root.render(<CreateWorldDialog />));
		const dialog = document.querySelector('[role="dialog"]')!;
		await act(async () => (dialog.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
		const button = (s: string) =>
			[...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes(s))!;
		await goToSettings();
		await act(async () => button("仅同步建库").click());
		await act(async () => button("创建并本地同步").click());
		expect(toastMock).toHaveBeenCalledWith("warning", expect.stringContaining("请先登录电脑版 QQ"), "司命");
		expect(toastMock).not.toHaveBeenCalledWith("info", expect.stringContaining("已同步"), "司命");
	});

	it("本机同步成功但没有新消息时，即使库中已有历史记录也报告无新增", async () => {
		piMocks.wenyouNtqqSyncCampaign.mockImplementationOnce(async ({ cwd }) => ({
			cwd,
			newlyIngested: 0,
			skippedDuplicates: 42,
			totalEvidenceCount: 42,
			unreportedCount: 0,
			elapsedMs: 20,
			backend: "vfs",
			pagesDecrypted: 0,
			pagesFromWal: 0,
			groups: [
				{
					groupId: "100000001",
					groupName: "示例推演主群",
					fetchedRows: 0,
					exportedMessages: 0,
					newlyIngested: 0,
					skippedDuplicates: 0,
					lastTs: 0,
					lastRowid: "0",
					truncated: false,
				},
			],
		}));
		await act(async () => root.render(<CreateWorldDialog />));
		const dialog = document.querySelector('[role="dialog"]')!;
		await act(async () => (dialog.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
		const button = (s: string) =>
			[...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes(s))!;
		await goToSettings();
		await act(async () => button("仅同步建库").click());
		await act(async () => button("创建并本地同步").click());
		expect(toastMock).toHaveBeenCalledWith("info", expect.stringContaining("没有新消息"), "司命");
		expect(toastMock).not.toHaveBeenCalledWith("warning", expect.any(String), "司命");
	});

	it("初始化目录时切走，继续完成原世界的群聊同步，但不抢回页面或自动发送", async () => {
		execMocks.wenyouInitCampaign.mockImplementationOnce(async ({ cwd }) => {
			sessionsState.newSessionDraft.cwd = "/mock/另一世界";
			return makeOverview(cwd, "初始世界");
		});
		const result = await bootstrapCampaignWorld({
			bindings: [{ groupId: "100000001", groupName: "初始世界", role: "main" }],
			ntqqReady: true,
		});
		expect(piMocks.wenyouNtqqSyncCampaign).toHaveBeenCalledWith({ cwd: result.cwd, limit: 500 });
		expect(sessionsState.activateNewSessionDraftForCwd).not.toHaveBeenCalled();
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(sessionsState.newSessionDraft.cwd).toBe("/mock/另一世界");
	});

	it("按日期建档的摘要生成失败时保留本地记录，不自动启动模型重新抓群", async () => {
		execMocks.wenyouBuildBootstrapDigest.mockRejectedValueOnce(new Error("写入摘要失败"));
		const result = await bootstrapCampaignWorld({
			bindings: [{ groupId: "100000001", role: "main" }],
			ntqqReady: true,
			since: "2026-04-01",
		});
		expect(result.agentTriggered).toBe("skipped");
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(toastMock).toHaveBeenCalledWith("warning", expect.stringContaining("写入摘要失败"), "司命");
	});

	it("等待建档摘要时切换世界，迟到的群聊不会写进新草稿或发给其他卷宗", async () => {
		const buildDigest = execMocks.wenyouBuildBootstrapDigest.getMockImplementation()!;
		execMocks.wenyouBuildBootstrapDigest.mockImplementationOnce(async (args) => {
			sessionsState.newSessionDraft.cwd = "/mock/另一世界";
			return buildDigest(args);
		});
		const result = await bootstrapCampaignWorld({
			bindings: [{ groupId: "100000001", groupName: "示例推演主群", role: "main" }],
			ntqqReady: true,
			bootstrapMode: "light",
		});
		expect(result.agentTriggered).toBe("skipped");
		expect(sessionsState.newSessionDraft.cwd).toBe("/mock/另一世界");
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(draftMocks.updateDraft).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
	});

	it("勾选本机主群自动回填世界名，默认轻量省流建档内联预提纯史料包并附 digestId", async () => {
		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("示例推演主群");

		// 勾选第一个群（应自动回填世界名并设为主群）
		const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		expect(checkbox).not.toBeNull();
		await act(async () => {
			checkbox?.click();
		});

		const titleInput = dialog?.querySelector<HTMLInputElement>('input[placeholder*="留空则自动使用主群名"]');
		expect(titleInput?.value).toBe("示例推演主群");
		await goToSettings();
		expect(dialog?.textContent).toContain("最多 20,000 条，不代表完整历史");
		expect(dialog?.textContent).toContain("500 条（快扫）");
		expect(dialog?.textContent).not.toContain("2,000 条（推荐）");

		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并省流建档",
		);
		expect(submitBtn).toBeDefined();

		await act(async () => {
			submitBtn?.click();
		});

		expect(piMocks.wenyouCreateWorldDir).toHaveBeenCalledWith({ worldTitle: "示例推演主群" });
		expect(execMocks.wenyouInitCampaign).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			worldTitle: "示例推演主群",
			currentEra: "起始建档",
		});
		expect(projectsMocks.addKnownProject).toHaveBeenCalledWith("C:\\mock\\.wenyou-pro\\worlds\\示例推演主群");
		expect(piMocks.wenyouNtqqSaveCampaignBindings).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			bindings: [{ groupId: "100000001", groupName: "示例推演主群", role: "main" }],
		});
		expect(piMocks.wenyouNtqqSyncCampaign).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			limit: 500,
		});
		expect(execMocks.wenyouPullQq).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			skipNtqq: true,
		});
		expect(execMocks.wenyouBuildBootstrapDigest).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			mode: "light",
		});
		expect(sessionsState.createSession).toHaveBeenCalledTimes(1);
		expect(execMocks.prompt).toHaveBeenCalledTimes(1);
		const sentPrompt = execMocks.prompt.mock.calls[0]?.[0]?.text ?? "";
		expect(sentPrompt).toContain("示例推演主群");
		expect(sentPrompt).toContain("100000001");
		expect(sentPrompt).toContain("dg-20260410-01");
		expect(sentPrompt).toContain("无需再重复调用 wenyou_pull_qq 循环拉取");
		expect(sentPrompt).toContain("wenyou_publish_briefing");
		expect(sentPrompt).toContain("绝不编造");
		expect(useWenyouCanvasStore.getState().createWorldDialogOpen).toBe(false);
		expect(useWenyouCanvasStore.getState().open).toBe(true);
	});

	it("支持自选开局日期与 0 Token 建库模式：透传 since、调用 wenyouGetLocalStats、直开右侧搜索且不调大模型", async () => {
		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		await act(async () => {
			checkbox?.click();
		});

		await goToSettings();
		// 点「自选开局日」并设置日期
		const customDateBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "自选开局日",
		);
		expect(customDateBtn).toBeDefined();
		await act(async () => {
			customDateBtn?.click();
		});

		const dateInput = dialog?.querySelector<HTMLInputElement>('input[type="date"]');
		expect(dateInput).not.toBeNull();
		await act(async () => {
			setInputValue(dateInput!, "2026-04-05");
		});
		expect(dialog?.textContent).toContain("2026-04-05");

		// 切到「仅同步建库」
		const zeroModeBtn = [...(dialog?.querySelectorAll('[role="radio"]') ?? [])].find((b) =>
			b.textContent?.includes("仅同步建库"),
		) as HTMLButtonElement | undefined;
		expect(zeroModeBtn).toBeDefined();
		await act(async () => {
			zeroModeBtn?.click();
		});

		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并本地同步",
		);
		expect(submitBtn).toBeDefined();
		await act(async () => {
			submitBtn?.click();
		});

		expect(piMocks.wenyouNtqqSyncCampaign).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			limit: 500,
			since: "2026-04-05",
		});
		expect(execMocks.wenyouPullQq).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			since: "2026-04-05",
			skipNtqq: true,
		});
		expect(execMocks.wenyouGetLocalStats).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			since: "2026-04-05",
		});
		expect(execMocks.wenyouBuildBootstrapDigest).not.toHaveBeenCalled();
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(useWenyouCanvasStore.getState().open).toBe(true);
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(true);
		expect(toastMock).toHaveBeenCalledWith("info", expect.stringContaining("已同步 42 条群聊"), "司命");
	});

	it("遵循设置中的默认 wenyouWeightMode=heavy 并在所选日期无有效消息时中止建会话避免空烧 Token", async () => {
		useLocalSettingsStore.setState({
			modelPrefs: {
				hiddenModels: {},
				subagentModels: {},
				wenyouWeightMode: "heavy",
			} as ModelPrefs,
		});
		execMocks.wenyouBuildBootstrapDigest.mockResolvedValueOnce({
			mode: "heavy",
			since: "2026-04-10",
			rawMessageCount: 0,
			keptUnitCount: 0,
			noiseFilteredCount: 0,
			digestChars: 0,
			estimatedTokensDs: 0,
			estimatedTokensOai: 0,
			groupWatermarks: [],
			digestId: null,
			digestText: "",
			emptyReason: "所选日期内暂无有效群聊消息",
		});

		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		await act(async () => {
			checkbox?.click();
		});

		await goToSettings();
		// 默认按钮应自动跟随设置中的 heavy 档位
		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并精读建档",
		);
		expect(submitBtn).toBeDefined();

		await act(async () => {
			submitBtn?.click();
		});

		expect(execMocks.wenyouBuildBootstrapDigest).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			mode: "heavy",
		});
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(toastMock).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("所选日期内暂无有效群聊消息"),
			"司命",
		);
		expect(useWenyouCanvasStore.getState().open).toBe(true);
	});

	it("未配置模型时不强发请求，回退写入输入框草稿并打开画布；支持未点添加直接提交手输群号", async () => {
		piMocks.wenyouNtqqGetStatus.mockResolvedValue(makeSnapshot(false));
		execMocks.wenyouBuildBootstrapDigest.mockResolvedValueOnce({
			mode: "light",
			rawMessageCount: 0,
			keptUnitCount: 0,
			noiseFilteredCount: 0,
			digestChars: 0,
			estimatedTokensDs: 0,
			estimatedTokensOai: 0,
			groupWatermarks: [],
			digestId: null,
			digestText: "",
			emptyReason: "当前暂无入库群聊消息",
		});
		sessionsState.newSessionDraft.model = null;
		sessionsState.models = [];

		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(sourceButton("导入文件").getAttribute("aria-pressed")).toBe("true");
		expect(dialog?.textContent).toContain("拖进聊天记录");
		await act(async () => sourceButton("QQ 同步").click());
		expect(dialog?.textContent).toContain("本机 QQ 只读抓取未就绪");

		// 先验证非法群号拦截
		const gidInput = dialog?.querySelector<HTMLInputElement>('input[placeholder*="输入 QQ 群号"]');
		expect(gidInput).not.toBeNull();
		await act(async () => {
			setInputValue(gidInput!, "abc");
		});
		const addBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "添加");
		await act(async () => {
			addBtn?.click();
		});
		expect(dialog?.textContent).toContain("5～15 位纯数字");

		// 输入合法群号但故意不点「添加」，直接点创建并省流建档
		await act(async () => {
			setInputValue(gidInput!, "100000003");
		});
		await goToSettings();
		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并省流建档",
		);
		expect(submitBtn).toBeDefined();
		await act(async () => {
			submitBtn?.click();
		});

		expect(piMocks.wenyouNtqqSaveCampaignBindings).toHaveBeenCalledWith({
			cwd: expect.any(String),
			bindings: [{ groupId: "100000003", groupName: "100000003", role: "main" }],
		});
		expect(piMocks.wenyouNtqqSyncCampaign).not.toHaveBeenCalled();
		expect(execMocks.wenyouPullQq).toHaveBeenCalledWith({
			cwd: expect.any(String),
			skipNtqq: true,
		});
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(draftMocks.updateDraft).toHaveBeenCalledTimes(1);
		expect(useUiPreferencesStore.getState().onboardingForceOpen).toBe(true);
		expect(useWenyouCanvasStore.getState().open).toBe(true);
	});

	it("buildWorldBootstrapPrompt 在无群绑定时明确要求保持世界空白且禁止编造模板，resolveDateFilterSince 正确按本地日期计算", () => {
		const text = buildWorldBootstrapPrompt({ worldTitle: "空白新局", bindings: [] });
		expect(text).toContain("空白新局");
		expect(text).toContain("不要编造任何预设剧情或架空模板");

		const now = new Date(2026, 3, 10, 14, 30, 0); // 2026-04-10
		expect(resolveDateFilterSince("all", "", now)).toBeUndefined();
		expect(resolveDateFilterSince("today", "", now)).toBe("2026-04-10");
		expect(resolveDateFilterSince("3d", "", now)).toBe("2026-04-08");
		expect(resolveDateFilterSince("7d", "", now)).toBe("2026-04-04");
		expect(resolveDateFilterSince("custom", "2026-03-20", now)).toBe("2026-03-20");
	});

	it("支持在新建世界弹窗中调高首轮单群拉取历史深度至 20,000 条", async () => {
		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		await act(async () => {
			checkbox?.click();
		});

		await goToSettings();
		await selectOption("首轮每群拉取历史条数", "20,000 条");

		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并省流建档",
		);
		await act(async () => {
			submitBtn?.click();
		});

		expect(piMocks.wenyouNtqqSyncCampaign).toHaveBeenCalledWith({
			cwd: "C:\\mock\\.wenyou-pro\\worlds\\示例推演主群",
			limit: 20000,
		});
	});

	it("macOS / Linux（platformSupported: false）展示离线导入指引并支持 0 Token 创建空白世界", async () => {
		piMocks.wenyouGetDefaultWorldsDir.mockResolvedValue("/Users/fixture-mac/.wenyou-pro/worlds");
		piMocks.wenyouCreateWorldDir.mockImplementation(async ({ worldTitle }) => ({
			cwd: `/Users/fixture-mac/.wenyou-pro/worlds/${worldTitle || "新世界"}`,
			worldTitle: worldTitle || "新世界",
		}));
		piMocks.wenyouNtqqGetStatus.mockResolvedValue(
			makeSnapshot(false, {
				platformSupported: false,
				canExtractKey: false,
				pythonPath: "/usr/bin/python3",
				pythonVersion: "3.12.4",
				pythonBundled: false,
				assetsDir: "/Applications/Siming.app/Contents/Resources/ntqq-vfs",
				missingReasons: ["当前系统暂不支持一键提取本机 QQ 密钥"],
			}),
		);

		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(sourceButton("导入文件").getAttribute("aria-pressed")).toBe("true");
		expect(dialog?.textContent).toContain("拖进聊天记录");
		await act(async () => sourceButton("QQ 同步").click());
		expect(dialog?.textContent).toContain("当前系统暂不支持一键直采本机 QQ");
		expect(dialog?.textContent).toContain(".txt");
		expect(dialog?.textContent).toContain(".json");
		expect(dialog?.textContent).not.toContain("00-群聊收集/");
		expect(dialog?.textContent).not.toContain("本机 QQ 只读抓取未就绪");
		expect(dialog?.textContent).not.toContain("去配置 QQ 号与密钥");
		expect(piMocks.wenyouNtqqListGroups).not.toHaveBeenCalled();

		const manualKeyBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "手动导入密钥",
		);
		expect(manualKeyBtn).toBeDefined();

		const titleInput = dialog?.querySelector<HTMLInputElement>('input[placeholder*="留空则自动使用主群名"]');
		expect(titleInput).not.toBeNull();
		await act(async () => {
			setInputValue(titleInput!, "岭南商路");
		});
		const button = (s: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === s)!;
		await act(async () => button("空白").click());
		await goToSettings();
		await act(async () => button("创建空白世界").click());

		expect(piMocks.wenyouCreateWorldDir).toHaveBeenCalledWith({ worldTitle: "岭南商路" });
		expect(execMocks.wenyouInitCampaign).toHaveBeenCalledWith({
			cwd: "/Users/fixture-mac/.wenyou-pro/worlds/岭南商路",
			worldTitle: "岭南商路",
			currentEra: "起始建档",
		});
		expect(projectsMocks.addKnownProject).toHaveBeenCalledWith(
			"/Users/fixture-mac/.wenyou-pro/worlds/岭南商路",
		);
		expect(piMocks.wenyouNtqqSyncCampaign).not.toHaveBeenCalled();
		expect(execMocks.wenyouPullQq).not.toHaveBeenCalled();
		expect(sessionsState.createSession).not.toHaveBeenCalled();
		expect(execMocks.prompt).not.toHaveBeenCalled();
		expect(useWenyouCanvasStore.getState().createWorldDialogOpen).toBe(false);
		expect(useWenyouCanvasStore.getState().open).toBe(true);
		expect(useWenyouCanvasStore.getState().searchModeOpen).toBe(false);
	});

	it("macOS / Linux 模式下点击「手动导入密钥」关闭当前弹窗并打开引导第 2 步", async () => {
		piMocks.wenyouNtqqGetStatus.mockResolvedValue(
			makeSnapshot(false, {
				platformSupported: false,
				canExtractKey: false,
				missingReasons: ["当前系统暂不支持一键提取本机 QQ 密钥"],
			}),
		);

		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		await act(async () => sourceButton("QQ 同步").click());
		const manualKeyBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "手动导入密钥",
		);
		expect(manualKeyBtn).toBeDefined();

		await act(async () => {
			manualKeyBtn?.click();
		});

		expect(useWenyouCanvasStore.getState().createWorldDialogOpen).toBe(false);
		expect(useUiPreferencesStore.getState().onboardingForceOpen).toBe(true);
		expect(useUiPreferencesStore.getState().onboardingInitialStep).toBe(2);
	});

	it("切换绑定群角色为内阁密群时不附加废弃的 visibility 字段", async () => {
		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		await act(async () => {
			checkbox?.click();
		});

		await selectOption("群角色", "内阁密群");
		await goToSettings();

		const zeroModeBtn = [...(dialog?.querySelectorAll('[role="radio"]') ?? [])].find((b) =>
			b.textContent?.includes("仅同步建库"),
		) as HTMLButtonElement | undefined;
		await act(async () => {
			zeroModeBtn?.click();
		});

		const submitBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "创建并本地同步",
		);
		await act(async () => {
			submitBtn?.click();
		});

		expect(piMocks.wenyouNtqqSaveCampaignBindings).toHaveBeenCalledWith({
			cwd: expect.any(String),
			bindings: [{ groupId: "100000001", groupName: "示例推演主群", role: "cabinet" }],
		});
		const savedBinding = piMocks.wenyouNtqqSaveCampaignBindings.mock.calls[0]?.[0]?.bindings[0];
		expect(savedBinding).not.toHaveProperty("visibility");
	});

	it("冷启动 modelPrefs 为 null 时并发拉取 getModelPrefs 回填默认档位，且 pickDirectory 报错时安全展示不抛未捕获异常", async () => {
		useLocalSettingsStore.setState({ modelPrefs: null });
		execMocks.getModelPrefs.mockResolvedValueOnce({
			hiddenModels: {},
			subagentModels: {},
			wenyouWeightMode: "heavy",
		} as ModelPrefs);
		piMocks.pickDirectory.mockRejectedValueOnce(new Error("目录选择器不可用"));

		await act(async () => {
			root.render(<CreateWorldDialog />);
		});

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(execMocks.getModelPrefs).toHaveBeenCalledTimes(1);
		await act(async () => dialog!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
		await goToSettings();
		expect(dialog?.textContent).toContain("创建并精读建档");

		const pickBtn = [...(dialog?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "更改位置");
		expect(pickBtn).toBeDefined();
		await act(async () => {
			pickBtn?.click();
		});
		expect(dialog?.textContent).toContain("目录选择器不可用");
	});
});

describe("NtqqGroupBindDialog 日期抽取与 Token 预估", () => {
	it("直接保存时保留手填群号，清空自选日期不能触发不限日期的同步", async () => {
		piMocks.wenyouNtqqGetCampaignBindings.mockResolvedValueOnce([]);
		useWenyouCanvasStore.setState({ cwd: "/mock/world", createWorldDialogOpen: false });
		await act(async () => root.render(<NtqqGroupBindDialog onClose={vi.fn()} />));
		await act(async () => vi.dynamicImportSettled());
		const button = (label: string) =>
			[...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
		const gid = document.querySelector<HTMLInputElement>('input[placeholder="手动输入群号"]')!;
		await act(async () => setInputValue(gid, "100000003"));
		await act(async () => button("自选开局日").click());
		await act(async () => setInputValue(document.querySelector<HTMLInputElement>('input[type="date"]')!, ""));
		await act(async () => button("保存并立即同步").click());
		expect(document.body.textContent).toContain("请填写开局日期");
		expect(piMocks.wenyouNtqqSaveCampaignBindings).not.toHaveBeenCalled();
		expect(piMocks.wenyouNtqqSyncCampaign).not.toHaveBeenCalled();
		await act(async () => button("仅保存绑定").click());
		expect(piMocks.wenyouNtqqSaveCampaignBindings).toHaveBeenCalledWith({
			cwd: "/mock/world",
			bindings: [{ groupId: "100000003", groupName: "100000003", role: "main" }],
		});
	});

	it("支持自选开局日期透传 since 给 wenyouNtqqSyncCampaign，并展示 wenyouPreviewDigest 实时 Token 预估", async () => {
		piMocks.wenyouNtqqGetCampaignBindings.mockResolvedValueOnce([
			{ groupId: "100000001", groupName: "示例推演主群", role: "main" },
		]);
		execMocks.getModelPrefs.mockResolvedValue({ hiddenModels: {}, subagentModels: {} });
		execMocks.wenyouPreviewDigest.mockImplementation(async ({ mode, since }) => ({
			mode: mode ?? "light",
			...(since ? { since } : {}),
			rawMessageCount: 360,
			keptUnitCount: 112,
			noiseFilteredCount: 248,
			digestChars: 14800,
			estimatedTokensDs: 16200,
			estimatedTokensOai: 24500,
			groupWatermarks: [],
			digestId: null,
			digestText: "",
		}));

		useWenyouCanvasStore.setState({
			cwd: "/mock/world",
			createWorldDialogOpen: false,
		});

		const onClose = vi.fn();
		await act(async () => {
			root.render(<NtqqGroupBindDialog onClose={onClose} />);
		});
		await act(async () => vi.dynamicImportSettled());

		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("本地只读同步，不调用模型");
		expect(dialog?.textContent).toContain("司命整理预估（轻量省流）");
		expect(dialog?.textContent).toContain("1.6万");
		expect(dialog?.textContent).toContain("2.5万");

		const customBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "自选开局日",
		);
		await act(async () => {
			customBtn?.click();
		});
		const dateInput = dialog?.querySelector<HTMLInputElement>('input[type="date"]');
		expect(dateInput).not.toBeNull();
		await act(async () => {
			setInputValue(dateInput!, "2026-04-03");
		});
		expect(execMocks.wenyouPreviewDigest).toHaveBeenLastCalledWith({
			cwd: "/mock/world",
			mode: "light",
			since: "2026-04-03",
		});

		const syncBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "保存并立即同步",
		);
		await act(async () => {
			syncBtn?.click();
		});
		expect(piMocks.wenyouNtqqSyncCampaign).toHaveBeenCalledWith({
			cwd: "/mock/world",
			limit: 2000,
			since: "2026-04-03",
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
