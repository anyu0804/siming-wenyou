import {
	type AgentSession,
	type CreateAgentSessionResult,
	type DefaultResourceLoader,
	getAgentDir,
	type SettingsManager as SettingsManagerType,
} from "@earendil-works/pi-coding-agent";
import type { PermissionMode } from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import type { McpRuntimeStore } from "../mcp/runtime-store";
import type { PermissionConfirm, PermissionModeRef } from "../permissions/extension";
import type { PermissionGate } from "../permissions/gate";
import type { ProjectResourceLoader } from "../project/trust-loader";
import { projectComposerMessage } from "../session/composer-input";
import type { ExtensionDialogHost } from "../session/extension-dialog-host";
import type { SessionHydrationGate } from "../session/hydration-gate";
import type { SessionMediaStore } from "../session/media-store";
import { autoNameSession } from "../session/naming";
import { releaseEntryResources, type SessionRegistry } from "../session/registry";
import { emitSessionShutdown } from "../session/shutdown";
import { measureSessionSwitch } from "../session/switch-diagnostics";
import type { SessionTraces } from "../session/traces";
import type { CacheWarmingSettings } from "../settings/cache-warming";
import { createCompactionRequestPolicy } from "../tools/compaction-guard/request-policy";
import { applySubagentMutex } from "../tools/subagent/mutex";
import type { SessionEvents } from "./events";

const log = createLogger("backend");

interface SessionWiringDeps {
	readonly constructionGates: Set<PermissionGate>;
	readonly channelRoots: WeakMap<PermissionModeRef, string>;
	readonly mcpRuntime: McpRuntimeStore;
	readonly mcpOwners: WeakMap<PermissionModeRef, ReturnType<McpRuntimeStore["owner"]>>;
	getProjectLoader(): ProjectResourceLoader;
	readonly registry: SessionRegistry;
	readonly media: SessionMediaStore;
	readonly cacheWarming: CacheWarmingSettings;
	readonly channelSubs: ChannelSubscriptionRegistry;
	readonly historyGate: SessionHydrationGate;
	readonly channelWatchCleanups: WeakMap<PermissionModeRef, () => void>;
	readonly traces: SessionTraces;
	readonly shutdownFailures: unknown[];
	assertRunning(): void;
	createPermissionGate(): PermissionGate;
	subagentPreferBuiltin(): Promise<boolean>;
	emitEvent: SessionEvents["emitEvent"];
	bindSessionExtensions(session: AgentSession, id: string, cwd: string): Promise<ExtensionDialogHost>;
	historyToken(modeRef: PermissionModeRef): string;
	isStopping(): boolean;
}

/**
 * create/open 共有接线：权限三件套（gate/confirmBridge/modeRef）→ 资源加载 → 会话构造
 * （差异项由 makeSession 提供：create 传 model/tools/thinkingLevel 与新 manager；open 传
 * 既有 manager + tools，model/thinkingLevel 有意不传——SDK 缺省时从会话文件恢复，
 * 传了反而覆盖用户原选择，见 sdk.js 恢复分支）→
 * subagent mutex 通知 → 扩展绑定 → 订阅/注册（gate/dialogs/modeRef 随 entry 单记录）→ trace。
 */
export class SessionWiring {
	constructor(private readonly deps: SessionWiringDeps) {}

