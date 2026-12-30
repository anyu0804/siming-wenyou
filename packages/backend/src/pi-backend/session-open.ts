import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { makeDocumentReader } from "../documents/tool";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateSessionOptions, SessionMeta } from "@percho/shared";
import { createLogger } from "../log";
import type { PermissionModeRef } from "../permissions/extension";
import { PermissionGate } from "../permissions/gate";
import { validateProjectDirectory } from "../project/directory";
import { readSessionHeaderId } from "../session/archive";
import { ExtensionDialogHost } from "../session/extension-dialog-host";
import type { SessionFileOperations } from "../session/file-operations";
import type { SessionProjectDeletion } from "../session/project-deletion";
import { exportReadOnlyHtml } from "../session/read-only-html";
import { ReadOnlySessionView } from "../session/read-only-view";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { SessionSourceSnapshots } from "../session/source-snapshot";
import { measureSessionSwitch } from "../session/switch-diagnostics";
import { buildHeavyRestoreToolModifiers, codemodeSessionOptions } from "../settings/codemode";
import type { ModelPrefsService } from "../settings/model-prefs";
import { resolveSessionTools } from "../shell-fallback";
import type { ChannelBackendHost } from "../tools/channels/backend-host";
import { resolveChannelProject } from "../tools/channels/project";
import { isSubagentSessionPath } from "../tools/subagent";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import type { WenyouService } from "../wenyou";
import type { SessionExtensions } from "./extensions";
import type { PiBackendOptions } from "./options";
import type { SessionWiring } from "./session-wiring";

const log = createLogger("backend");

interface SessionOpenerDeps {
	readonly options: PiBackendOptions;
	readonly wenyou: WenyouService;
	getModelPrefs(): ModelPrefsService;
	readonly registry: SessionRegistry;
	readonly fileOperations: SessionFileOperations;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly sourceSnapshots: SessionSourceSnapshots;
	readonly deletingSessions: Set<string>;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	getModelRuntime(): Promise<ModelRuntime>;
	assertRunning(): void;
	currentProjectDeletion(): SessionProjectDeletion | undefined;
	wireSession: SessionWiring["wireSession"];
	buildCustomTools: SessionExtensions["buildCustomTools"];
	getChannelHost(): ChannelBackendHost;
	disposeSession(entry: RegisteredSession): Promise<void>;
	toMetaOrThrow(id: string): SessionMeta;
	catalogMeta(meta: SessionMeta): SessionMeta;
	historyToken(modeRef: PermissionModeRef): string;
}

export class SessionOpener {
	constructor(private readonly deps: SessionOpenerDeps) {}

	async createSessionOnce(options: CreateSessionOptions): Promise<SessionMeta> {
		const runtime = await this.deps.getModelRuntime();
		this.deps.assertRunning();
		const requested = options.cwd || this.deps.options.defaultCwd || process.cwd();
		this.deps.options.localSessionPaths?.assertCwd(requested);
		const cwd = this.deps.options.validateWorkspace ? await validateProjectDirectory(requested) : requested;
		if (this.deps.currentProjectDeletion()?.isDeleting(cwd))
			throw new Error("Project deletion is in progress");
		this.deps.assertRunning();
		let channelRoot: string | undefined;
		let current: string | undefined;
		try {
			current = await realpath(cwd);
		} catch (error) {
			if (
				options.channelProjectRoot ||
				this.deps.options.validateWorkspace ||
				(error as NodeJS.ErrnoException).code !== "ENOENT"
			)
				throw error;
			// Legacy embedders can construct in-memory sessions before their cwd exists.
		}
		if (current) {
			// A separately selected nested directory is its own project unless the host explicitly binds it.
			const bound = options.channelProjectRoot ? await realpath(options.channelProjectRoot) : undefined;
			if (bound) {
				const rel = relative(bound, current);
				if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
					throw new Error("Channel project root does not contain cwd");
			}
			channelRoot = await resolveChannelProject(current, bound);
		}
		const model =
			options.provider && options.modelId ? runtime.getModel(options.provider, options.modelId) : undefined;
		const isWenyouLite =
			!this.deps.options.tools &&
			(await this.deps.wenyou.isCampaignWorkspace(cwd)) &&
			this.deps.getModelPrefs().getWenyouWeightMode() === "light";
		const session = await this.deps.wireSession(
			cwd,
			undefined,
			async (deps) => {
				const { settingsManager, resourceLoader } = await deps.load();
				return createAgentSession({
					cwd,
					modelRuntime: runtime,
					model,
					thinkingLevel: options.thinkingLevel as ThinkingLevel | undefined,
					tools: isWenyouLite
						? undefined
						: resolveSessionTools({
								explicitTools: this.deps.options.tools,
								defaultTools: settingsManager.getDefaultTools?.(),
								shellPath: settingsManager.getShellPath?.(),
							}),
					customTools: this.deps.buildCustomTools(
						deps.gate,
						deps.preferBuiltin,
						deps.getPermissionMode,
						deps.modeRef,
						{ wenyouLite: isWenyouLite, documentReader: makeDocumentReader(cwd, settingsManager, resourceLoader) },
					),
					sessionManager: SessionManager.create(cwd),
					settingsManager,
					resourceLoader,
					...codemodeSessionOptions(settingsManager, getAgentDir(), { liteTools: isWenyouLite }),
				});
			},
			channelRoot,
			{ wenyouLite: isWenyouLite },
		);
		if (channelRoot) {
			try {
				await this.deps.getChannelHost().bind(session.sessionId, channelRoot, resolve(cwd));
			} catch (error) {
				const entry = this.deps.registry.get(session.sessionId);
				if (entry) await this.deps.disposeSession(entry);
				throw error;
			}
		}
		log.info("session created", session.sessionId, { cwd });
		return this.deps.toMetaOrThrow(session.sessionId);
	}

