import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ProjectTrustStore, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend } from "../src/pi-backend";
import { ProjectResourceLoader } from "../src/project/trust-loader";
import type { SessionRegistry } from "../src/session/registry";
import { buildHeavyRestoreToolModifiers } from "../src/settings/codemode";
import { ModelPrefsService } from "../src/settings/model-prefs";
import { degradeArguments } from "../src/tools/compaction-guard/bound";
import { evaporateWire, inspectParts } from "../src/tools/context-evaporation/evaporate";
import {
	createEvapState,
	DEFAULT_EVAP_CONFIG,
	type EvapConfig,
	type EvapWireMessage,
} from "../src/tools/context-evaporation/types";

const tempRoots: string[] = [];
const backends: PiBackend[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const backend of backends.splice(0)) {
		await backend.shutdown().catch(() => backend.dispose());
	}
	for (const dir of tempRoots.splice(0)) {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
	vi.unstubAllEnvs();
});

describe("ModelPrefsService.wenyouWeightMode", () => {
	it("默认返回 light，持久化切换 heavy/light 并支持冷启动同步读取，拒写非法值", async () => {
		const dir = makeTempDir("wenyou-prefs-");
		const filePath = join(dir, "model-prefs.json");
		const service = new ModelPrefsService(filePath);

		expect(service.getWenyouWeightMode()).toBe("light");
		expect(await service.getPrefs()).toEqual({ hiddenModels: {}, subagentModels: {} });

		const heavyPrefs = await service.setWenyouWeightMode("heavy");
		expect(heavyPrefs.wenyouWeightMode).toBe("heavy");
		expect(service.getWenyouWeightMode()).toBe("heavy");
		expect(readdirSync(dir)).toEqual(["model-prefs.json"]);

		// 冷启动新实例无需先调 getPrefs()，同步读盘即命中 heavy
		const coldHeavy = new ModelPrefsService(filePath);
		expect(coldHeavy.getWenyouWeightMode()).toBe("heavy");
		expect((await coldHeavy.getPrefs()).wenyouWeightMode).toBe("heavy");

		const lightPrefs = await coldHeavy.setWenyouWeightMode("light");
		expect(lightPrefs.wenyouWeightMode).toBe("light");
		expect(coldHeavy.getWenyouWeightMode()).toBe("light");

		await expect(coldHeavy.setWenyouWeightMode("turbo" as never)).rejects.toThrow(
			/invalid wenyou weight mode/,
		);

		// 磁盘脏值安全回退为 light，且不污染 getPrefs 输出
		writeFileSync(filePath, JSON.stringify({ wenyouWeightMode: "invalid-value" }), "utf8");
		const dirty = new ModelPrefsService(filePath);
		expect(dirty.getWenyouWeightMode()).toBe("light");
		expect(await dirty.getPrefs()).toEqual({ hiddenModels: {}, subagentModels: {} });
	});
});

describe("ProjectResourceLoader.wenyouSkillPaths 条件注入", () => {
	it("仅在文游战役目录加载 wenyouSkillPaths，非文游工程目录不误注入", async () => {
		const root = makeTempDir("wenyou-skill-gate-");
		const agentDir = join(root, "agent");
		const commonSkillDir = join(root, "common-skills");
		const wenyouSkillDir = join(root, "wenyou-skills");
		const codeProject = join(root, "code-project");
		const wenyouProject = join(root, "wenyou-campaign");

		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(commonSkillDir, "common-skill"), { recursive: true });
		mkdirSync(join(wenyouSkillDir, "wenyou-only"), { recursive: true });
		mkdirSync(codeProject, { recursive: true });
		mkdirSync(wenyouProject, { recursive: true });
		writeFileSync(join(wenyouProject, "manifest.json"), JSON.stringify({ title: "测试战役" }), "utf8");
		writeFileSync(
			join(commonSkillDir, "common-skill", "SKILL.md"),
			"---\nname: common-skill\ndescription: generic\n---\ncommon\n",
			"utf8",
		);
		writeFileSync(
			join(wenyouSkillDir, "wenyou-only", "SKILL.md"),
			"---\nname: wenyou-only\ndescription: wenyou only\n---\nwenyou\n",
			"utf8",
		);

		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const loader = new ProjectResourceLoader({
			trustStore: new ProjectTrustStore(agentDir),
			ask: async () => undefined,
			canAsk: () => false,
			buildExtensions: () => [],
			projectTrust: false,
			desktopIntegration: {
				appendSystemPrompt: [],
				additionalSkillPaths: [commonSkillDir],
				wenyouSkillPaths: [wenyouSkillDir],
			},
		});

		const codeLoaded = await loader.load(codeProject);
		const codeSkillNames = codeLoaded.resourceLoader.getSkills().skills.map((s) => s.name);
		expect(codeSkillNames).toContain("common-skill");
		expect(codeSkillNames).not.toContain("wenyou-only");

		const wenyouLoaded = await loader.load(wenyouProject);
		const wenyouSkillNames = wenyouLoaded.resourceLoader.getSkills().skills.map((s) => s.name);
		expect(wenyouSkillNames).toContain("common-skill");
		expect(wenyouSkillNames).toContain("wenyou-only");
	});
});