	async wireSession(
		cwd: string,
		readOnly: false | undefined,
		makeSession: (deps: {
			gate: PermissionGate;
			getPermissionMode: () => PermissionMode;
			modeRef: PermissionModeRef;
			preferBuiltin: boolean;
			/** 两阶段资源加载（信任决策走 projectLoader 既有链路）；懒执行：makeSession 决定时机 */
			load: () => Promise<{ settingsManager: SettingsManagerType; resourceLoader: DefaultResourceLoader }>;
		}) => Promise<CreateAgentSessionResult>,
		channelRoot?: string,
		sessionOptions?: { wenyouLite?: boolean },
	): Promise<AgentSession> {
		this.deps.assertRunning();
		const gate = this.deps.createPermissionGate();
		this.deps.constructionGates.add(gate);
		const modeRef: PermissionModeRef = { current: "default" };
		if (channelRoot) this.deps.channelRoots.set(modeRef, channelRoot);
		const mcpOwner = this.deps.mcpRuntime.owner(cwd);
		this.deps.mcpOwners.set(modeRef, mcpOwner);
		let candidate: AgentSession | undefined;
		let candidateDialogs: ExtensionDialogHost | undefined;
		let registered = false,
			released = false;
		try {
			// 权限扩展的确认通道直接桥到 gate（携带 kind/suggestDir 元数据，驱动「允许此目录」/持久化）
			const confirmBridge: PermissionConfirm = (title, message, meta) => gate.confirm(title, message, meta);
			// 会话权限模式引用：一律 default 起步（D1：不落盘、不继承），随工厂闭包注入求值链
			let loaded: { settingsManager: SettingsManagerType; resourceLoader: DefaultResourceLoader } | undefined;
			const load = async () => {
				this.deps.assertRunning();
				const endResources = measureSessionSwitch("resourceLoad");
				loaded ??= await this.deps.getProjectLoader().load(cwd, {
					confirm: confirmBridge,
					modeRef,
					mcpObserver: mcpOwner.observer,
					wenyouLite: sessionOptions?.wenyouLite,
				});
				endResources();
				this.deps.assertRunning();
				return loaded;
			};
			const preferBuiltin = await this.deps.subagentPreferBuiltin();
			this.deps.assertRunning();
			const endCreate = measureSessionSwitch("createSession");
			const { session, extensionsResult } = await makeSession({
				gate,
				preferBuiltin,
				load,
				getPermissionMode: () => modeRef.current,
				modeRef,
			});
			endCreate();
			candidate = session;
			mcpOwner.bind(session.sessionId);
			if (!readOnly) session.setCompactionPolicy(createCompactionRequestPolicy(getAgentDir()));
			this.deps.assertRunning();
			const mutex = applySubagentMutex(
				session,
				extensionsResult,
				preferBuiltin && !sessionOptions?.wenyouLite,
			);
			if (mutex.shadowed.length > 0) {
				log.info("third-party subagent tools shadowed", session.sessionId, mutex);
				for (const shadowed of mutex.shadowed) {
					this.deps.emitEvent(session.sessionId, {
						type: "subagent_mutex",
						extensionPath: shadowed.extensionPath,
						tools: shadowed.tools,
					});
				}
			}
			gate.bindSession(session.sessionId);
			const endBind = measureSessionSwitch("bindExtensions");
			const dialogs = await this.deps.bindSessionExtensions(session, session.sessionId, cwd);
			endBind();
			candidateDialogs = dialogs;
			this.deps.assertRunning();
			const unsubscribe = session.subscribe((event) => {
				autoNameSession(
					session,
					event.type === "message_start" || event.type === "message_end"
						? { ...event, message: projectComposerMessage(event.message) }
						: event,
				);
				this.deps.emitEvent(session.sessionId, event, { owner: session });
			});
			this.deps.constructionGates.delete(gate);
			try {
				if (this.deps.registry.has(session.sessionId))
					throw new Error(`Session already registered: ${session.sessionId}`);
				const register = () => {
					this.deps.assertRunning();
					this.deps.registry.add({
						session,
						unsubscribe,
						cwd,
						gate,
						dialogs,
						modeRef,
						readOnly: readOnly || undefined,
					});
					registered = true;
					this.deps.media.openOwner(session.sessionId, modeRef);
				};
				if (readOnly) register();
				else await this.deps.cacheWarming.register(session, register);
				// 这一代开始了：领取新代次（早报过的会话也在这里拿到最终代次；dispose 后重开会是新的一代）
				this.deps.channelSubs.noteSessionOpened(session.sessionId);
			} catch (error) {
				this.deps.historyGate.cancel(session.sessionId, this.deps.historyToken(modeRef));
				try {
					this.deps.channelWatchCleanups.get(modeRef)?.();
				} catch (cleanupError) {
					log.warn("conflicting watcher cleanup failed", session.sessionId, cleanupError);
				} finally {
					this.deps.channelWatchCleanups.delete(modeRef);
				}
				released = true;
				// Release only the new instance: no holder-id cleanup or shutdown emission.
				try {
					releaseEntryResources({ unsubscribe, gate, dialogs });
				} catch (cleanupError) {
					log.warn("conflicting entry cleanup failed", session.sessionId, cleanupError);
				}
				try {
					session.dispose();
				} catch (cleanupError) {
					log.warn("conflicting SDK dispose failed", session.sessionId, cleanupError);
				}
				log.error("session register conflicted; constructed instance disposed", {
					sessionId: session.sessionId,
				});
				throw error;
			}
			if (!readOnly)
				await this.deps.traces.start(session.sessionId, session.sessionManager.getSessionDir(), session);
			this.deps.assertRunning();
			return session;
		} catch (error) {
			mcpOwner.close();
			if (this.deps.constructionGates.delete(gate)) gate.dispose();
			if (candidate && !registered && !released) {
				const unregistered = candidate;
				const attempt = async (cleanup: () => unknown) => {
					try {
						await cleanup();
					} catch (failure) {
						if (this.deps.isStopping()) this.deps.shutdownFailures.push(failure);
						log.warn("unregistered session cleanup failed", failure);
					}
				};
				await attempt(() =>
					this.deps.historyGate.cancel(unregistered.sessionId, this.deps.historyToken(modeRef)),
				);
				await attempt(() => this.deps.channelWatchCleanups.get(modeRef)?.());
				this.deps.channelWatchCleanups.delete(modeRef);
				await attempt(() => candidateDialogs?.dispose());
				await attempt(() => emitSessionShutdown(unregistered));
				await attempt(() => unregistered.dispose());
			}
			throw error;
		} finally {
			this.deps.constructionGates.delete(gate);
		}
	}
}