	async openSessionOnce(filePath: string): Promise<SessionMeta> {
		// 先按规范路径复用在册实例，不能为了查header再次完整解析图片文件。
		const targetFile = this.deps.fileOperations.key(filePath);
		const registered = this.deps.registry.list().find((entry) => {
			if (!entry.session.sessionFile) return false;
			try {
				return this.deps.fileOperations.key(entry.session.sessionFile) === targetFile;
			} catch {
				return false;
			} // 无关的损坏来源不能阻止本次打开。
		});
		if (registered) {
			if (this.deps.currentProjectDeletion()?.isDeleting(registered.cwd))
				throw new Error("Project deletion is in progress");
			if (existsSync(filePath) && (await readSessionHeaderId(filePath)) !== registered.session.sessionId)
				throw new Error("Session file identity changed");
			const disposing = this.deps.sessionDisposals.get(registered);
			if (disposing) {
				await disposing;
				return this.openSessionOnce(filePath);
			}
			return this.deps.catalogMeta(this.deps.registry.toMeta(registered));
		}
		if (isSubagentSessionPath(filePath)) return this.openReadOnlySession(filePath);
		const sourceVersion = this.deps.sourceSnapshots.fileVersion(filePath);
		const endParse = measureSessionSwitch("sdkParse");
		const sessionManager = SessionManager.open(filePath);
		if (this.deps.deletingSessions.has(sessionManager.getSessionId()))
			throw new Error("Session deletion is in progress");
		if (this.deps.currentProjectDeletion()?.isDeleting(sessionManager.getCwd()))
			throw new Error("Project deletion is in progress");
		this.deps.sourceSnapshots.noteLoaded(sessionManager, filePath, sourceVersion);
		endParse();
		const existing = this.deps.registry.get(sessionManager.getSessionId());
		if (existing) {
			const owned = existing.session.sessionManager.getSessionFile();
			if (!owned || this.deps.fileOperations.key(owned) !== this.deps.fileOperations.key(filePath))
				throw new Error("Session identity is ambiguous");
			log.info("session open short-circuited", sessionManager.getSessionId(), { file: filePath });
			return this.deps.catalogMeta(this.deps.registry.toMeta(existing));
		}
		const endRuntime = measureSessionSwitch("runtime");
		const runtime = await this.deps.getModelRuntime();
		endRuntime();
		this.deps.assertRunning();
		const cwd = sessionManager.getCwd() || process.cwd();
		if (this.deps.currentProjectDeletion()?.isDeleting(cwd))
			throw new Error("Project deletion is in progress");
		this.deps.options.localSessionPaths?.assertCwd(cwd);
		const readOnly = false;
		const initialEntryCount = sessionManager.getEntryCount();
		const binding = await this.deps.getChannelHost().binding(sessionManager.getSessionId());
		if (binding && binding.cwd !== resolve(cwd)) throw new Error("Session binding cwd changed");
		let channelRoot = binding?.root;
		if (!channelRoot) {
			try {
				channelRoot = await resolveChannelProject(cwd);
			} catch (error) {
				// Historical browsing must not require a vanished working directory.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		const isWenyouWorkspace = await this.deps.wenyou.isCampaignWorkspace(cwd);
		const isWenyouLite =
			!this.deps.options.tools &&
			isWenyouWorkspace &&
			this.deps.getModelPrefs().getWenyouWeightMode() === "light";
		const session = await this.deps.wireSession(
			cwd,
			readOnly,
			async (deps) => {
				const { settingsManager, resourceLoader } = await deps.load();
				const userDefaultTools = settingsManager.getDefaultTools?.();
				const codemodeOptions = codemodeSessionOptions(settingsManager, getAgentDir(), {
					liteTools: isWenyouLite,
				});
				const fallbackTools = isWenyouLite
					? undefined
					: resolveSessionTools({
							explicitTools: this.deps.options.tools,
							defaultTools: userDefaultTools,
							shellPath: settingsManager.getShellPath?.(),
						});
				const sessionTools =
					isWenyouWorkspace && !isWenyouLite && !this.deps.options.tools
						? buildHeavyRestoreToolModifiers(settingsManager.getDefaultTools?.(), fallbackTools)
						: fallbackTools;
				return createAgentSession({
					sessionManager,
					modelRuntime: runtime,
					// 与 create 对称应用工具白名单（F1 修复；SDK 仅在初始激活工具集层面消费，
					// 会话文件不持久化工具开关，重开无状态冲突；文游 light→heavy 重开时经修饰符补齐内置工具）
					tools: sessionTools,
					settingsManager,
					resourceLoader,
					...codemodeOptions,
					customTools: this.deps.buildCustomTools(
						deps.gate,
						deps.preferBuiltin,
						deps.getPermissionMode,
						deps.modeRef,
						{ wenyouLite: isWenyouLite, documentReader: makeDocumentReader(cwd, settingsManager, resourceLoader) },
					),
				});
			},
			channelRoot,
			{ wenyouLite: isWenyouLite },
		);
		if (channelRoot) {
			try {
				await this.deps.getChannelHost().bind(session.sessionId, channelRoot, resolve(cwd));
			} catch (error) {
				const entry = this.deps.registry.get(session.sessionId);
				if (entry) await this.deps.disposeSession(entry);
				throw error;
			}
		}
		// SDK 构造可在宿主订阅前补写模型/思考设置；只认证这些新条目的精确落盘增量。
		this.deps.sourceSnapshots.notePersisted(
			sessionManager,
			filePath,
			sessionManager.getEntries().slice(initialEntryCount),
		);
		log.info("session opened", session.sessionId, { file: filePath });
		return this.deps.toMetaOrThrow(session.sessionId);
	}

	private async openReadOnlySession(file: string): Promise<SessionMeta> {
		const sourceOwner = {},
			target = this.deps.fileOperations.key(file);
		const running = [...this.deps.runningSubagents.values()].find((handle) => {
			const source = handle.getSource?.();
			return source?.sessionFile && this.deps.fileOperations.key(source.sessionFile) === target;
		});
		const live = running?.getSource?.();
		const { owner: sessionId, header } = live
			? this.deps.sourceSnapshots.capture(sourceOwner, {
					sessionId: live.sessionId,
					file: live.sessionFile && existsSync(live.sessionFile) ? live.sessionFile : undefined,
					branch: () => live.sessionManager.getBranch(),
					entries: () => live.sessionManager.getEntries(),
					header: () => live.sessionManager.getHeader(),
					loadedFrom: live.sessionManager,
				})
			: this.deps.sourceSnapshots.openReadOnly(sourceOwner, file);
		// 回调只保留小header，不捕获完整初始快照，否则换版本后旧原图仍会被闭包持有。
		const fallbackHeader = header && {
			type: header.type,
			id: header.id,
			version: header.version,
			cwd: header.cwd,
			timestamp: header.timestamp,
			parentSession: header.parentSession,
		};
		try {
			if (this.deps.registry.has(sessionId))
				throw new Error("Session identity is already loaded from a different file");
			const cwd = header?.cwd || process.cwd();
			this.deps.options.localSessionPaths?.assertCwd(cwd);
			const modeRef: PermissionModeRef = { current: "default" },
				gate = new PermissionGate(() => modeRef.current);
			const dialogs = new ExtensionDialogHost({ onRequest: () => {}, onResolved: () => {} });
			gate.bindSession(sessionId);
			dialogs.bind(sessionId, cwd);
			const view = new ReadOnlySessionView(sessionId, file, sourceOwner, {
				running: () => this.deps.runningSubagents.get(sessionId)?.getSource?.(),
				snapshot: () => {
					const active = this.deps.runningSubagents.get(sessionId),
						manager = active?.getSource?.()?.sessionManager;
					if (!active && !existsSync(file)) throw new Error("Read-only source file is missing");
					return this.deps.sourceSnapshots.capture(sourceOwner, {
						sessionId,
						file: existsSync(file) ? file : undefined,
						readOnly: !active,
						branch: () => manager?.getBranch() ?? active?.getBranch() ?? [],
						entries: () => manager?.getEntries() ?? active?.getBranch() ?? [],
						header: () => manager?.getHeader() ?? fallbackHeader,
						loadedFrom: manager,
					});
				},
				exportHtml: exportReadOnlyHtml,
			});
			const entry = {
				session: view,
				cwd,
				unsubscribe: () => {},
				modeRef,
				gate,
				dialogs,
				readOnly: true as const,
			};
			const meta = this.deps.catalogMeta(this.deps.registry.toMeta(entry));
			this.deps.registry.add(entry);
			this.deps.historyToken(modeRef);
			return meta;
		} catch (error) {
			this.deps.sourceSnapshots.release(sourceOwner);
			throw error;
		}
	}
}