describe("PiBackend 文游轻量省流 / 重量全开底座分流（createSession 与 openSession 对称）", () => {
	function setupIsolatedEnv() {
		const root = makeTempDir("wenyou-backend-mode-");
		const agentDir = join(root, "agent");
		const wenyouCwd = join(root, "campaign");
		const codeCwd = join(root, "code-repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(wenyouCwd, { recursive: true });
		mkdirSync(codeCwd, { recursive: true });
		writeFileSync(
			join(wenyouCwd, "manifest.json"),
			JSON.stringify({ schemaVersion: 1, title: "沧澜" }),
			"utf8",
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		return { root, agentDir, wenyouCwd, codeCwd };
	}

	function activeToolsOf(backend: PiBackend, sessionId: string): string[] {
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		const entry = registry.get(sessionId);
		if (!entry || entry.readOnly) throw new Error(`writable session not found: ${sessionId}`);
		return entry.session.getActiveToolNames();
	}

	function loadedExtensionsOf(backend: PiBackend, sessionId: string): string[] {
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		const entry = registry.get(sessionId);
		if (!entry || entry.readOnly) throw new Error(`writable session not found: ${sessionId}`);
		return entry.session.resourceLoader.getExtensions().extensions.map((ext) => ext.path);
	}

	it("文游目录默认 light 模式：createSession 与 openSession 均精准收敛为 read/edit/write + wenyou_*，保留外部 customTools，跳过 channels 与重型工具", async () => {
		const { wenyouCwd } = setupIsolatedEnv();
		const externalTool: ToolDefinition = {
			name: "host_probe",
			label: "host_probe",
			description: "external custom tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const backend = new PiBackend({
			projectTrust: false,
			permissionGates: false,
			customTools: [externalTool],
		});
		backends.push(backend);

		const created = await backend.createSession({ cwd: wenyouCwd });
		const createTools = activeToolsOf(backend, created.sessionId);
		const createExts = loadedExtensionsOf(backend, created.sessionId);

		expect(createTools).toEqual(
			expect.arrayContaining([
				"read",
				"edit",
				"write",
				"host_probe",
				"wenyou_pull_qq",
				"wenyou_lookup_source",
				"wenyou_read_memory",
				"wenyou_publish_briefing",
				"wenyou_write_policy_docx",
				"wenyou_open_maps",
				"wenyou_inspect_map",
				"wenyou_world_state",
				"wenyou_lint_world",
			]),
		);
		for (const forbidden of [
			"bash",
			"powershell",
			"grep",
			"find",
			"ls",
			"webfetch",
			"show_image",
			"todo",
			"subagent",
			"channel_send",
			"channel_subscribe",
		]) {
			expect(createTools).not.toContain(forbidden);
		}
		expect(createExts.some((p) => p.includes("channels"))).toBe(false);
		expect(createExts.some((p) => p.includes("wenyou"))).toBe(true);

		// 落盘后关闭再 openSession：必须对称保持轻量工具集与扩展裁剪
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		const entry = registry.get(created.sessionId);
		if (!entry || entry.readOnly) throw new Error("missing created entry");
		entry.session.sessionManager.appendMessage({ role: "user", content: "测试重开", timestamp: Date.now() });
		const sessionFile = entry.session.sessionFile;
		if (!sessionFile) throw new Error("missing session file");

		await backend.closeSession(created.sessionId);
		const reopened = await backend.openSession(sessionFile);
		const openTools = activeToolsOf(backend, reopened.sessionId);
		const openExts = loadedExtensionsOf(backend, reopened.sessionId);

		expect(openTools).toEqual(
			expect.arrayContaining(["read", "edit", "write", "host_probe", "wenyou_pull_qq", "wenyou_read_memory"]),
		);
		for (const forbidden of [
			"bash",
			"powershell",
			"grep",
			"find",
			"ls",
			"webfetch",
			"show_image",
			"todo",
			"subagent",
		]) {
			expect(openTools).not.toContain(forbidden);
		}
		expect(openExts.some((p) => p.includes("channels"))).toBe(false);
	}, 20_000);

	it("切换 heavy 模式或非文游目录：零回归保留全量工具与 channels 扩展", async () => {
		const { wenyouCwd, codeCwd } = setupIsolatedEnv();
		const backend = new PiBackend({
			projectTrust: false,
			permissionGates: false,
		});
		backends.push(backend);

		// 1) 非文游目录即使处于默认 light 档位，也保持全量工具与扩展
		const codeMeta = await backend.createSession({ cwd: codeCwd });
		const codeTools = activeToolsOf(backend, codeMeta.sessionId);
		const codeExts = loadedExtensionsOf(backend, codeMeta.sessionId);
		expect(codeTools).toEqual(
			expect.arrayContaining([
				"read",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"webfetch",
				"show_image",
				"todo",
				"subagent",
			]),
		);
		expect(codeTools.includes("bash") || codeTools.includes("powershell")).toBe(true);
		expect(codeExts.some((p) => p.includes("channels"))).toBe(true);

		// 2) 文游目录切为 heavy 后，新会话全量开启
		await backend.modelPrefs.setWenyouWeightMode("heavy");
		const heavyMeta = await backend.createSession({ cwd: wenyouCwd });
		const heavyTools = activeToolsOf(backend, heavyMeta.sessionId);
		const heavyExts = loadedExtensionsOf(backend, heavyMeta.sessionId);
		expect(heavyTools).toEqual(
			expect.arrayContaining([
				"read",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"webfetch",
				"show_image",
				"todo",
				"subagent",
				"wenyou_pull_qq",
			]),
		);
		expect(heavyTools.includes("bash") || heavyTools.includes("powershell")).toBe(true);
		expect(heavyExts.some((p) => p.includes("channels"))).toBe(true);
	}, 20_000);

	it("light 模式创建并真实落盘 system 工具清单后，切 heavy 重开 openSession 必须重新激活 grep/find/ls 与 bash/powershell", async () => {
		const { wenyouCwd } = setupIsolatedEnv();
		vi.stubEnv("OPENAI_API_KEY", "synthetic-offline-key");
		const backend = new PiBackend({
			projectTrust: false,
			permissionGates: false,
		});
		backends.push(backend);

		const created = await backend.createSession({ cwd: wenyouCwd });
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		const entry = registry.get(created.sessionId);
		if (!entry || entry.readOnly) throw new Error("missing created entry");

		// 通过真实 SDK 跑一轮离线 prompt，确保 transcript 落盘含 toolsAdded（仅 read/edit/write + wenyou_*）的 system 消息
		const testModel: Model<"openai-completions"> = {
			id: "light-to-heavy-test",
			name: "light-to-heavy-test",
			provider: "openai",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			input: ["text"],
			reasoning: false,
			contextWindow: 128_000,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		entry.session.agent.state.model = testModel;
		entry.session.agent.streamFunction = async () => {
			const message: AssistantMessage = {
				role: "assistant",
				api: testModel.api,
				provider: testModel.provider,
				model: testModel.id,
				timestamp: Date.now(),
				stopReason: "stop",
				content: [{ type: "text", text: "轻量首轮回复" }],
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		};
		await entry.session.prompt("轻量首轮测试");

		// 确认落盘的 system 消息确实只记录了轻量内置工具（不含 bash/powershell/grep/find/ls）
		const persistedSystemTools = entry.session.sessionManager
			.getBranch()
			.flatMap((item) =>
				item.type === "message" && item.message.role === "system"
					? (item.message.toolsAdded ?? []).map((t) => t.name)
					: [],
			);
		expect(persistedSystemTools).toEqual(expect.arrayContaining(["read", "edit", "write", "wenyou_pull_qq"]));
		for (const stripped of ["bash", "powershell", "grep", "find", "ls"]) {
			expect(persistedSystemTools).not.toContain(stripped);
		}

		const sessionFile = entry.session.sessionFile;
		if (!sessionFile) throw new Error("missing persisted session file");
		await backend.closeSession(created.sessionId);

		// 切到 heavy 后重开同一历史会话：必须重新激活完整内置工具、自定义工具与 channels 扩展
		await backend.modelPrefs.setWenyouWeightMode("heavy");
		const reopened = await backend.openSession(sessionFile);
		const heavyTools = activeToolsOf(backend, reopened.sessionId);
		const heavyExts = loadedExtensionsOf(backend, reopened.sessionId);

		expect(heavyTools).toEqual(
			expect.arrayContaining([
				"read",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"webfetch",
				"show_image",
				"todo",
				"subagent",
				"wenyou_pull_qq",
			]),
		);
		expect(heavyTools.includes("bash") || heavyTools.includes("powershell")).toBe(true);
		expect(heavyExts.some((p) => p.includes("channels"))).toBe(true);
	}, 20_000);

	it("light→heavy 重开会话时尊重用户 settings.json 的自定义 defaultTools，且 Windows 无 bash 自动切 powershell", () => {
		expect(
			buildHeavyRestoreToolModifiers(["read", "bash", "edit", "write", "grep", "find", "ls"], undefined),
		).toEqual(["+read", "+bash", "+edit", "+write", "+grep", "+find", "+ls"]);

		expect(
			buildHeavyRestoreToolModifiers(
				["read", "bash", "edit", "write", "grep", "find", "ls"],
				["-bash", "+powershell"],
			),
		).toEqual(["-bash", "+read", "+powershell", "+edit", "+write", "+grep", "+find", "+ls"]);

		// 用户显式限制 defaultTools 不含 bash/find/ls 时绝不强行注入
		expect(buildHeavyRestoreToolModifiers(["read", "edit", "grep"], undefined)).toEqual([
			"+read",
			"+edit",
			"+grep",
		]);

		// 用户自定义含 bash 但 Windows 无 bash（resolveSessionTools 返回替换后的列表）
		expect(buildHeavyRestoreToolModifiers(["read", "bash", "edit"], ["read", "powershell", "edit"])).toEqual([
			"-bash",
			"+read",
			"+powershell",
			"+edit",
		]);

		// 空 defaultTools 不得返回空数组 []（避免触发 SDK allowedToolNames=[] 误杀扩展工具）
		expect(buildHeavyRestoreToolModifiers([], undefined)).toBeUndefined();
	});
});

describe("1M 窗口缓存保护（context-evaporation 与 compaction-guard）", () => {
	it("DEFAULT_EVAP_CONFIG 保持 262K 预算，低水位不改消息，高水位将文游检索工具按 external 蒸发并留首行摘要", () => {
		expect(DEFAULT_EVAP_CONFIG.budgetTokens).toBe(262_144);

		const wenyouTools = [
			"wenyou_pull_qq",
			"wenyou_lookup_source",
			"wenyou_read_memory",
			"wenyou_inspect_map",
			"wenyou_world_state",
			"wenyou_lint_world",
		] as const;
		const longBody = (header: string) =>
			[header, ...Array.from({ length: 80 }, (_, i) => `证据行 ${i}：${"甲乙丙丁".repeat(12)}`)].join("\n");

		const wire: EvapWireMessage[] = [
			{ role: "user", content: `背景资料。${"史料配重。".repeat(3000)}`, timestamp: 1 },
			...wenyouTools.flatMap((name, idx): EvapWireMessage[] => [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: `wy-${idx}`, name, arguments: {} }],
					timestamp: idx + 2,
				},
				{
					role: "toolResult",
					toolCallId: `wy-${idx}`,
					toolName: name,
					content: [{ type: "text", text: longBody(`首行摘要-${name}`) }],
					isError: false,
				},
			]),
			{ role: "user", content: "继续分析局势", timestamp: 99 },
		];

		const parts = inspectParts(wire, createEvapState(), DEFAULT_EVAP_CONFIG);
		for (const name of wenyouTools) {
			const part = parts.find((p) => p.toolCallId === `wy-${wenyouTools.indexOf(name)}`);
			expect(part?.cls).toBe("external");
		}

		// 低水位（usage < 60% of 262K）：返回原数组引用，零改动保护前缀缓存
		const lowState = createEvapState();
		const lowRes = evaporateWire(wire, lowState, DEFAULT_EVAP_CONFIG, {
			windowTokens: DEFAULT_EVAP_CONFIG.budgetTokens,
			usageTokens: 80_000,
		});
		expect(lowRes.messages).toBe(wire);
		expect(lowState.decisions.size).toBe(0);

		// 高水位（Tier 2）：升级为 external stub，保留首行摘要
		const cfg: EvapConfig = { ...DEFAULT_EVAP_CONFIG, protectionTokens: 50 };
		const highState = createEvapState();
		const highRes = evaporateWire(wire, highState, cfg, {
			windowTokens: 50_000,
			usageTokens: 46_000,
		});
		const firstWenyouResult = highRes.messages[2] as { content: Array<{ text?: string }> };
		expect(firstWenyouResult.content[0]?.text).toContain("输出已淘汰");
		expect(firstWenyouResult.content[0]?.text).toContain("首行摘要-wenyou_pull_qq");
	});

	it("compaction-guard 参数白名单保留已发布局势简报核心字段并省略大数组载荷", () => {
		const degraded = degradeArguments(
			{
				title: "景平六年春河朔局势简报",
				turnLabel: "景平六年春",
				headline: "北周主力东出潼关，南楚水师停泊江陵观望",
				diplomacySummary: "齐楚密使于淮南接触，尚未正式落印",
				strategicJudgment: "宜先固守洛口粮道，暂缓东进",
				digestId: "digest-2026-001",
				progressItems: [
					{ title: "大段明细", detail: "x".repeat(5000), status: "settled", sourceRefs: ["s1"] },
				],
				intelChecks: [{ claim: "谣言", reliability: "propaganda", verdict: "虚报", sourceRefs: ["s2"] }],
				coveredSourceIds: Array.from({ length: 200 }, (_, i) => `msg-${i}`),
			},
			200,
		);
		expect(degraded.title).toBe("景平六年春河朔局势简报");
		expect(degraded.turnLabel).toBe("景平六年春");
		expect(degraded.headline).toBe("北周主力东出潼关，南楚水师停泊江陵观望");
		expect(degraded.diplomacySummary).toBe("齐楚密使于淮南接触，尚未正式落印");
		expect(degraded.strategicJudgment).toBe("宜先固守洛口粮道，暂缓东进");
		expect(degraded.digestId).toBe("digest-2026-001");
		expect(degraded.progressItems).toBeUndefined();
		expect(degraded.intelChecks).toBeUndefined();
		expect(degraded.coveredSourceIds).toBeUndefined();
		expect(String(degraded._omitted)).toContain("已省略");
	});
});

