import { resolve } from "node:path";
import {
	getAgentDir,
	type ModelRuntime,
	type ProjectTrustStore,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	LoadedResources,
	PermissionMode,
	SessionEvent,
	SlashCommandInfo,
	SubagentInfo,
} from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import type { McpRuntimeStore } from "../mcp/runtime-store";
import {
	makePermissionGateExtension,
	type PermissionConfirm,
	type PermissionModeRef,
} from "../permissions/extension";
import type { PermissionGate } from "../permissions/gate";
import type { ProjectResourceLoader } from "../project/trust-loader";
import type { LiveTranscript } from "../session/live-transcript";
import type { SessionMediaStore } from "../session/media-store";
import type { EventRateTracker } from "../session/rates";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { StreamGuard } from "../session/stream-guard";
import type { SessionTraces } from "../session/traces";
import type { ModelPrefsService } from "../settings/model-prefs";
import { slashCommandsForLoader, slashCommandsForSession } from "../slash-commands";
import { makeChannelsExtension } from "../tools/channels/extension";
import { resolveChannelProject } from "../tools/channels/project";
import type { ChannelService } from "../tools/channels/service";
import { makeCompactionGuardExtension } from "../tools/compaction-guard";
import { makeEvapExtension, reportEvapBatch } from "../tools/context-evaporation";
import { makeShowImageTool } from "../tools/show-image";
import { discoverAgents, makeSubagentTool } from "../tools/subagent";
import { resolveSubagentPreferBuiltin } from "../tools/subagent/mutex";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import { makeTodoTool } from "../tools/todo";
import { makeTodoReminderExtension } from "../tools/todo-reminder";
import { makeWebFetchTool } from "../tools/webfetch";
import { makeWenyouExtension, type WenyouService } from "../wenyou";
import type { PiBackendOptions } from "./options";

const log = createLogger("backend");

export type SessionReloadReport = {
	reloaded: number;
	skipped: Array<{ sessionId: string; reason: "streaming" | "compacting" | "failed" }>;
};

interface SessionExtensionsDeps {
	readonly options: PiBackendOptions;
	readonly registry: SessionRegistry;
	readonly media: SessionMediaStore;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	getModelPrefs(): ModelPrefsService;
	readonly traces: SessionTraces;
	readonly deletingSessions: Set<string>;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly liveTranscripts: Map<string, LiveTranscript>;
	readonly streamGuard: StreamGuard;
	readonly eventRates: EventRateTracker;
	readonly wenyou: WenyouService;
	readonly channelRoots: WeakMap<PermissionModeRef, string>;
	readonly trustStore: ProjectTrustStore;
	readonly channelSubs: ChannelSubscriptionRegistry;
	readonly channelWatchCleanups: WeakMap<PermissionModeRef, () => void>;
	getProjectLoader(): ProjectResourceLoader;
	readonly mcpOwners: WeakMap<PermissionModeRef, ReturnType<McpRuntimeStore["owner"]>>;
	isStopping(): boolean;
	getModelRuntime(): Promise<ModelRuntime>;
	assertRunning(): void;
	emitSubagentEvent(sessionId: string, event: SessionEvent, abort: () => Promise<void>): void;
	channelService(cwd: string, rootOverride?: string, readOnly?: boolean): Promise<ChannelService>;
	refreshChannelPeers(id: string, cwd: string, modeRef: PermissionModeRef | undefined): Promise<void>;
	requireSession(id: string): RegisteredSession;
	extensionDisplayName(path: string): string;
}

export class SessionExtensions {
	constructor(private readonly deps: SessionExtensionsDeps) {}

	private channelPeerRefresh: Promise<void> = Promise.resolve();

