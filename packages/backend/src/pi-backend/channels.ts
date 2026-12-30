import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import { getAgentDir, type ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import type { ChannelSubscriptionsSnapshot } from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import { createLogger } from "../log";
import type { PermissionModeRef } from "../permissions/extension";
import { ArchiveSourceUnavailableError } from "../session/archive";
import type { SessionFileOperations } from "../session/file-operations";
import type { SessionMediaStore } from "../session/media-store";
import type { SessionRegistry } from "../session/registry";
import { readChannelWatchEnabled, writeChannelWatchEnabled } from "../tools/channel-watch";
import { ChannelBackendHost } from "../tools/channels/backend-host";
import { resolveChannelProject } from "../tools/channels/project";
import { ChannelDatabaseService, ChannelService } from "../tools/channels/service";

const log = createLogger("backend");

/** 只将 ENOENT 视为文件不存在，避免把访问错误误判为删除已完成。 */
export async function sourceExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

interface BackendChannelsDeps {
	readonly channelServices: Map<string, ChannelService>;
	readonly fileOperations: SessionFileOperations;
	readonly registry: SessionRegistry;
	readonly media: SessionMediaStore;
	readonly channelSubs: ChannelSubscriptionRegistry;
	readonly channelRoots: WeakMap<PermissionModeRef, string>;
	readonly trustStore: ProjectTrustStore;
	assertRunning(): void;
	channelServiceAtRoot(root: string): ChannelService;
	recoverChannelDeletes(): Promise<void>;
	getChannelSubscriptions(sessionId: string): Promise<ChannelSubscriptionsSnapshot>;
	channelService(cwd: string, rootOverride?: string, readOnly?: boolean): Promise<ChannelService>;
}

export class BackendChannels {
	constructor(private readonly deps: BackendChannelsDeps) {}

	private shutdownChannels?: Promise<PromiseSettledResult<void>[]>;
	stopChannels(): Promise<PromiseSettledResult<void>[]> {
		if (!this.shutdownChannels) {
			const closing = [...this.deps.channelServices.values()].map((service) => {
				try {
					return service.close();
				} catch (error) {
					return Promise.reject(error);
				}
			});
			this.deps.channelServices.clear();
			if (this.channelDatabase) closing.push(this.channelDatabase.close());
			this.shutdownChannels = Promise.allSettled(closing);
		}
		return this.shutdownChannels;
	}
	private channelHost?: ChannelBackendHost;
	private channelDatabase?: ChannelDatabaseService;
	private channelRecovery?: Promise<void>;
	private getChannelDatabase(): ChannelDatabaseService {
		this.deps.assertRunning();
		this.channelDatabase ??= new ChannelDatabaseService({ agentDir: getAgentDir() });
		return this.channelDatabase;
	}
	getChannelHost(): ChannelBackendHost {
		this.channelHost ??= new ChannelBackendHost(
			getAgentDir(),
			(root) => this.deps.channelServiceAtRoot(root),
			this.getChannelDatabase(),
		);
		return this.channelHost;
	}
	channelServiceAtRoot(root: string): ChannelService {
		root = resolve(root);
		let service = this.deps.channelServices.get(root);
		if (!service) {
			this.deps.assertRunning();
			service = new ChannelService({
				projectRoot: root,
				agentDir: getAgentDir(),
				database: this.getChannelDatabase(),
			});
			this.deps.channelServices.set(root, service);
		}
		return service;
	}
	async recoverChannelDeletes(): Promise<void> {
		for (const { service, fence } of await this.getChannelHost().fences()) {
			if (fence.state !== "delete" || (await sourceExists(fence.source))) continue;
			await this.deps.fileOperations.run([fence.source], "delete", async () => {
				if ((await sourceExists(fence.source)) || this.deps.registry.has(fence.sessionId)) return;
				await this.deps.media.deleteOwner(fence.sessionId);
				await service.completeMaintenance(fence.sessionId, fence.opId, "deleted");
				this.deps.channelSubs.delete(fence.sessionId);
			});
		}
	}
	async channelService(cwd: string, rootOverride?: string, readOnly = false): Promise<ChannelService> {
		const root = rootOverride ?? (await resolveChannelProject(cwd));
		if (!readOnly) {
			this.channelRecovery ??= this.deps.recoverChannelDeletes().catch((error) => {
				this.channelRecovery = undefined;
				throw error;
			});
			await this.channelRecovery;
			await this.getChannelHost().register(root);
		}
		return this.deps.channelServiceAtRoot(root);
	}

	async refreshChannelPeers(
		sessionId: string,
		cwd: string,
		modeRef: PermissionModeRef | undefined,
	): Promise<void> {
		const root = await resolveChannelProject(cwd, modeRef ? this.deps.channelRoots.get(modeRef) : undefined);
		await Promise.all(
			this.deps.registry.list().map(async (entry) => {
				const id = entry.session.sessionId;
				if (id === sessionId || entry.readOnly) return;
				try {
					const peerRoot = await resolveChannelProject(entry.cwd, this.deps.channelRoots.get(entry.modeRef));
					if (peerRoot === root && this.deps.registry.get(id) === entry)
						await this.deps.getChannelSubscriptions(id);
				} catch (error) {
					log.warn("channel peer snapshot unavailable", id, error);
				}
			}),
		);
	}

	async channelServiceForFile(
		file: string,
		fallbackCwd?: string,
		sessionId?: string,
	): Promise<ChannelService> {
		let cwd = fallbackCwd;
		try {
			const handle = await open(file, "r");
			let header: { id?: unknown; cwd?: unknown };
			try {
				const buffer = Buffer.alloc(65536);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				const end = buffer.subarray(0, bytesRead).indexOf(10);
				if (end < 0) throw new Error("Session header exceeds limit");
				header = JSON.parse(buffer.subarray(0, end).toString("utf8"));
			} finally {
				await handle.close();
			}
			if (sessionId && header.id !== sessionId) throw new Error("Session file identity changed");
			if (typeof header.cwd !== "string") throw new Error("Session header has no cwd");
			cwd = header.cwd;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (!cwd) {
				const match = sessionId ? await this.getChannelHost().find(sessionId, file) : undefined;
				if (match) return match.service;
				throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
			}
		}
		if (!cwd) throw new Error("Session project is unavailable");
		const binding = sessionId ? await this.getChannelHost().binding(sessionId) : undefined;
		if (binding && binding.cwd !== resolve(cwd)) throw new Error("Session binding cwd changed");
		// Historical maintenance uses persisted identity, not a live cwd/Git probe.
		return this.deps.channelServiceAtRoot(binding?.root ?? resolve(cwd));
	}

	/**
	 * 兼容旧宿主的订阅投影入口；新频道上报包含未读数的 reportEntries。
	 * 只存 topic 名（不存消息内容）；空集表示没有可展示的订阅。
	 */
	reportChannelSubscriptions(sessionId: string, topics: ReadonlySet<string>): void {
		this.deps.channelSubs.report(sessionId, topics);
	}

	/** 单会话订阅快照（renderer 一次性查询 / reload 恢复用）：带 (generation, revision) 供 renderer 判新旧 */
	async getChannelSubscriptions(sessionId: string): Promise<ChannelSubscriptionsSnapshot> {
		const entry = this.deps.registry.get(sessionId);
		const before = this.deps.channelSubs.snapshot(sessionId);
		if (!entry) return before;
		if (!readChannelWatchEnabled(getAgentDir())) {
			this.deps.channelSubs.reportEntries(sessionId, []);
			return this.deps.channelSubs.snapshot(sessionId);
		}
		if (entry.readOnly) return before;
		const bound = this.deps.channelRoots.get(entry.modeRef);
		const root = await resolveChannelProject(entry.cwd, bound);
		if (bound && root !== bound) throw new Error("Channel project root changed");
		if (
			!(
				this.deps.trustStore.get(root) ??
				(root === resolve(entry.cwd) && entry.session.settingsManager?.isProjectTrusted?.())
			)
		)
			return before;
		let entries: Awaited<ReturnType<ChannelService["snapshot"]>>;
		try {
			entries = await (await this.deps.channelService(entry.cwd, root, true)).snapshot(sessionId);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "Session is fenced") throw error;
			entries = [];
		}
		if (!readChannelWatchEnabled(getAgentDir())) {
			if (this.deps.registry.get(sessionId) === entry) this.deps.channelSubs.reportEntries(sessionId, []);
			return this.deps.channelSubs.snapshot(sessionId);
		}
		const after = this.deps.channelSubs.snapshot(sessionId);
		if (
			this.deps.registry.get(sessionId) === entry &&
			before.generation === after.generation &&
			before.revision === after.revision
		)
			this.deps.channelSubs.reportEntries(sessionId, entries);
		return this.deps.channelSubs.snapshot(sessionId);
	}

	/**
	 * 订阅快照变化事件（spec D1）：载荷是完整快照。renderer 先建立订阅再取快照，两条路径互相乱序时
	 * 用 (generation, revision) 判新旧（见 `stores/channel-subscriptions.ts`）。
	 */
	onChannelSubscriptionsChanged(handler: (snapshot: ChannelSubscriptionsSnapshot) => void): () => void {
		return this.deps.channelSubs.subscribe(handler);
	}

	/**
	 * 频道订阅不再阻止自动卸载，保留兼容查询并始终返回空集。
	 */
	getChannelSubscriptionSessionIds(): string[] {
		return [];
	}

	/** channel-watch 总开关（设置 UI 用；键在 ~/.percho/agent/settings.json，缺省=开） */
	getChannelWatchConfig(): { enabled: boolean } {
		return { enabled: readChannelWatchEnabled(getAgentDir()) };
	}

	/** 写频道开关，下一次会话加载生效；保留成员数据，关闭时隐藏状态和工具。损坏拒写时上抛。 */
	setChannelWatchEnabled(enabled: boolean): void {
		try {
			writeChannelWatchEnabled(getAgentDir(), enabled);
		} catch (err) {
			log.error("settings.json 写入失败（channel-watch 开关未保存）", err);
			throw err; // ipcMain.handle，reject 传回 renderer
		}
		log.info("channel watch enabled", enabled);
	}
}
