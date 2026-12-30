import { randomUUID } from "node:crypto";
import { syncSubscriptions } from "./subscriptions/provider";
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type CreateAgentSessionResult,
	type DefaultResourceLoader,
	type ExtensionError,
	getAgentDir,
	ModelRuntime,
	ProjectTrustStore,
	type SettingsManager as SettingsManagerType,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	AvailableModel,
	ChannelSubscriptionsSnapshot,
	ComposerDocument,
	ContextUsageInfo,
	CreateSessionOptions,
	ExtensionDialogRequest,
	ExtensionDialogResolved,
	ExtensionDialogRespond,
	ExtensionEditorTextEvent,
	ExtensionNotifyEvent,
	ImageInput,
	LoadedResources,
	LoginEventPayload,
	McpConfigListResult,
	McpMutationResult,
	McpServersChangedPayload,
	McpUpsertInput,
	PendingInteractions,
	PermissionAnswer,
	PermissionMode,
	PermissionRequest,
	PermissionResolved,
	QueuedMessages,
	QuotaInfo,
	SessionCloseIntent,
	SessionEvent,
	SessionMediaJob,
	SessionMessage,
	SessionMeta,
	SessionStats,
	SlashCommandInfo,
	SubagentInfo,
	TodoItem,
	TrustAnswer,
	TrustRequest,
	TrustResolved,
	WenyouCanvasEvent,
} from "@percho/shared";
import { ChannelSubscriptionRegistry } from "./channel-subscriptions";
import { Emitter } from "./emitter";
import { createLogger } from "./log";
import { McpRuntimeStore } from "./mcp/runtime-store";
import { PackageAdmin } from "./packages/admin";
import type { PermissionConfirm, PermissionModeRef } from "./permissions/extension";
import type { PermissionGate } from "./permissions/gate";
import { BackendCatalog } from "./pi-backend/catalog";
import { BackendChannels } from "./pi-backend/channels";
import { SessionEvents } from "./pi-backend/events";
import { SessionExtensions, type SessionReloadReport } from "./pi-backend/extensions";
import { RECALLED_MARKER_TYPE, SessionHistory } from "./pi-backend/history";
import { SessionInteractions } from "./pi-backend/interactions";
import { BackendMcp } from "./pi-backend/mcp";
import { MediaMaintenance } from "./pi-backend/media-maintenance";
import { BackendModels } from "./pi-backend/models";
import type { PiBackendOptions } from "./pi-backend/options";
import { SessionCommands } from "./pi-backend/session-commands";
import { SessionDeletion } from "./pi-backend/session-deletion";
import { SessionDisposal } from "./pi-backend/session-disposal";
import { SessionOpener } from "./pi-backend/session-open";
import { SessionWiring } from "./pi-backend/session-wiring";
import { walkProjectFiles } from "./project/files";
import { ProjectResourceLoader } from "./project/trust-loader";
import type { SessionArchiveService } from "./session/archive";
import { SessionCatalog } from "./session/catalog";
import { composerQueueText } from "./session/composer-input";
import type { ExtensionDialogHost } from "./session/extension-dialog-host";
import { SessionFileOperations } from "./session/file-operations";
import { SessionHistoryPager } from "./session/history-pager";
import { SessionHydrationGate } from "./session/hydration-gate";
import type { LiveTranscript } from "./session/live-transcript";
import { SessionMediaStore } from "./session/media-store";
import { EventRateTracker } from "./session/rates";
import { ReadOnlySessionView } from "./session/read-only-view";
import { type EventForwarder, type RegisteredSession, SessionRegistry } from "./session/registry";
import { KeyedSingleFlight } from "./session/single-flight";
import { SessionSourceSnapshots } from "./session/source-snapshot";
import { StreamGuard } from "./session/stream-guard";
import { SessionTraces } from "./session/traces";
import { CacheWarmingSettings } from "./settings/cache-warming";
import { readCodemodeConfig, writeCodemodeEnabled, writeCodemodeOnly } from "./settings/codemode";
import { ModelPrefsService } from "./settings/model-prefs";
import type { makeChannelsExtension } from "./tools/channels/extension";
import type { ChannelService } from "./tools/channels/service";
import type { makeCompactionGuardExtension } from "./tools/compaction-guard";
import type { makeEvapExtension } from "./tools/context-evaporation";
import type { SubagentRunHandle } from "./tools/subagent/runner";
import type { makeTodoReminderExtension } from "./tools/todo-reminder";
import { type makeWenyouExtension, WenyouService } from "./wenyou";

const log = createLogger("backend");

export type { PiBackendOptions } from "./pi-backend/options";

/**
 * PiBackend：pi SDK 的唯一适配层（门面）。不依赖 Electron，
 * 主进程与（未来的）独立 server 均可复用。
 * 共享的会话资源在这里创建。延迟初始化的服务和跨模块调用通过回调访问当前实例。
 */
export class PiBackend {
	private readonly registry = new SessionRegistry();
	private readonly cacheWarming = new CacheWarmingSettings(getAgentDir, () =>
		this.registry
			.list()
			.filter((entry) => !entry.readOnly)
			.map((entry) => entry.session),
	);
	private stopping = false;
	private shutdownPromise?: Promise<void>;
	private readonly creationFlights = new Set<Promise<unknown>>();
	private readonly constructionGates = new Set<PermissionGate>();
	private readonly constructionDialogs = new Set<ExtensionDialogHost>();
	private readonly shutdownFailures: unknown[] = [];
	private shutdownAborts: Promise<PromiseSettledResult<void>[]> = Promise.resolve([]);
	private readonly sessionDisposals = new WeakMap<RegisteredSession, Promise<void>>();
	private readonly archiveFrozen = new WeakSet<RegisteredSession>();
	private readonly shutdownErrors = new WeakMap<AgentSession, ExtensionError[]>();
	/** open 的 single-flight（key = 规范化绝对路径）：同文件并发 open 共享一次构造（spec D4） */
	private readonly openFlights = new KeyedSingleFlight<SessionMeta>();
	/** 频道订阅的界面快照与版本。 */
	private readonly channelSubs = new ChannelSubscriptionRegistry((id) => this.registry.has(id));
	private readonly channelServices = new Map<string, ChannelService>();
	private readonly channelRoots = new WeakMap<PermissionModeRef, string>();

