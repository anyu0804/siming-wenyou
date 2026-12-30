import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { PendingInteractions, SessionMeta } from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import type { PermissionGate } from "../permissions/gate";
import { ArchiveSourceUnavailableError, SessionArchiveService } from "../session/archive";
import type { SessionCatalog } from "../session/catalog";
import type { SessionFileOperations } from "../session/file-operations";
import type { SessionMediaStore } from "../session/media-store";
import { SessionProjectDeletion } from "../session/project-deletion";
import type { RegisteredSession, SessionRegistry, WritableRegisteredSession } from "../session/registry";
import { renameSessionFile } from "../session/rename";
import type { ChannelBackendHost } from "../tools/channels/backend-host";
import type { ChannelService } from "../tools/channels/service";
import { isSubagentSessionPath } from "../tools/subagent";
import { sourceExists } from "./channels";
import type { PiBackendOptions } from "./options";

const log = createLogger("backend");

interface BackendCatalogDeps {
	readonly registry: SessionRegistry;
	readonly creationFlights: Set<Promise<unknown>>;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly constructionGates: Set<PermissionGate>;
	readonly media: SessionMediaStore;
	readonly channelSubs: ChannelSubscriptionRegistry;
	readonly fileOperations: SessionFileOperations;
	readonly options: PiBackendOptions;
	getSessionCatalog(): SessionCatalog;
	getLoadedSessions(): import("@percho/shared").LoadedSessionSummary[];
	deleteSession(id: string, file?: string): Promise<void>;
	assertRunning(): void;
	archives(): Promise<SessionArchiveService>;
	getPendingInteractions(): PendingInteractions;
	disposeSessionStrict(entry: RegisteredSession): Promise<void>;
	getChannelHost(): ChannelBackendHost;
	channelServiceForFile(file: string, fallbackCwd?: string, sessionId?: string): Promise<ChannelService>;
	requireWritable(id: string): WritableRegisteredSession;
}

export class BackendCatalog {
	constructor(private readonly deps: BackendCatalogDeps) {}