describe("execution-handlers 文游新增与扩展 IPC 契约转发", () => {
	it("完整透传 setWenyouWeightMode、wenyouPullQq(since/until) 与四个新文游查询/提纯方法", async () => {
		const calls: Array<{ name: string; args: unknown[] }> = [];
		const stubBackend = {
			modelPrefs: {
				setWenyouWeightMode: async (...args: unknown[]) => {
					calls.push({ name: "setWenyouWeightMode", args });
					return { hiddenModels: {}, subagentModels: {}, wenyouWeightMode: args[0] };
				},
			},
			wenyou: {
				pullQq: async (...args: unknown[]) => {
					calls.push({ name: "pullQq", args });
					return { ok: true };
				},
				getLocalStats: async (...args: unknown[]) => {
					calls.push({ name: "getLocalStats", args });
					return { ok: true };
				},
				previewDigest: async (...args: unknown[]) => {
					calls.push({ name: "previewDigest", args });
					return { ok: true };
				},
				buildBootstrapDigest: async (...args: unknown[]) => {
					calls.push({ name: "buildBootstrapDigest", args });
					return { ok: true };
				},
				globalSearch: async (...args: unknown[]) => {
					calls.push({ name: "globalSearch", args });
					return { ok: true };
				},
				getWorldState: async (...args: unknown[]) => {
					calls.push({ name: "getWorldState", args });
					return null;
				},
				lintWorld: async (...args: unknown[]) => {
					calls.push({ name: "lintWorld", args });
					return {
						ok: true,
						errorCount: 0,
						warningCount: 0,
						infoCount: 0,
						scannedFiles: 0,
						checkedAt: "",
						hasWorldState: false,
						issues: [],
					};
				},
			},
		};
		const handlers = createExecutionHandlers(stubBackend as unknown as PiBackend) as unknown as Record<
			string,
			(input: Record<string, unknown>) => Promise<unknown>
		>;

		await handlers.setWenyouWeightMode({ mode: "heavy" });
		await handlers.wenyouPullQq({
			cwd: "/campaign",
			groupId: "g1",
			since: "2026-11-20",
			until: "2026-11-26",
			skipNtqq: true,
		});
		await handlers.wenyouGetLocalStats({ cwd: "/campaign", since: "2026-11-20", until: "2026-11-26" });
		await handlers.wenyouPreviewDigest({
			cwd: "/campaign",
			mode: "light",
			since: "2026-11-20",
			until: "2026-11-26",
			maxChars: 15_000,
		});
		await handlers.wenyouBuildBootstrapDigest({
			cwd: "/campaign",
			mode: "heavy",
			since: "2026-11-20",
			until: "2026-11-26",
			maxChars: 180_000,
		});
		await handlers.wenyouGlobalSearch({
			cwd: "/campaign",
			query: "洛阳 粮道",
			scope: "all",
			since: "2026-11-20",
			until: "2026-11-26",
			excludeNoise: true,
			limit: 60,
		});
		await handlers.wenyouGetWorldState({ cwd: "/campaign" });
		await handlers.wenyouLintWorld({ cwd: "/campaign", scope: "settings" });

		expect(calls).toEqual([
			{ name: "setWenyouWeightMode", args: ["heavy"] },
			{
				name: "pullQq",
				args: ["/campaign", "g1", undefined, { since: "2026-11-20", until: "2026-11-26", skipNtqq: true }],
			},
			{ name: "getLocalStats", args: ["/campaign", { since: "2026-11-20", until: "2026-11-26" }] },
			{
				name: "previewDigest",
				args: ["/campaign", { mode: "light", since: "2026-11-20", until: "2026-11-26", maxChars: 15_000 }],
			},
			{
				name: "buildBootstrapDigest",
				args: ["/campaign", { mode: "heavy", since: "2026-11-20", until: "2026-11-26", maxChars: 180_000 }],
			},
			{
				name: "globalSearch",
				args: [
					"/campaign",
					{
						query: "洛阳 粮道",
						scope: "all",
						since: "2026-11-20",
						until: "2026-11-26",
						excludeNoise: true,
						limit: 60,
					},
				],
			},
			{ name: "getWorldState", args: ["/campaign"] },
			{ name: "lintWorld", args: ["/campaign", { scope: "settings" }] },
		]);
	});
});