	private readonly catalogEmitter = new Emitter<import("@percho/shared").SessionCatalogChange>();
	private sessionCatalog?: SessionCatalog;
	private readonly deletingSessions = new Set<string>();

	/** 用户级模型可见性与子代理模型偏好（独立于 CLI 共用 settings.json）。readonly 直暴露 */
	readonly modelPrefs = new ModelPrefsService(join(getAgentDir(), "model-prefs.json"));
	/** 社区包管理；项目相关操作由门面绑定会话上下文。 */
	readonly packages: PackageAdmin;
	private readonly eventEmitter = new Emitter<{ sessionId: string; event: SessionEvent; sequence: number }>();
	private readonly loginEmitter = new Emitter<LoginEventPayload>();
	private readonly wenyouCanvasEmitter = new Emitter<WenyouCanvasEvent>();
	/** 司命 (Siming) 领域服务（多群采集/L0-L2记忆/国策文书+.docx/双屏图集/档案发包） */
	readonly wenyou = new WenyouService((event) => this.wenyouCanvasEmitter.emit(event));
	/** MCP 运行态变化（spec §4.8.1：面板刷新用） */
	private readonly mcpServersChangedEmitter = new Emitter<McpServersChangedPayload>();
	private readonly mcpRuntime = new McpRuntimeStore((snapshot) =>
		this.mcpServersChangedEmitter.emit(snapshot),
	);
	private readonly mcpOwners = new WeakMap<PermissionModeRef, ReturnType<McpRuntimeStore["owner"]>>();

	/** 项目信任决策记录（~/.percho/agent/trust.json，Percho 私有）+ 信任请求门控 */
	private readonly trustStore = new ProjectTrustStore(getAgentDir());
	/** 会话事件 trace（JSONL，跨项目共享 8 GiB 盘限与 30 天保留，离线可重放） */
	private readonly traces = new SessionTraces({ agentDir: getAgentDir() });
	private readonly streamGuard = new StreamGuard();
	private readonly historyGate = new SessionHydrationGate();
	private readonly historyTokens = new WeakMap<PermissionModeRef, string>();
	private readonly sourceSnapshots = new SessionSourceSnapshots();
	private readonly historyPager = new SessionHistoryPager();
	private readonly media: SessionMediaStore;
	private readonly fileOperations = new SessionFileOperations(async (files, kind) => {
		if (
			(!this.options.localSessionPaths && !this.options.maintenanceSessionRoot) ||
			kind.startsWith("media-")
		)
			return;
		for (const file of files)
			await this.maintenance.transactionService().assertOpenAllowed(this.fileOperations.key(file));
	});
	/**
	 * 频道 watcher 的会话级清理（按 modeRef 键控）。
	 * ❗SDK 的 `dispose()` **不发 `session_shutdown`**（pi 1.0.4），所以 disposeSession 里除了
	 * emit 该事件（见 `session/shutdown.ts`）仍显式调这里 —— 两道都触发时 cleanup 幂等，重复无害。
	 */
	private readonly channelWatchCleanups = new WeakMap<PermissionModeRef, () => void>();
	/** 每会话事件速率（60s 窗口；心跳/临终快照数据源） */
	private readonly eventRates = new EventRateTracker();
	private modelRuntime: ModelRuntime | undefined;
	private modelPromise: Promise<ModelRuntime> | undefined;
	private readonly models = new BackendModels({
		getModelRuntime: () => this.getModelRuntime(),
		loginEmitter: this.loginEmitter,
		getModelPrefs: () => this.modelPrefs,
		requireWritable: (sessionId) => this.requireWritable(sessionId),
		assertRunning: () => this.assertRunning(),
	});
	readonly settings = this.models.settings;
	readonly login = this.models.login;

	/** 项目资源两阶段加载 + 信任决策 */
	private readonly projectLoader: ProjectResourceLoader;

	private readonly runningSubagents = new Map<string, SubagentRunHandle>();

	private readonly liveTranscripts = new Map<string, LiveTranscript>();

	/** 撤回的 custom entry 标记类型：追加在回退点后使 leaf 移动落盘持久（重启后撤回仍生效） */
	static readonly RECALLED_MARKER_TYPE = RECALLED_MARKER_TYPE;

	private readonly interactions: SessionInteractions;
	private readonly channels: BackendChannels;
	private readonly catalog: BackendCatalog;
	private readonly maintenance: MediaMaintenance;
	private readonly events: SessionEvents;
	private readonly extensions: SessionExtensions;
	private readonly wiring: SessionWiring;
	private readonly opening: SessionOpener;
	private readonly closing: SessionDisposal;
	private readonly deletion: SessionDeletion;
	private readonly commands: SessionCommands;
	private readonly history: SessionHistory;
	private readonly mcp: BackendMcp;