	archiveService?: SessionArchiveService;
	private archiveInitialization?: Promise<void>;
	projectDeletion?: SessionProjectDeletion;
	private readonly projectLeases = new Set<string>();
	private getProjectDeletion(): SessionProjectDeletion {
		this.projectDeletion ??= new SessionProjectDeletion({
			catalog: () => this.deps.getSessionCatalog(),
			getLoaded: () => this.deps.getLoadedSessions().map((item) => item.meta),
			loadedIdentity: (id) => this.deps.registry.get(id),
			deleteSession: async (id, file) => {
				await this.deps.deleteSession(id, file || undefined);
			},
			isProtected: (cwd) =>
				[
					join(getAgentDir(), "daily"),
					join(homedir(), ".wenyou-pro", "daily"),
					join(homedir(), ".percho", "daily"),
				].some((daily) => resolve(cwd) === resolve(daily)),
			isBusy: (id) => {
				if (this.deps.creationFlights.size > 0) return true;
				if (this.projectLeases.has(id)) return false;
				const entry = this.deps.registry.get(id);
				if (!entry || entry.readOnly) return false;
				const lease = entry.session.tryAcquireIdleLease();
				if (!lease) return true;
				lease.release();
				return false;
			},
			freeze: (id) => {
				const entry = this.deps.registry.get(id);
				if (!entry || entry.readOnly) return () => {};
				const lease = entry.session.tryAcquireIdleLease();
				if (!lease) throw new Error("Project contains busy sessions");
				this.projectLeases.add(id);
				return () => {
					this.projectLeases.delete(id);
					lease.release();
				};
			},
		});
		return this.projectDeletion;
	}
	async previewSessionProjectDeletion(
		cwd: string,
	): Promise<import("@percho/shared").SessionProjectDeletionPreview> {
		this.deps.assertRunning();
		await this.deps.archives();
		return this.getProjectDeletion().preview(cwd);
	}
	async deleteSessionProject(
		cwd: string,
		token: string,
	): Promise<import("@percho/shared").SessionProjectDeletionResult> {
		this.deps.assertRunning();
		await this.deps.archives();
		if (this.deps.creationFlights.size > 0) throw new Error("Session initialization is in progress");
		return this.getProjectDeletion().delete(cwd, token);
	}
	async archives(): Promise<SessionArchiveService> {
		this.archiveService ??= new SessionArchiveService({
			agentDir: getAgentDir(),
			catalog: () => this.deps.getSessionCatalog(),
			getSession: (id) => {
				const entry = this.deps.registry.get(id);
				return entry && !entry.readOnly ? entry.session : undefined;
			},
			hasPending: (id) => {
				const pending = this.deps.getPendingInteractions();
				const entry = this.deps.registry.get(id);
				return (
					!!(entry && this.deps.sessionDisposals.has(entry)) ||
					this.deps.constructionGates.size > 0 ||
					pending.permissions.some((p) => p.sessionId === id) ||
					pending.dialogs.some((p) => p.sessionId === id)
				);
			},
			disposeSession: async (id) => {
				const entry = this.deps.registry.get(id);
				if (entry) await this.deps.disposeSessionStrict(entry);
			},
			confirmDeleted: async ({ sessionId, sessionFile, operationId }) => {
				const host = this.deps.getChannelHost();
				const match = await host.find(sessionId, sessionFile);
				if (match?.fence.kind !== "delete" || !["delete", "deleted"].includes(match.fence.state))
					return false;
				const fingerprint = await host.deleteFingerprint(match.service.projectRoot, match.fence.opId);
				if (
					!fingerprint ||
					fingerprint.id !== sessionId ||
					fingerprint.archiveOperationId !== operationId ||
					this.deps.registry.has(sessionId)
				)
					return false;
				if (await sourceExists(sessionFile)) return false;
				await this.deps.media.deleteOwner(sessionId);
				if (await sourceExists(sessionFile)) return false;
				await match.service.completeMaintenance(sessionId, match.fence.opId, "deleted");
				this.deps.channelSubs.delete(sessionId);
				return true;
			},
			prepareChannelMaintenance: async ({ sessionId, sessionFile, operationId }) => {
				if (!(await sourceExists(sessionFile))) {
					const match = await this.deps.getChannelHost().find(sessionId, sessionFile);
					if (!match) throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
					if (match.fence.opId !== operationId) throw new Error("Channel maintenance operation changed");
					await match.service.prepareMaintenance(sessionId, operationId, "archive", sessionFile);
					return;
				}
				const service = await this.deps.channelServiceForFile(
					sessionFile,
					this.deps.registry.get(sessionId)?.cwd,
					sessionId,
				);
				await service.prepareMaintenance(sessionId, operationId, "archive", sessionFile);
			},
			completeChannelMaintenance: async ({ sessionId, sessionFile, operationId, outcome }) => {
				if (!(await sourceExists(sessionFile))) {
					const match = await this.deps.getChannelHost().find(sessionId, sessionFile);
					if (!match && outcome === "active") return;
					if (!match) throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
					if (match.fence.opId !== operationId) throw new Error("Channel maintenance operation changed");
					await match.service.completeMaintenance(sessionId, operationId, outcome);
					return;
				}
				const service = await this.deps.channelServiceForFile(
					sessionFile,
					this.deps.registry.get(sessionId)?.cwd,
					sessionId,
				);
				if (outcome === "active") {
					const fence = (await service.pendingMaintenance()).find((item) => item.sessionId === sessionId);
					if (!fence) return;
				}
				await service.completeMaintenance(sessionId, operationId, outcome);
			},
			withFile: (files, operation) => this.deps.fileOperations.run(files, "archive", operation),
			resolveFile: (file) => this.deps.options.localSessionPaths?.resolveFile(file, true) ?? file,
		});
		const service = this.archiveService;
		this.archiveInitialization ??= service
			.init()
			.then(async () => {
				const projections = await service.projections();
				try {
					await this.deps.getSessionCatalog().setArchiveOverlay(projections);
				} catch (error) {
					// Queries retry the dirty projection; an index failure cannot invalidate authority.
					log.warn("Archive catalog initialization failed", error);
				}
			})
			.catch((error) => {
				this.archiveInitialization = undefined;
				log.warn("Archive authority initialization failed before catalog query", error);
				throw error;
			});
		await this.archiveInitialization;
		return this.archiveService;
	}
	async querySessionProjects(): Promise<import("@percho/shared").SessionCatalogProjects> {
		this.deps.assertRunning();
		await this.deps.archives();
		return this.deps.getSessionCatalog().projects();
	}
	async querySessionCatalog(
		query: import("@percho/shared").SessionCatalogQuery,
	): Promise<import("@percho/shared").SessionCatalogPage> {
		this.deps.assertRunning();
		await this.deps.archives();
		const page = await this.deps.getSessionCatalog().query(query);
		return {
			...page,
			sessions: page.sessions.map((meta) => ({ ...meta, active: this.deps.registry.has(meta.sessionId) })),
		};
	}
	async verifySessionCatalog(
		references: import("@percho/shared").SessionCatalogReference[],
	): Promise<import("@percho/shared").SessionCatalogVerification[]> {
		this.deps.assertRunning();
		await this.deps.archives();
		return this.deps.getSessionCatalog().verify(
			references.map((r) => ({
				...r,
				sessionFile: r.sessionFile
					? (this.deps.options.localSessionPaths?.resolveFile(r.sessionFile, true) ?? r.sessionFile)
					: undefined,
			})),
		);
	}
	async archiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		this.deps.assertRunning();
		try {
			const service = this.archiveService ?? (await this.deps.archives());
			return await service.archive(input);
		} catch (error) {
			this.archiveInitialization = undefined;
			throw error;
		}
	}
	async unarchiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		this.deps.assertRunning();
		return (await this.deps.archives()).unarchive(input);
	}

	async listSessions(cwd?: string): Promise<SessionMeta[]> {
		const target = cwd || this.deps.options.defaultCwd || process.cwd();
		const activeIds = this.activeSessionIds();
		return (await this.catalogSessions(target)).filter((item) => !activeIds.has(item.sessionId));
	}

	/** Compatibility snapshot from the catalog, without reading session bodies. */
	async listAllSessions(): Promise<SessionMeta[]> {
		const activeIds = this.activeSessionIds();
		return (await this.catalogSessions()).map((item) => ({ ...item, active: activeIds.has(item.sessionId) }));
	}

	private async catalogSessions(cwd?: string): Promise<SessionMeta[]> {
		await this.deps.archives();
		await this.deps.getSessionCatalog().refresh();
		const items: SessionMeta[] = [];
		let cursor: string | undefined;
		let revision: string | undefined;
		do {
			const page = await this.deps.getSessionCatalog().query({ cwd, limit: 100, cursor });
			if (!page.complete || page.errors || (revision && page.revision !== revision))
				throw new Error("Session catalog snapshot is incomplete or changed");
			revision = page.revision;
			items.push(...page.sessions);
			cursor = page.nextCursor;
		} while (cursor);
		return items;
	}

	private activeSessionIds(): Set<string> {
		return new Set(this.deps.registry.list().map((e) => e.session.sessionId));
	}

	/** 活跃会话由 SDK 改名并发事件，历史会话在文件锁内复核目录身份后离线改名。 */
	async setSessionName(sessionId: string, name: string, cwd?: string): Promise<void> {
		const entry = this.deps.registry.get(sessionId);
		if (entry) {
			this.deps.requireWritable(sessionId);
			// 新建未发消息的会话改名**是合法操作**：sessionFile（路径）建会话时就有，SDK 把 session_info
			// 追加进内存 fileEntries，首条 user 消息落盘时一起写入（不丢名）。所以这里不加 !sessionFile 拦。
			await this.deps.fileOperations.run(
				entry.session.sessionFile ? [entry.session.sessionFile] : [],
				"rename",
				async () => {
					if (this.deps.requireWritable(sessionId) !== entry) throw new Error("Session changed");
					if (entry.session.sessionFile)
						await (await this.deps.archives()).assertOpen(entry.session.sessionFile, sessionId);
					if (this.deps.requireWritable(sessionId) !== entry) throw new Error("Session changed");
					entry.session.setSessionName(name);
				},
			);
			return;
		}
		// 历史会话（顶栏没打开的）：离线追加 session_info（与 CLI /name 同源）
		const file = await this.findUnloadedSessionFile(sessionId, cwd);
		if (!file) throw new Error(`Session not found: ${sessionId}`);
		// subagent 产物会话只读（与 listAllSessions 的 readOnly 判定同一谓词）
		if (isSubagentSessionPath(file)) throw new Error("Session is read-only (subagent transcript)");
		await this.deps.fileOperations.run([file], "rename", async () => {
			await (await this.deps.archives()).assertOpen(file);
			const [verified] = await this.deps.getSessionCatalog().verify([{ sessionId, sessionFile: file }]);
			if (
				verified?.status !== "present" ||
				!verified.meta ||
				this.deps.fileOperations.key(verified.meta.sessionFile ?? "") !== this.deps.fileOperations.key(file)
			)
				throw new Error("Session identity unavailable or changed");
			if (this.projectDeletion?.isDeleting(verified.meta.cwd))
				throw new Error("Project deletion is in progress");
			renameSessionFile(file, name);
		});
	}

	/** 目录核验通过后才允许读取未加载的会话。LAN 透视可以省略项目路径。 */
	async findUnloadedSessionFile(sessionId: string, cwd?: string): Promise<string | undefined> {
		await this.deps.archives();
		const [result] = await this.deps.getSessionCatalog().verify([{ sessionId }]);
		if (!result || result.status === "missing") return undefined;
		if (result.status !== "present" || !result.meta?.sessionFile)
			throw new Error("Session unavailable or archived");
		if (cwd && result.meta.cwd !== cwd) return undefined;
		await (await this.deps.archives()).assertOpen(result.meta.sessionFile);
		return (
			this.deps.options.localSessionPaths?.resolveFile(result.meta.sessionFile) ?? result.meta.sessionFile
		);
	}
}