	/** 自定义工具 = 调用方传入的 + 内置 webfetch（webFetch:false 关闭）+ show_image + todo + subagent（文游轻量模式跳过后四者） */
	buildCustomTools(
		gate: PermissionGate,
		preferBuiltin: boolean,
		getPermissionMode: () => PermissionMode,
		modeRef: PermissionModeRef,
		options?: { wenyouLite?: boolean; documentReader?: ToolDefinition },
	): ToolDefinition[] {
		const tools = [...(this.deps.options.customTools ?? [])];
		if (options?.documentReader && !tools.some((tool) => tool.name === "read")) tools.push(options.documentReader);
		if (options?.wenyouLite) return tools;
		const webFetch = this.deps.options.webFetch;
		if (webFetch !== false) {
			tools.push(makeWebFetchTool(typeof webFetch === "object" ? webFetch : undefined));
		}
		tools.push(
			makeShowImageTool((owner, file) => {
				const entry = this.deps.registry.get(owner);
				if (!entry || entry.readOnly || entry.modeRef !== modeRef || entry.session.sessionFile !== file)
					throw new Error("Image owner is not the current writable SDK session");
				const lease = this.deps.media.lease(
					owner,
					() =>
						!this.deps.isStopping() &&
						this.deps.registry.get(owner) === entry &&
						!this.deps.sessionDisposals.has(entry),
				);
				return {
					assert: lease.assert,
					publish: (bytes, mimeType) => this.deps.media.put(lease, bytes, mimeType),
				};
			}),
		);
		tools.push(makeTodoTool());
		if (preferBuiltin) {
			tools.push(
				makeSubagentTool({
					getModelRuntime: () => this.deps.getModelRuntime(),
					getSubagentModel: (agentName) => this.deps.getModelPrefs().getSubagentModel(agentName),
					getSubagentThinkingLevel: (agentName) => this.deps.getModelPrefs().getSubagentThinking(agentName),
					gate,
					getPermissionMode,
					traces: this.deps.traces,
					registerRun: (id, handle) => {
						this.deps.assertRunning();
						if (this.deps.deletingSessions.has(id)) throw new Error("Session deletion is in progress");
						this.deps.runningSubagents.set(id, handle);
					},
					unregisterRun: (id) => {
						this.deps.runningSubagents.delete(id);
						if (!this.deps.registry.has(id)) {
							this.deps.liveTranscripts.delete(id);
							this.deps.streamGuard.cleanup(id);
							this.deps.eventRates.delete(id);
						}
					},
					onEvent: (sessionId, event, abort) => this.deps.emitSubagentEvent(sessionId, event, abort),
					extraExtensions: (subCwd) => [
						makeWenyouExtension({
							service: this.deps.wenyou,
							cwd: subCwd,
							getWeightMode: () => this.deps.getModelPrefs().getWenyouWeightMode(),
						}),
					],
				}),
			);
		}
		return tools;
	}

	/**
	 * 内置 subagent 执行器是否优先：构造参数（测试/嵌入宿主 override）> model-prefs.json 实时值 > true。
	 * 只影响新会话创建（调用点已 async，故在最早异步点预读一次，避免同步 buildCustomTools 内读盘）。
	 */
	async subagentPreferBuiltin(): Promise<boolean> {
		return resolveSubagentPreferBuiltin(
			this.deps.options.subagentPreferBuiltin,
			await this.deps.getModelPrefs().getSubagentPreferBuiltin(),
		);
	}