	constructor(private readonly options: PiBackendOptions = {}) {
		this.media = options.sessionMediaStore ?? new SessionMediaStore(join(getAgentDir(), "media"));
		this.packages = new PackageAdmin({
			reloadIdleSessions: (cwd) => this.reloadIdleSessions(cwd),
			defaultCwd: options.defaultCwd,
		});
		this.interactions = new SessionInteractions({
			getPendingPermissionRequests: () => this.getPendingPermissionRequests(),
			registry: this.registry,
			constructionDialogs: this.constructionDialogs,
			shutdownErrors: this.shutdownErrors,
			traces: this.traces,
		});
		this.projectLoader = new ProjectResourceLoader({
			trustStore: this.trustStore,
			ask: (dir, opts) => this.interactions.trustGate.ask(dir, opts),
			canAsk: () => this.interactions.canAskTrust(),
			buildExtensions: (cwd, confirm, modeRef, extOptions) =>
				this.buildExtensionFactories(cwd, confirm, modeRef, extOptions),
			projectTrust: options.projectTrust,
			desktopIntegration: options.desktopIntegration,
			openUrl: options.openExternal,
		});

		const runtime = {
			registry: this.registry,
			options,
			assertRunning: () => this.assertRunning(),
			isStopping: () => this.stopping,
		};
		const storage = {
			media: this.media,
			fileOperations: this.fileOperations,
			channelSubs: this.channelSubs,
		};
		const activity = {
			runningSubagents: this.runningSubagents,
			liveTranscripts: this.liveTranscripts,
			streamGuard: this.streamGuard,
			eventRates: this.eventRates,
			traces: this.traces,
		};
		const hydration = {
			historyGate: this.historyGate,
			historyToken: (modeRef: PermissionModeRef) => this.historyToken(modeRef),
		};
		const access = {
			requireSession: (sessionId: string) => this.requireSession(sessionId),
			requireWritable: (sessionId: string) => this.requireWritable(sessionId),
		};
		const archiveAccess = {
			archives: () => this.archives(),
			getChannelHost: () => this.channels.getChannelHost(),
		};

		this.channels = new BackendChannels({
			...storage,
			channelServices: this.channelServices,
			assertRunning: () => this.assertRunning(),
			channelServiceAtRoot: (root) => this.channelServiceAtRoot(root),
			registry: this.registry,
			recoverChannelDeletes: () => this.recoverChannelDeletes(),
			channelRoots: this.channelRoots,
			getChannelSubscriptions: (sessionId) => this.getChannelSubscriptions(sessionId),
			trustStore: this.trustStore,
			channelService: (...args) => this.channelService(...args),
		});
		this.catalog = new BackendCatalog({
			...runtime,
			...storage,
			...archiveAccess,
			getSessionCatalog: () => this.getSessionCatalog(),
			getLoadedSessions: () => this.getLoadedSessions(),
			deleteSession: (sessionId, sessionFile) => this.deleteSession(sessionId, sessionFile),
			creationFlights: this.creationFlights,
			getPendingInteractions: () => this.getPendingInteractions(),
			sessionDisposals: this.sessionDisposals,
			constructionGates: this.constructionGates,
			disposeSessionStrict: (entry) => this.disposeSessionStrict(entry),
			channelServiceForFile: (...args) => this.channelServiceForFile(...args),
			requireWritable: (sessionId) => this.requireWritable(sessionId),
		});
		this.maintenance = new MediaMaintenance({
			...runtime,
			...storage,
			runningSubagents: this.runningSubagents,
			getSessionMediaJob: (jobId) => this.getSessionMediaJob(jobId),
		});
		this.events = new SessionEvents({
			...activity,
			emitEvent: (...args) => this.emitEvent(...args),
			registry: this.registry,
			sourceOwner: (entry) => this.sourceOwner(entry),
			sourceSnapshots: this.sourceSnapshots,
			currentCatalog: () => this.sessionCatalog,
			eventEmitter: this.eventEmitter,
			abort: (sessionId) => this.abort(sessionId),
		});
		this.extensions = new SessionExtensions({
			...runtime,
			...activity,
			media: this.media,
			sessionDisposals: this.sessionDisposals,
			getModelRuntime: () => this.getModelRuntime(),
			getModelPrefs: () => this.modelPrefs,
			deletingSessions: this.deletingSessions,
			emitSubagentEvent: (...args) => this.emitSubagentEvent(...args),
			wenyou: this.wenyou,
			channelRoots: this.channelRoots,
			channelService: (...args) => this.channelService(...args),
			trustStore: this.trustStore,
			channelSubs: this.channelSubs,
			refreshChannelPeers: (...args) => this.refreshChannelPeers(...args),
			channelWatchCleanups: this.channelWatchCleanups,
			requireSession: (sessionId) => this.requireSession(sessionId),
			getProjectLoader: () => this.projectLoader,
			extensionDisplayName: (path) => this.extensionDisplayName(path),
			mcpOwners: this.mcpOwners,
		});
		this.wiring = new SessionWiring({
			...runtime,
			...hydration,
			createPermissionGate: () => this.interactions.createPermissionGate(),
			constructionGates: this.constructionGates,
			channelRoots: this.channelRoots,
			mcpRuntime: this.mcpRuntime,
			mcpOwners: this.mcpOwners,
			getProjectLoader: () => this.projectLoader,
			subagentPreferBuiltin: () => this.subagentPreferBuiltin(),
			emitEvent: (...args) => this.emitEvent(...args),
			bindSessionExtensions: (...args) => this.bindSessionExtensions(...args),
			media: this.media,
			cacheWarming: this.cacheWarming,
			channelSubs: this.channelSubs,
			channelWatchCleanups: this.channelWatchCleanups,
			traces: this.traces,
			shutdownFailures: this.shutdownFailures,
		});
		this.opening = new SessionOpener({
			...runtime,
			getModelRuntime: () => this.getModelRuntime(),
			currentProjectDeletion: () => this.catalog.projectDeletion,
			wenyou: this.wenyou,
			getModelPrefs: () => this.modelPrefs,
			wireSession: (...args) => this.wireSession(...args),
			buildCustomTools: (...args) => this.buildCustomTools(...args),
			getChannelHost: () => this.channels.getChannelHost(),
			disposeSession: (entry) => this.disposeSession(entry),
			toMetaOrThrow: (sessionId) => this.toMetaOrThrow(sessionId),
			fileOperations: this.fileOperations,
			sessionDisposals: this.sessionDisposals,
			catalogMeta: (meta) => this.catalogMeta(meta),
			sourceSnapshots: this.sourceSnapshots,
			deletingSessions: this.deletingSessions,
			runningSubagents: this.runningSubagents,
			historyToken: (modeRef) => this.historyToken(modeRef),
		});
		this.closing = new SessionDisposal({
			...storage,
			...activity,
			...hydration,
			registry: this.registry,
			archiveFrozen: this.archiveFrozen,
			currentArchive: () => this.catalog.archiveService,
			sessionDisposals: this.sessionDisposals,
			disposeSession: (entry) => this.disposeSession(entry),
			mcpOwners: this.mcpOwners,
			sourceSnapshots: this.sourceSnapshots,
			sourceOwner: (entry) => this.sourceOwner(entry),
			channelWatchCleanups: this.channelWatchCleanups,
			shutdownErrors: this.shutdownErrors,
			isStopping: () => this.stopping,
		});
		this.deletion = new SessionDeletion({
			...runtime,
			...storage,
			...archiveAccess,
			sessionDisposals: this.sessionDisposals,
			archiveFrozen: this.archiveFrozen,
			getSessionCatalog: () => this.getSessionCatalog(),
			deletingSessions: this.deletingSessions,
			deleteSessionUnlocked: (...args) => this.deleteSessionUnlocked(...args),
			currentCatalog: () => this.sessionCatalog,
			runningSubagents: this.runningSubagents,
			currentProjectDeletion: () => this.catalog.projectDeletion,
			channelServiceForFile: (...args) => this.channelServiceForFile(...args),
			disposeSession: (entry) => this.disposeSession(entry),
			sourceSnapshots: this.sourceSnapshots,
			traces: this.traces,
		});
		this.commands = new SessionCommands({
			...runtime,
			...access,
			runningSubagents: this.runningSubagents,
		});
		this.history = new SessionHistory({
			...runtime,
			...access,
			...archiveAccess,
			...hydration,
			liveTranscripts: this.liveTranscripts,
			historyPager: this.historyPager,
			sourceSnapshots: this.sourceSnapshots,
			catalogMeta: (meta) => this.catalogMeta(meta),
			sessionDisposals: this.sessionDisposals,
			media: this.media,
			sourceOwner: (entry) => this.sourceOwner(entry),
			runningSubagents: this.runningSubagents,
			getSessionMessages: (sessionId) => this.getSessionMessages(sessionId),
			findUnloadedSessionFile: (id, cwd) => this.catalog.findUnloadedSessionFile(id, cwd),
			fileOperations: this.fileOperations,
			archiveFrozen: this.archiveFrozen,
			openSession: (filePath) => this.openSession(filePath),
		});
		this.mcp = new BackendMcp({
			...runtime,
			mcpRuntime: this.mcpRuntime,
			getMcpConfig: (options) => this.getMcpConfig(options),
			sessionDisposals: this.sessionDisposals,
			trustStore: this.trustStore,
		});
	}

	assertRunning(): void {
		if (this.stopping) throw new Error("BACKEND_STOPPING: no new work is accepted");
	}
	private trackCreation<T>(work: () => Promise<T>): Promise<T> {
		this.assertRunning();
		const promise = Promise.resolve().then(() => {
			this.assertRunning();
			return work();
		});
		this.creationFlights.add(promise);
		void promise.then(
			() => this.creationFlights.delete(promise),
			() => this.creationFlights.delete(promise),
		);
		return promise;
	}
	/** Synchronous fence before awaiting any cleanup or in-flight request. */
	beginShutdown(): void {
		if (this.stopping) return;
		this.stopping = true;
		void this.stopChannels();
		const attempt = (work: () => void) => {
			try {
				work();
			} catch (error) {
				this.shutdownFailures.push(error);
			}
		};
		attempt(() => this.interactions.trustGate.dispose());
		attempt(() => this.login.dispose());
		attempt(() => this.historyGate.dispose());
		attempt(() => this.sourceSnapshots.dispose());
		for (const gate of this.constructionGates) attempt(() => gate.dispose());
		this.constructionGates.clear();
		for (const host of this.constructionDialogs) attempt(() => host.dispose());
		for (const entry of this.registry.list()) {
			attempt(() => this.closing.beforeSessionShutdown(entry));
			attempt(() => entry.gate.dispose());
			attempt(() => entry.dialogs.dispose());
			if (!entry.readOnly) attempt(() => entry.session.clearQueue());
		}
		this.shutdownAborts = Promise.allSettled(
			this.registry.list().map((entry) => Promise.resolve().then(() => entry.session.abort())),
		);
	}
	/** Remote host awaits SDK shutdown before disposing contexts. Failures retain host ownership. */
	shutdown(): Promise<void> {
		this.beginShutdown();
		this.shutdownPromise ??= (async () => {
			await Promise.allSettled([...this.creationFlights]);
			const entries = this.registry.list();
			const aborted = await this.shutdownAborts;
			const disposed = await Promise.allSettled(entries.map((entry) => this.disposeSession(entry)));
			for (const result of [...aborted, ...disposed])
				if (result.status === "rejected") this.shutdownFailures.push(result.reason);
			const channels = await this.stopChannels();
			// Callers may remove private storage after shutdown; worker exit must precede that.
			const workers = await Promise.allSettled([
				this.sessionCatalog?.dispose(),
				this.maintenance.mediaMaintenance?.dispose(),
				this.traces.disposeAll(),
			]);
			for (const result of [...channels, ...workers])
				if (result.status === "rejected") this.shutdownFailures.push(result.reason);
			this.dispose();
			if (this.shutdownFailures.length)
				throw new AggregateError(this.shutdownFailures, "Remote SDK shutdown did not complete cleanly");
		})();
		return this.shutdownPromise;
	}