	/**
	 * 内置扩展随资源加载器注册（inline factory，不受项目信任影响）。注册序即
	 * context 钩子链序（V2 冒烟实证）：权限门控（无 context 钩子）→ 视觉代理
	 * （image→文本，先文本化）→ 上下文蒸发（基于文本化内容做蒸发决策，
	 * 需保住视觉代理的替换）→ todo-reminder（恢复注入最后，不被压）。
	 * 权限门控受 permissionGates/permissionExtension 开关控制（permissionGates=false
	 * 时 confirm 恒 false，不能注册）；视觉代理 handler 实时读配置，设置页保存后立即
	 * 生效；上下文蒸发默认开启（缺省 mode=evaporation），设置页可切 off，切换 ≤2s
	 * 生效免重开会话；subagent 子会话不加载本工厂——noExtensions，见 runner.ts）。
	 */
	buildExtensionFactories(
		cwd: string,
		confirm: PermissionConfirm | undefined,
		modeRef?: PermissionModeRef,
		options?: { wenyouLite?: boolean },
	): Array<
		| ReturnType<typeof makeTodoReminderExtension>
		| ReturnType<typeof makeChannelsExtension>
		| ReturnType<typeof makeEvapExtension>
		| ReturnType<typeof makeCompactionGuardExtension>
		| ReturnType<typeof makeWenyouExtension>
	> {
		const factories: Array<
			| ReturnType<typeof makeTodoReminderExtension>
			| ReturnType<typeof makeChannelsExtension>
			| ReturnType<typeof makeEvapExtension>
			| ReturnType<typeof makeCompactionGuardExtension>
			| ReturnType<typeof makeWenyouExtension>
		> = [];
		factories.push((pi) => {
			pi.on("input", () => (this.deps.isStopping() ? { action: "handled" } : { action: "continue" }));
		});
		if (this.deps.options.permissionGates !== false && this.deps.options.permissionExtension !== false) {
			// confirm 直接桥到 PermissionGate（携带 kind/suggestDir 元数据，驱动「允许此目录」）；
			// 未提供时扩展自行回退 ctx.ui.confirm（无元数据）；modeRef 同款闭包注入（D1：
			// 按会话内存态，每次 tool_call 实时读，无 modeRef 的调用方如 draft 斜杠命令恒 default）
			factories.push(
				makePermissionGateExtension(getAgentDir(), {
					projectRoot: cwd,
					confirm,
					getMode: () => modeRef?.current ?? "default",
				}),
			);
		}
		// 上下文蒸发（默认开启：缺省 mode=evaporation；钩子实时读派生 mode，
		// 设置页切换后 ≤2s 生效，无需重开会话）。
		// 批次上报双通道：log（快速 grep）+ trace_custom 行（灰度分析脚本直读，
		// reducer 未知类型 no-op，replay-trace.mts 重放安全）
		factories.push(
			makeEvapExtension({
				agentDir: getAgentDir(),
				reporter: (sessionId, batch) => {
					reportEvapBatch(sessionId, batch);
					this.deps.traces.recordCustom(sessionId, "evap_batch", batch);
				},
			}),
		);
		// 摘要输入限制与观测。主动压缩在 wireSession 绑定的请求策略中，不在 settled 启动。
		// 观测双通道：log（快速 grep）+ trace_custom `compaction_guard` 行（reducer 未知类型 no-op）
		factories.push(
			makeCompactionGuardExtension({
				agentDir: getAgentDir(),
				reporter: (sessionId, observation) => {
					this.deps.traces.recordCustom(sessionId, "compaction_guard", observation);
				},
			}),
		);
		if (!options?.wenyouLite) {
			factories.push(
				makeChannelsExtension({
					agentDir: getAgentDir(),
					cwd,
					projectRoot: modeRef ? this.deps.channelRoots.get(modeRef) : undefined,
					service: async (readOnly) => {
						const bound = modeRef ? this.deps.channelRoots.get(modeRef) : undefined;
						if (bound && (await resolveChannelProject(cwd, bound)) !== bound)
							throw new Error("Channel project root changed");
						return this.deps.channelService(cwd, bound, readOnly);
					},
					authorizeRoot: async (root, ctx) => {
						const decision = this.deps.trustStore.get(root);
						return decision ?? (root === resolve(ctx.cwd) && ctx.isProjectTrusted());
					},
					onSnapshot: (sessionId, entries) => {
						if (this.deps.registry.get(sessionId)?.modeRef !== modeRef) return;
						this.deps.channelSubs.reportEntries(sessionId, entries);
						this.channelPeerRefresh = this.channelPeerRefresh
							.then(() => this.deps.refreshChannelPeers(sessionId, cwd, modeRef))
							.catch((error) => log.warn("channel peer refresh failed", error));
					},
					isSessionAlive: (sessionId) =>
						!this.deps.isStopping() &&
						modeRef !== undefined &&
						this.deps.registry.get(sessionId)?.modeRef === modeRef,
					onSessionCleanup: (cleanup) => {
						if (modeRef) this.deps.channelWatchCleanups.set(modeRef, cleanup);
					},
				}),
			);
		}
		// 司命 (Siming) 内置文游工具链与态势感知扩展
		factories.push(
			makeWenyouExtension({
				service: this.deps.wenyou,
				cwd,
				getWeightMode: () => this.deps.getModelPrefs().getWenyouWeightMode(),
			}),
		);
		// todo-reminder 最后：compaction 后恢复注入的任务列表不被上游折叠
		factories.push(makeTodoReminderExtension());
		return factories;
	}

	/** 列出斜杠命令：内置（标记 supported）+ prompt 模板 + skill + 扩展命令 */
	async listSlashCommands(sessionId: string): Promise<SlashCommandInfo[]> {
		const entry = this.deps.requireSession(sessionId);
		return entry.readOnly ? [] : slashCommandsForSession(entry.session);
	}

	/**
	 * 无会话列出斜杠命令（draft 新会话的补全数据源）：三类命令都只依赖
	 * DefaultResourceLoader（扩展命令在加载期注册进 ext.commands），无需建会话。
	 * 信任未决的项目不弹窗、按不信任只加载用户级资源（弹窗已在选目录时前置）。
	 */
	async listSlashCommandsForCwd(cwd?: string): Promise<SlashCommandInfo[]> {
		const target = cwd || this.deps.options.defaultCwd || process.cwd();
		const { resourceLoader } = await this.deps.getProjectLoader().load(target, { askTrust: false });
		return slashCommandsForLoader(resourceLoader);
	}