	dispose(): void {
		this.stopping = true;
		void this.stopChannels().then((results) => {
			for (const result of results)
				if (result.status === "rejected") log.warn("Channel shutdown failed", result.reason);
		});
		void this.sessionCatalog?.dispose().catch((error) => log.warn("catalog shutdown failed", error));
		void this.maintenance.mediaMaintenance
			?.dispose()
			.catch((error) => log.warn("maintenance shutdown failed", error));
		for (const child of this.runningSubagents.values()) {
			void child.abort().catch((error) => log.warn("subagent shutdown abort failed", error));
			child.dispose();
		}
		this.registry.disposeAll({
			beforeShutdown: (entry) => {
				this.closing.beforeSessionShutdown(entry);
			},
			afterDispose: (entry) => {
				const id = entry.session.sessionId;
				try {
					this.historyGate.cancel(id, this.historyToken(entry.modeRef));
				} catch (error) {
					log.warn("history cancel failed", id, error);
				}
				this.closing.afterSessionDispose(entry);
			},
		});
		this.historyGate.dispose();
		this.sourceSnapshots.dispose();
		this.eventEmitter.clear();
		this.interactions.clearPermissionListeners();
		this.loginEmitter.clear();
		this.interactions.clearExtensionListeners();
		this.interactions.trustGate.dispose();
		this.login.dispose();
		void this.traces.disposeAll();
		log.info("backend disposed");
	}

	async init(): Promise<void> {
		this.traces.initialize();
		await this.getModelRuntime();
	}

	private requireSession(sessionId: string) {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		if (this.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		return entry;
	}

	/** 只读会话（subagent 产物检视）写操作统一守卫；可写时返回 entry */
	private requireWritable(sessionId: string) {
		this.assertRunning();
		const entry = this.requireSession(sessionId);
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		if (this.catalog.projectDeletion?.isDeleting(entry.cwd))
			throw new Error("Project deletion is in progress");
		return entry;
	}

	private catalogMeta(meta: SessionMeta): SessionMeta {
		const state = meta.sessionFile
			? this.catalog.archiveService?.peek(meta.sessionId, meta.sessionFile)
			: undefined;
		return state
			? {
					...meta,
					archiveRevision: state.revision,
					archivedAt: state.archived ? state.archivedAt : undefined,
					archiveCleanupPending: state.cleanupPending,
				}
			: meta;
	}
	private toMetaOrThrow(sessionId: string): SessionMeta {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		return this.catalogMeta(this.registry.toMeta(entry));
	}
	hasLoadedSession(sessionId: string): boolean {
		return this.registry.has(sessionId);
	}
	getLoadedSessions(): import("@percho/shared").LoadedSessionSummary[] {
		return this.registry.list().map((entry) => ({
			meta: this.catalogMeta(this.registry.toMeta(entry)),
			sequence: this.getSessionEventSequence(entry.session.sessionId),
			followUpQueue: entry.session.getFollowUpMessages().map(composerQueueText),
			permissionMode: entry.modeRef.current,
			streaming: entry.session.isStreaming,
			compacting: entry.session.isCompacting,
			compactionPause: entry.session.compactionPause,
		}));
	}

	createSession(options: CreateSessionOptions): Promise<SessionMeta> {
		if (this.catalog.projectDeletion?.isDeleting(options.cwd || this.options.defaultCwd || process.cwd()))
			throw new Error("Project deletion is in progress");
		return this.trackCreation(() => this.opening.createSessionOnce(options));
	}

	/**
	 * 打开会话（幂等 + single-flight，spec D4）：
	 * - key = 规范化绝对路径 → 同一文件并发 open 共享一次构造；
	 * - 已在 registry 的 sessionId 直接返回现有 entry 的最新 meta，**不构造第二实例**
	 *   （短路在资源加载/扩展构造之前，重复 open 不再重复 subscribe/trace）；
	 * - 失败（含构造失败）必清 in-flight key → 可重试。
	 */
	async openSession(filePath: string): Promise<SessionMeta> {
		const key = this.options.localSessionPaths?.resolveFile(filePath) ?? resolve(filePath);
		return this.trackCreation(() =>
			this.openFlights.run(this.fileOperations.key(key), () =>
				this.fileOperations.run([key], "open", async () => {
					await (await this.archives()).assertOpen(key);
					return this.opening.openSessionOnce(key);
				}),
			),
		);
	}
	private wireSession(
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
		return this.wiring.wireSession(cwd, readOnly, makeSession, channelRoot, sessionOptions);
	}

	closeSession(sessionId: string, intent: SessionCloseIntent = "user"): Promise<{ closed: boolean }> {
		return this.closing.closeSession(sessionId, intent);
	}
	private disposeSessionStrict(entry: RegisteredSession): Promise<void> {
		return this.closing.disposeSessionStrict(entry);
	}
	private disposeSession(entry: RegisteredSession): Promise<void> {
		return this.closing.disposeSession(entry);
	}

	deleteSession(sessionId: string, sessionFile?: string): Promise<void> {
		return this.deletion.deleteSession(sessionId, sessionFile);
	}
	private deleteSessionUnlocked(
		sessionId: string,
		sessionFile?: string,
		expectedEntry?: RegisteredSession,
		archiveOperationId?: string,
	): Promise<string> {
		return this.deletion.deleteSessionUnlocked(sessionId, sessionFile, expectedEntry, archiveOperationId);
	}

	getSessionCatalog(): SessionCatalog {
		this.sessionCatalog ??= new SessionCatalog({
			sessionsDir: join(getAgentDir(), "sessions"),
			indexPath: join(getAgentDir(), "session-catalog.sqlite"),
			onChange: (change) => this.catalogEmitter.emit(change),
		});
		return this.sessionCatalog;
	}
	onSessionCatalogChanged(
		handler: (change: import("@percho/shared").SessionCatalogChange) => void,
	): () => void {
		return this.catalogEmitter.subscribe(handler);
	}

	previewSessionProjectDeletion(
		cwd: string,
	): Promise<import("@percho/shared").SessionProjectDeletionPreview> {
		return this.catalog.previewSessionProjectDeletion(cwd);
	}
	deleteSessionProject(
		cwd: string,
		token: string,
	): Promise<import("@percho/shared").SessionProjectDeletionResult> {
		return this.catalog.deleteSessionProject(cwd, token);
	}
	private archives(): Promise<SessionArchiveService> {
		return this.catalog.archives();
	}
	querySessionProjects(): Promise<import("@percho/shared").SessionCatalogProjects> {
		return this.catalog.querySessionProjects();
	}
	querySessionCatalog(
		query: import("@percho/shared").SessionCatalogQuery,
	): Promise<import("@percho/shared").SessionCatalogPage> {
		return this.catalog.querySessionCatalog(query);
	}
	verifySessionCatalog(
		references: import("@percho/shared").SessionCatalogReference[],
	): Promise<import("@percho/shared").SessionCatalogVerification[]> {
		return this.catalog.verifySessionCatalog(references);
	}
	archiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		return this.catalog.archiveSession(input);
	}
	unarchiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		return this.catalog.unarchiveSession(input);
	}
	listSessions(cwd?: string): Promise<SessionMeta[]> {
		return this.catalog.listSessions(cwd);
	}
	listAllSessions(): Promise<SessionMeta[]> {
		return this.catalog.listAllSessions();
	}
	setSessionName(sessionId: string, name: string, cwd?: string): Promise<void> {
		return this.catalog.setSessionName(sessionId, name, cwd);
	}

	private stopChannels(): Promise<PromiseSettledResult<void>[]> {
		return this.channels.stopChannels();
	}
	private channelServiceAtRoot(root: string): ChannelService {
		return this.channels.channelServiceAtRoot(root);
	}
	private recoverChannelDeletes(): Promise<void> {
		return this.channels.recoverChannelDeletes();
	}
	private channelService(cwd: string, rootOverride?: string, readOnly = false): Promise<ChannelService> {
		return this.channels.channelService(cwd, rootOverride, readOnly);
	}
	private refreshChannelPeers(
		sessionId: string,
		cwd: string,
		modeRef: PermissionModeRef | undefined,
	): Promise<void> {
		return this.channels.refreshChannelPeers(sessionId, cwd, modeRef);
	}
	private channelServiceForFile(
		file: string,
		fallbackCwd?: string,
		sessionId?: string,
	): Promise<ChannelService> {
		return this.channels.channelServiceForFile(file, fallbackCwd, sessionId);
	}
	reportChannelSubscriptions(sessionId: string, topics: ReadonlySet<string>): void {
		this.channels.reportChannelSubscriptions(sessionId, topics);
	}
	getChannelSubscriptions(sessionId: string): Promise<ChannelSubscriptionsSnapshot> {
		return this.channels.getChannelSubscriptions(sessionId);
	}
	onChannelSubscriptionsChanged(handler: (snapshot: ChannelSubscriptionsSnapshot) => void): () => void {
		return this.channels.onChannelSubscriptionsChanged(handler);
	}
	getChannelSubscriptionSessionIds(): string[] {
		return this.channels.getChannelSubscriptionSessionIds();
	}
	getChannelWatchConfig(): { enabled: boolean } {
		return this.channels.getChannelWatchConfig();
	}
	setChannelWatchEnabled(enabled: boolean): void {
		this.channels.setChannelWatchEnabled(enabled);
	}

	private historyToken(modeRef: PermissionModeRef): string {
		let token = this.historyTokens.get(modeRef);
		if (!token) {
			token = randomUUID();
			this.historyTokens.set(modeRef, token);
		}
		return token;
	}

	private sourceOwner(entry: RegisteredSession): object {
		return entry.session instanceof ReadOnlySessionView ? entry.session.sourceOwner : entry;
	}

	getSessionSourceStats() {
		return this.sourceSnapshots.stats();
	}
	getSessionHistoryStats() {
		return this.historyPager.stats();
	}

	getSessionBaseline(
		sessionId: string,
		options: { imageMode?: "references"; historyTurns?: number } = {},
	): import("@percho/shared").SessionBaseline {
		return this.history.getSessionBaseline(sessionId, options);
	}
	getSessionNavigation(sessionId: string): import("@percho/shared").SessionNavigation {
		return this.history.getSessionNavigation(sessionId);
	}
	getSessionHistoryPage(sessionId: string, cursor: string): import("@percho/shared").SessionHistoryPage {
		return this.history.getSessionHistoryPage(sessionId, cursor);
	}
	exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		return this.history.exportSession(sessionId, format);
	}
	markSessionHistoryReady(sessionId: string, hydrationToken?: string): void {
		this.history.markSessionHistoryReady(sessionId, hydrationToken);
	}
	getSessionMessages(
		sessionId: string,
		options: { imageMode?: "references" } = {},
	): Promise<SessionMessage[]> {
		return this.history.getSessionMessages(sessionId, options);
	}
	getSessionImage(
		sessionId: string,
		imageId: string,
		revision: string,
	): Promise<ImageInput & { byteLength: number }> {
		return this.history.getSessionImage(sessionId, imageId, revision);
	}
	peekSessionMessages(sessionId: string, cwd?: string): Promise<SessionMessage[] | null> {
		return this.history.peekSessionMessages(sessionId, cwd);
	}
	getTodos(sessionId: string): Promise<TodoItem[]> {
		return this.history.getTodos(sessionId);
	}
	forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta> {
		return this.history.forkSession(sessionId, ref);
	}
	recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{ text: string; images: ImageInput[]; document?: ComposerDocument }> {
		return this.history.recallMessage(sessionId, ref);
	}

	startSessionMediaPreview(sessionFile: string) {
		return this.maintenance.startSessionMediaPreview(sessionFile);
	}
	getSessionMediaJob(jobId: string): Promise<SessionMediaJob> {
		return this.maintenance.getSessionMediaJob(jobId);
	}
	cancelSessionMediaJob(jobId: string) {
		return this.maintenance.cancelSessionMediaJob(jobId);
	}
	getSessionMediaTransaction(requestId: string) {
		return this.maintenance.getSessionMediaTransaction(requestId);
	}
	getSessionMediaMaintenance(sessionFile: string) {
		return this.maintenance.getSessionMediaMaintenance(sessionFile);
	}
	startSessionMediaCompaction(input: {
		requestId: string;
		sessionFile: string;
		expectedHash: string;
		confirmed: boolean;
	}) {
		return this.maintenance.startSessionMediaCompaction(input);
	}
	startSessionMediaRestore(requestId: string, compactionRequestId: string, confirmed: boolean) {
		return this.maintenance.startSessionMediaRestore(requestId, compactionRequestId, confirmed);
	}
	resumeSessionMediaJob(requestId: string, confirmed: boolean) {
		return this.maintenance.resumeSessionMediaJob(requestId, confirmed);
	}
	abandonSessionMediaJob(requestId: string, confirmed: boolean) {
		return this.maintenance.abandonSessionMediaJob(requestId, confirmed);
	}

	prompt(sessionId: string, text: string, images?: ImageInput[], document?: ComposerDocument): Promise<void> {
		return this.commands.prompt(sessionId, text, images, document);
	}
	retryLastFailedTurn(sessionId: string, ref: { timestamp: number; entryId: string }): Promise<void> {
		return this.commands.retryLastFailedTurn(sessionId, ref);
	}
	abort(sessionId: string): Promise<void> {
		return this.commands.abort(sessionId);
	}
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only" {
		return this.commands.checkSessionWritable(sessionId);
	}
	clearQueue(sessionId: string): Promise<QueuedMessages> {
		return this.commands.clearQueue(sessionId);
	}
	getFollowUpMessages(sessionId: string): Promise<string[]> {
		return this.commands.getFollowUpMessages(sessionId);
	}
	compact(sessionId: string, customInstructions?: string): Promise<void> {
		return this.commands.compact(sessionId, customInstructions);
	}
	getStats(sessionId: string): Promise<SessionStats> {
		return this.commands.getStats(sessionId);
	}
	listActiveSessionRuntime(): { sessionId: string; streaming: boolean; compacting: boolean }[] {
		return this.commands.listActiveSessionRuntime();
	}
	getContextUsage(sessionId: string): Promise<ContextUsageInfo | null> {
		return this.commands.getContextUsage(sessionId);
	}

	getTraceStats() {
		return this.traces.snapshot();
	}

	onWenyouCanvasEvent(handler: (payload: WenyouCanvasEvent) => void): () => void {
		return this.wenyouCanvasEmitter.subscribe(handler);
	}

	setViewedSubagent(sessionId?: string): void {
		this.events.setViewedSubagent(sessionId);
	}
	private emitSubagentEvent(sessionId: string, event: SessionEvent, abort: () => Promise<void>): void {
		this.events.emitSubagentEvent(sessionId, event, abort);
	}
	getSessionEventSequence(sessionId: string): number {
		return this.events.getSessionEventSequence(sessionId);
	}
	private emitEvent(
		sessionId: string,
		event: SessionEvent,
		options: { forward?: boolean; recordTrace?: boolean; abort?: () => Promise<void>; owner?: object } = {},
	): void {
		this.events.emitEvent(sessionId, event, options);
	}
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }> {
		return this.events.getEventRates();
	}
	onEvent(handler: (sessionId: string, event: SessionEvent, sequence?: number) => void): () => void {
		return this.events.onEvent(handler);
	}

	/** 全部未决权限请求的只读快照（LAN Observer 等被动观察者用）。 */
	/** 全部未决权限请求快照（含 requestId；LAN 观察/远程应答与桌面共用） */
	getPendingPermissionRequests(): PermissionRequest[] {
		return this.registry.list().flatMap(({ gate }) => gate.listPending());
	}

	getPendingInteractions(): PendingInteractions {
		return this.interactions.getPendingInteractions();
	}
	private bindSessionExtensions(
		session: AgentSession,
		sessionId: string,
		cwd: string,
	): Promise<ExtensionDialogHost> {
		return this.interactions.bindSessionExtensions(session, sessionId, cwd);
	}
	onPermissionRequest(handler: (req: PermissionRequest) => void): () => void {
		return this.interactions.onPermissionRequest(handler);
	}
	onPermissionResolved(handler: (result: PermissionResolved) => void): () => void {
		return this.interactions.onPermissionResolved(handler);
	}
	onTrustResolved(handler: (event: TrustResolved) => void): () => void {
		return this.interactions.onTrustResolved(handler);
	}
	onTrustRequest(handler: (req: TrustRequest) => void): () => void {
		return this.interactions.onTrustRequest(handler);
	}
	onExtensionDialogRequest(handler: (req: ExtensionDialogRequest) => void): () => void {
		return this.interactions.onExtensionDialogRequest(handler);
	}
	onExtensionDialogResolved(handler: (result: ExtensionDialogResolved) => void): () => void {
		return this.interactions.onExtensionDialogResolved(handler);
	}
	onExtensionNotify(handler: (event: ExtensionNotifyEvent) => void): () => void {
		return this.interactions.onExtensionNotify(handler);
	}
	onExtensionEditorText(handler: (event: ExtensionEditorTextEvent) => void): () => void {
		return this.interactions.onExtensionEditorText(handler);
	}
	respondExtensionDialog(requestId: string, answer: ExtensionDialogRespond): void {
		this.interactions.respondExtensionDialog(requestId, answer);
	}
	respondPermission(requestId: string, answer: PermissionAnswer): void {
		this.interactions.respondPermission(requestId, answer);
	}
	getPermissionConfig(): { enabled: boolean } {
		return this.interactions.getPermissionConfig();
	}
	getSessionPermissionMode(sessionId: string): PermissionMode {
		return this.interactions.getSessionPermissionMode(sessionId);
	}
	setSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
		this.interactions.setSessionPermissionMode(sessionId, mode);
	}
	respondTrust(requestId: string, answer: TrustAnswer): void {
		this.interactions.respondTrust(requestId, answer);
	}

	/** 扩展显示名：`<inline:N>` 原样，目录式扩展取最后一段（剥 index.ts 后缀，兼容 POSIX 与 Windows 分隔符） */
	private extensionDisplayName(path: string): string {
		const cleaned = path.replace(/[\\/]index\.(ts|js)$/, "");
		const base = cleaned.split(/[\\/]/).filter(Boolean).pop();
		return base ?? path;
	}

	private packageContext(sessionId?: string) {
		if (!sessionId) return undefined;
		const entry = this.requireSession(sessionId);
		// 只读检视不持有项目设置/信任上下文，不能为扩展操作创建第二套运行实例。
		return {
			cwd: entry.cwd,
			projectTrusted: !entry.readOnly && entry.session.settingsManager.isProjectTrusted(),
		};
	}

	listConfiguredPackages(sessionId?: string) {
		return this.packages.listConfiguredPackages(this.packageContext(sessionId));
	}

	removePackage(source: string, scope: "user" | "project", sessionId?: string) {
		const context = scope === "project" ? this.packageContext(sessionId) : undefined;
		return this.packages.removePackage(source, scope, context);
	}

	/** 项目文件列表（@ 补全数据源，相对路径、目录带尾 /，TTL 缓存） */
	async listProjectFiles(cwd?: string): Promise<string[]> {
		return walkProjectFiles(cwd || this.options.defaultCwd || process.cwd());
	}

	private buildCustomTools(
		gate: PermissionGate,
		preferBuiltin: boolean,
		getPermissionMode: () => PermissionMode,
		modeRef: PermissionModeRef,
		options?: { wenyouLite?: boolean },
	): ToolDefinition[] {
		return this.extensions.buildCustomTools(gate, preferBuiltin, getPermissionMode, modeRef, options);
	}
	private subagentPreferBuiltin(): Promise<boolean> {
		return this.extensions.subagentPreferBuiltin();
	}
	private buildExtensionFactories(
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
		return this.extensions.buildExtensionFactories(cwd, confirm, modeRef, options);
	}
	listSlashCommands(sessionId: string): Promise<SlashCommandInfo[]> {
		return this.extensions.listSlashCommands(sessionId);
	}
	listSlashCommandsForCwd(cwd?: string): Promise<SlashCommandInfo[]> {
		return this.extensions.listSlashCommandsForCwd(cwd);
	}
	ensureProjectTrust(cwd: string): Promise<boolean> {
		return this.extensions.ensureProjectTrust(cwd);
	}
	getLoadedResources(sessionId: string): Promise<LoadedResources> {
		return this.extensions.getLoadedResources(sessionId);
	}
	listSubagents(): Promise<SubagentInfo[]> {
		return this.extensions.listSubagents();
	}
	private reloadIdleSessions(cwd: string | undefined): Promise<SessionReloadReport> {
		return this.extensions.reloadIdleSessions(cwd);
	}

	/** MCP 完整运行实例快照订阅。 */
	onMcpServersChanged(handler: (payload: McpServersChangedPayload) => void): () => void {
		return this.mcpServersChangedEmitter.subscribe(handler);
	}

	getMcpConfig(options: { cwd?: string; instanceId?: string | null } = {}): Promise<McpConfigListResult> {
		return this.mcp.getMcpConfig(options);
	}
	importMcpServers(input: { json: string; cwd?: string }): Promise<McpMutationResult> {
		return this.mcp.importMcpServers(input);
	}
	upsertMcpServer(input: McpUpsertInput): Promise<McpMutationResult> {
		return this.mcp.upsertMcpServer(input);
	}
	removeMcpServer(input: {
		scope: "user" | "project";
		cwd?: string;
		name: string;
	}): Promise<McpMutationResult> {
		return this.mcp.removeMcpServer(input);
	}
	reconnectMcpServer(input: { instanceId: string; name: string }): Promise<void> {
		return this.mcp.reconnectMcpServer(input);
	}
	mcpLogin(input: { instanceId: string; name: string }): Promise<void> {
		return this.mcp.mcpLogin(input);
	}

	private async getModelRuntime(): Promise<ModelRuntime> {
		if (this.modelRuntime) return this.modelRuntime;
		if (!this.modelPromise) {
			this.modelPromise = ModelRuntime.create().then(async (runtime) => {
				await syncSubscriptions(runtime);
				return runtime;
			});
		}
		this.modelRuntime = await this.modelPromise;
		return this.modelRuntime;
	}

	onLoginEvent(handler: (payload: LoginEventPayload) => void): () => void {
		return this.loginEmitter.subscribe(handler);
	}

	setModel(sessionId: string, provider: string, modelId: string): Promise<void> {
		return this.models.setModel(sessionId, provider, modelId);
	}
	setThinkingLevel(sessionId: string, level: string): Promise<void> {
		return this.models.setThinkingLevel(sessionId, level);
	}
	getQuota(): Promise<QuotaInfo | null> {
		return this.models.getQuota();
	}
	listModels(): Promise<AvailableModel[]> {
		return this.models.listModels(this.settings);
	}

	getCodemodeConfig(): { enabled: boolean; only: boolean } {
		return readCodemodeConfig(getAgentDir());
	}
	async setCodemodeOnly(only: boolean): Promise<void> {
		await writeCodemodeOnly(getAgentDir(), only);
	}

	async setCodemodeEnabled(enabled: boolean): Promise<void> {
		await writeCodemodeEnabled(getAgentDir(), enabled);
	}

	getCacheWarming() {
		return this.cacheWarming.get();
	}
	setCacheWarming(mode: import("@percho/shared").CacheWarmingMode) {
		return this.cacheWarming.set(mode);
	}
}

export type { EventForwarder, Model };