	/** 项目信任前置决策（添加项目/切换 draft cwd 时由 renderer 调用） */
	async ensureProjectTrust(cwd: string): Promise<boolean> {
		this.deps.assertRunning();
		return this.deps.getProjectLoader().ensureTrust(cwd);
	}

	/** 读取会话已加载的资源（skills/扩展；设置页展示用） */
	async getLoadedResources(sessionId: string): Promise<LoadedResources> {
		const entry = this.deps.requireSession(sessionId);
		const session = entry.readOnly ? this.deps.runningSubagents.get(sessionId)?.getSource?.() : entry.session;
		if (!session) return { skills: [], skillDiagnostics: [], extensions: [], extensionErrors: [] };
		const skillResult = session.resourceLoader.getSkills();
		const extResult = session.resourceLoader.getExtensions();
		return {
			skills: skillResult.skills.map((skill) => ({
				name: skill.name,
				description: skill.description,
				scope: skill.sourceInfo.scope,
				source: skill.sourceInfo.source,
				path: skill.filePath,
				disableModelInvocation: skill.disableModelInvocation,
			})),
			skillDiagnostics: skillResult.diagnostics.map((d) => ({
				type: d.type,
				message: d.message,
				path: d.path,
			})),
			extensions: extResult.extensions.map((ext) => ({
				name: this.deps.extensionDisplayName(ext.path),
				path: ext.path,
				scope: ext.sourceInfo.scope,
				source: ext.sourceInfo.source,
				hidden: ext.hidden === true,
				toolsCount: ext.tools.size,
				tools: [...ext.tools.keys()],
				commands: [...ext.commands.keys()],
				flagsCount: ext.flags.size,
				shortcutsCount: ext.shortcuts.size,
			})),
			// 未接的官方内置扩展（如 llama.cpp 没有从包根导出）只降级为 info：不弹红、不阻塞会话。
			// 官方一旦导出 builtInExtensions，把对应工厂补进 project/builtin-extensions.ts 即可消掉这条。
			extensionErrors: extResult.errors.map((item) => ({
				...item,
				level: item.error.startsWith("Unknown built-in extension: builtin:")
					? ("info" as const)
					: ("error" as const),
			})),
		};
	}

	/**
	 * 包安装/卸载使用的空闲会话重载实现。
	 * `cwd` 给定 = 只重载该项目下的会话（项目级配置只影响它们）；缺省 = 全局配置，重载全部。
	 *
	 * 预检运行状态并将跳过的会话回报 UI；SDK 的 reload 也会在 shutdown 前拒绝忙碌会话，
	 * 因此预检之后状态变化不会静默中断在途任务。
	 */
	async reloadIdleSessions(cwd: string | undefined): Promise<SessionReloadReport> {
		this.deps.assertRunning();
		const skipped: SessionReloadReport["skipped"] = [];
		let reloaded = 0;
		for (const entry of this.deps.registry.list()) {
			if (entry.readOnly || (cwd && entry.cwd !== cwd)) continue;
			const { isStreaming, isCompacting } = entry.session;
			if (isStreaming || isCompacting) {
				skipped.push({
					sessionId: entry.session.sessionId,
					reason: isStreaming ? "streaming" : "compacting",
				});
				continue;
			}
			try {
				this.deps.assertRunning();
				await entry.session.reload();
				this.deps.mcpOwners.get(entry.modeRef)?.ensurePresent();
				reloaded++;
			} catch (err) {
				log.warn("session reload failed", entry.session.sessionId, err);
				skipped.push({
					sessionId: entry.session.sessionId,
					reason: entry.session.isStreaming
						? "streaming"
						: entry.session.isCompacting
							? "compacting"
							: "failed",
				});
			}
		}
		return { reloaded, skipped };
	}

	async listSubagents(): Promise<SubagentInfo[]> {
		const agents = await discoverAgents(this.deps.options.defaultCwd ?? process.cwd(), {
			projectTrusted: false,
		});
		return agents
			.filter((agent) => agent.source !== "project")
			.map(({ name, description, source, thinking, thinkingWarning, denyWarnings }) => ({
				name,
				description,
				source: source === "builtin" ? "builtin" : "user",
				...(thinking ? { thinking } : {}),
				...(thinkingWarning ? { thinkingWarning } : {}),
				...(denyWarnings ? { denyWarnings } : {}),
			}));
	}
}
