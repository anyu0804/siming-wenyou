import { mkdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type {
	EvidenceMessageRecord,
	MapAssetItem,
	MapInspectResult,
	MapSnapshotDiffResult,
	MapSnapshotSummary,
	PendingRulingItem,
	PendingRulingStatus,
	PolicyArtifact,
	RollingLedgerCategory,
	RollingLedgerEntry,
	SituationBriefing,
	SourceContextWindow,
	WenyouBootstrapDigestResult,
	WenyouCanonDocSummary,
	WenyouCanvasEvent,
	WenyouDigestPreview,
	WenyouGlobalSearchResult,
	WenyouLocalWorldStats,
	WenyouPullQqResult,
	WenyouScenarioScope,
	WenyouSearchScope,
	WenyouWorkspaceOverview,
	WenyouWritePolicyResult,
	WorldLintReport,
	WorldLintSummary,
	WorldSettleOperation,
	WorldSettleResult,
	WorldStateDocument,
} from "@percho/shared";
import { listBriefings, listCanonDocs, listPolicies } from "./artifact-store";
import { slugSafe } from "./artifact-write";
import { type PublishBriefingInput, publishBriefingLocked } from "./briefing-publisher";
import {
	initializeCampaignFiles,
	isCampaignWorkspace,
	type ParsedCampaignManifest,
	readLightweightStatusLine,
	readManifest,
} from "./campaign-workspace";
import { createCanonDocument, readCanonDoc } from "./canon-documents";
import { type DigestOptions, DigestService } from "./digest-service";
import { evidenceSnapshot, withEvidenceWriteLock } from "./evidence-store";
import { workspaceQueue } from "./file-cache";
import { getLocalWorldStats, searchWenyouWorld } from "./local-index";
import { listMapAssets } from "./map-assets";
import {
	diffMapSnapshots,
	inspectMapSnapshot,
	listMapSnapshots,
	type MapInspectOptions,
	readMapSnapshotRaw,
	saveMapSnapshot,
} from "./map-state";
import { NtqqSyncService, type NtqqSyncServiceOptions } from "./ntqq-sync";
import {
	appendPendingRuling,
	buildPendingRulings,
	preparePendingRuling,
	storePendingResolution,
} from "./pending-rulings";
import { preparePolicy, writePolicyLocked } from "./policy-writer";
import {
	DEFAULT_SOURCE_CONTEXT_WINDOW,
	loadCursors,
	lookupSourceContext,
	matchesDateBound,
	normalizeDateBound,
	pullQqGroupsIncremental,
	refreshCursorStats,
	type SearchEvidenceResult,
	searchEvidenceRecords,
	searchEvidenceWithStats,
} from "./qq-ingest";
import { loadRollingLedger, saveRollingLedger, serializeRollingLedger } from "./rolling-ledger";
import { readScenarioScope, scenarioEvidence, scopeScenarioEvidence } from "./scenario-scope";
import { type LintWorldOptions, lintWenyouWorld, summarizeLintReport } from "./world-lint";
import {
	computeWorldSettlement,
	correctWorldValue as correctWorldValueFile,
	loadWorldState,
	loadWorldStateForWrite,
	prepareManifestEraWrite,
	serializeWorldState,
	type UpsertWorldStatePatch,
	upsertWorldState as upsertWorldStateFile,
	type WorldValueCorrection,
} from "./world-state";
import {
	commitWorldFiles,
	recoverPendingWorldFiles,
	type WorldFileWrite,
	withWorldFileLock,
} from "./world-state-transaction";

export { createQqDocumentRedactor } from "./artifact-write";
export type { PublishBriefingInput } from "./briefing-publisher";
export type { ParsedCampaignManifest } from "./campaign-workspace";
export { aggregatePendingRulingItems } from "./pending-rulings";
export { scopeScenarioEvidence } from "./scenario-scope";

export const DEFAULT_PULL_EXPOSURE_LIMIT = 80;

function normalizeWorkspaceKey(cwd: string): string {
	const resolved = resolve(cwd);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const serializeWorkspace = workspaceQueue();

export class WenyouService {
	readonly ntqq: NtqqSyncService;
	private readonly withWorkspaceLock = serializeWorkspace;
	private readonly digests: DigestService;
	private readonly exposedPullWindows = new Map<string, Set<string>>();
	private readonly searches = new Map<string, AbortController>();

	constructor(
		private readonly emitCanvasEvent?: (event: WenyouCanvasEvent) => void,
		ntqqOptions?: NtqqSyncServiceOptions,
	) {
		this.ntqq = new NtqqSyncService(ntqqOptions);
		this.digests = new DigestService(this.ntqq);
	}

	private pullWindowKey(cwd: string, sessionId?: string): string {
		return `${normalizeWorkspaceKey(cwd)}::${sessionId ?? ""}`;
	}

	/** 记录最近一次拉取实际暴露给模型的未汇报消息 sourceId 窗口，防止 publishBriefing 隐式吞掉未见积压 */
	recordExposedPullWindow(cwd: string, messages: readonly { sourceId: string }[], sessionId?: string): void {
		if (messages.length === 0) return;
		const key = this.pullWindowKey(cwd, sessionId);
		let set = this.exposedPullWindows.get(key);
		if (!set) {
			set = new Set<string>();
			this.exposedPullWindows.set(key, set);
		}
		for (const msg of messages) {
			if (msg.sourceId) set.add(msg.sourceId);
		}
	}

	emitCanvas(event: WenyouCanvasEvent): void {
		this.emitCanvasEvent?.(event);
	}

	/** 跨服务实例串行分配产物编号、读取发布游标和落盘，不能只锁单个实例。 */
	private async withArtifactWriteLock<T>(cwd: string, task: () => Promise<T>): Promise<T> {
		return this.withWorkspaceLock(cwd, async () => {
			await mkdir(cwd, { recursive: true });
			return withEvidenceWriteLock(cwd, () => withWorldFileLock(cwd, task));
		});
	}

	async initCampaign(
		cwd: string,
		options?: {
			worldTitle?: string;
			currentEra?: string;
			sessionId?: string;
			scenarioScope?: WenyouScenarioScope;
		},
	): Promise<WenyouWorkspaceOverview> {
		await this.withArtifactWriteLock(cwd, () => initializeCampaignFiles(cwd, options));
		this.emitCanvas({
			kind: "workspace_changed",
			cwd,
			reason: "init_campaign",
			...(options?.sessionId ? { sessionId: options.sessionId } : {}),
		});
		return this.getOverview(cwd);
	}

	async readManifest(cwd: string): Promise<ParsedCampaignManifest | null> {
		return readManifest(cwd);
	}

	async scenarioEvidence(
		cwd: string,
		records: readonly EvidenceMessageRecord[],
		completeArchive = true,
	): Promise<EvidenceMessageRecord[]> {
		return scenarioEvidence(cwd, records, completeArchive);
	}

	async isCampaignWorkspace(cwd: string): Promise<boolean> {
		return isCampaignWorkspace(cwd);
	}

	async pullQq(
		cwd: string,
		groupId?: string,
		sessionId?: string,
		options?: {
			historyLimit?: number;
			backfill?: boolean;
			since?: string;
			until?: string;
			skipNtqq?: boolean;
			includeMessages?: boolean;
		},
	): Promise<WenyouPullQqResult> {
		return this.withWorkspaceLock(cwd, async () => {
			let ntqqSyncedCount = 0;
			let ntqqWarning: string | undefined;
			if (!options?.skipNtqq) {
				try {
					const bindings = await this.ntqq.getCampaignBindings(cwd);
					const hasTargetBinding = groupId
						? bindings.some((b) => b.groupId === groupId.trim())
						: bindings.length > 0;
					if (hasTargetBinding) {
						const { status } = await this.ntqq.getStatus();
						if (status.ready) {
							const syncRes = await this.ntqq.syncCampaign(cwd, {
								groupId,
								...(options?.historyLimit ? { limit: options.historyLimit } : {}),
								...(options?.backfill ? { force: true } : {}),
								...(options?.since ? { since: options.since } : {}),
							});
							ntqqSyncedCount = syncRes.newlyIngested;
						} else {
							ntqqWarning = `已绑定本机 QQ 群，但 NTQQ 只读环境未就绪：${status.missingReasons.join("；")}`;
						}
					}
				} catch (error) {
					ntqqWarning = error instanceof Error ? error.message : String(error);
				}
			}

			const fileResult = await pullQqGroupsIncremental(cwd, groupId, options?.includeMessages);
			const sinceNorm = normalizeDateBound(options?.since, "since");
			const untilNorm = normalizeDateBound(options?.until, "until");
			const unreportedMessages =
				sinceNorm || untilNorm
					? fileResult.unreportedMessages.filter((rec) => {
							if (sinceNorm && !matchesDateBound(rec.timestamp, sinceNorm, "since")) return false;
							if (untilNorm && !matchesDateBound(rec.timestamp, untilNorm, "until")) return false;
							return true;
						})
					: fileResult.unreportedMessages;

			const totalNew = fileResult.newlyIngested + ntqqSyncedCount;
			if (totalNew > 0) {
				this.emitCanvas({
					kind: "workspace_changed",
					cwd,
					reason: ntqqSyncedCount > 0 ? "ntqq_and_qq_pulled" : "qq_pulled",
					...(sessionId ? { sessionId } : {}),
				});
			}
			return {
				...fileResult,
				unreportedMessages,
				newlyIngested: totalNew,
				...(ntqqSyncedCount > 0 ? { ntqqSyncedCount } : {}),
				...(ntqqWarning ? { ntqqWarning } : {}),
			};
		});
	}

	async syncNtqqCampaign(
		cwd: string,
		options?: { groupId?: string; limit?: number; force?: boolean; since?: string; sessionId?: string },
	) {
		return this.withWorkspaceLock(cwd, async () => {
			const res = await this.ntqq.syncCampaign(cwd, {
				groupId: options?.groupId,
				limit: options?.limit,
				force: options?.force,
				since: options?.since,
			});
			if (res.newlyIngested > 0) {
				this.emitCanvas({
					kind: "workspace_changed",
					cwd,
					reason: "ntqq_synced",
					...(options?.sessionId ? { sessionId: options.sessionId } : {}),
				});
			}
			return res;
		});
	}

	async getLocalStats(
		cwd: string,
		options?: { since?: string; until?: string },
	): Promise<WenyouLocalWorldStats> {
		return this.withWorkspaceLock(cwd, () => getLocalWorldStats(cwd, options));
	}

	async previewDigest(cwd: string, options?: DigestOptions): Promise<WenyouDigestPreview> {
		return this.digests.previewDigest(cwd, options);
	}

	async buildBootstrapDigest(cwd: string, options?: DigestOptions): Promise<WenyouBootstrapDigestResult> {
		return this.withWorkspaceLock(cwd, () => this.digests.buildBootstrapDigest(cwd, options));
	}

	/** 对指定未汇报消息集生成并落盘工作区级预提纯快照（供 wenyou_pull_qq digest 分支调用） */
	async buildDigestForMessages(
		cwd: string,
		messages: readonly EvidenceMessageRecord[],
		options?: DigestOptions,
	): Promise<WenyouBootstrapDigestResult> {
		return this.withWorkspaceLock(cwd, () => this.digests.buildDigestForMessages(cwd, messages, options));
	}

	async globalSearch(
		cwd: string,
		options: {
			query: string;
			scope?: WenyouSearchScope;
			since?: string;
			until?: string;
			excludeNoise?: boolean;
			limit?: number;
			listSessions?: (cwd: string) => Promise<SessionInfo[]>;
		},
	): Promise<WenyouGlobalSearchResult> {
		const key = normalizeWorkspaceKey(cwd);
		this.searches.get(key)?.abort();
		const controller = new AbortController();
		this.searches.set(key, controller);
		try {
			const result = await searchWenyouWorld(cwd, { ...options, signal: controller.signal });
			controller.signal.throwIfAborted();
			return result;
		} catch (error) {
			if (!controller.signal.aborted) throw error;
			return { query: options.query, scope: options.scope ?? "all", totalMatched: 0, hits: [] };
		} finally {
			if (this.searches.get(key) === controller) this.searches.delete(key);
		}
	}

	async readLightweightStatusLine(cwd: string): Promise<string | null> {
		return readLightweightStatusLine(cwd);
	}

	async lookupSource(
		cwd: string,
		sourceId: string,
		windowSize = DEFAULT_SOURCE_CONTEXT_WINDOW,
		forModel = false,
	): Promise<SourceContextWindow | null> {
		const scope = forModel ? await readScenarioScope(cwd) : undefined;
		return lookupSourceContext(
			cwd,
			sourceId,
			windowSize,
			scope ? (records) => scopeScenarioEvidence(records, scope) : undefined,
		);
	}

	async searchSources(
		cwd: string,
		query: {
			keyword?: string;
			sender?: string;
			groupId?: string;
			since?: string;
			until?: string;
			order?: "latest" | "earliest";
			limit?: number;
		},
	) {
		return searchEvidenceRecords(cwd, {
			keyword: query.keyword,
			sender: query.sender,
			groupId: query.groupId,
			since: query.since,
			until: query.until,
			order: query.order,
			limit: query.limit,
		});
	}

	async searchSourcesWithStats(
		cwd: string,
		query: {
			keyword?: string;
			sender?: string;
			groupId?: string;
			since?: string;
			until?: string;
			order?: "latest" | "earliest";
			limit?: number;
		},
		forModel = false,
	): Promise<SearchEvidenceResult> {
		const scope = forModel ? await readScenarioScope(cwd) : undefined;
		return searchEvidenceWithStats(
			cwd,
			{
				keyword: query.keyword,
				sender: query.sender,
				groupId: query.groupId,
				since: query.since,
				until: query.until,
				order: query.order,
				limit: query.limit,
			},
			scope ? (records) => scopeScenarioEvidence(records, scope) : undefined,
		);
	}

	async listBriefings(cwd: string): Promise<SituationBriefing[]> {
		return listBriefings(cwd);
	}

	async loadRollingLedger(cwd: string, options?: { strict?: boolean }): Promise<RollingLedgerEntry[]> {
		return loadRollingLedger(cwd, options);
	}

	async saveRollingLedger(cwd: string, entries: RollingLedgerEntry[]): Promise<void> {
		return saveRollingLedger(cwd, entries);
	}

	/** 聚合局势书待掷骰/受阻、未定案情报、台账草案与手动登记为统一待裁定列表 */
	async buildPendingRulings(
		cwd: string,
		briefings: readonly SituationBriefing[],
		rollingLedger: readonly RollingLedgerEntry[],
	): Promise<PendingRulingItem[]> {
		return buildPendingRulings(cwd, briefings, rollingLedger);
	}

	async addPendingRuling(
		cwd: string,
		input: {
			title: string;
			detail?: string;
			faction?: string;
			turnLabel?: string;
			sourceRefs?: string[];
			sessionId?: string;
		},
	): Promise<PendingRulingItem> {
		const fields = preparePendingRuling(input);
		return this.withWorkspaceLock(cwd, async () => {
			const item = await appendPendingRuling(cwd, fields);
			this.emitCanvas({
				kind: "workspace_changed",
				cwd,
				reason: "pending_ruling_added",
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});
			return item;
		});
	}

	async updatePendingRuling(
		cwd: string,
		input: { id: string; status: PendingRulingStatus; note?: string; sessionId?: string },
	): Promise<PendingRulingItem[]> {
		const id = input.id.trim();
		if (!id) throw new Error("待裁定事项 ID 不能为空");
		const note = input.note?.trim() ?? "";
		return this.withWorkspaceLock(cwd, async () => {
			await storePendingResolution(cwd, id, input.status, note);
			this.emitCanvas({
				kind: "workspace_changed",
				cwd,
				reason: "pending_ruling_updated",
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});
			const [briefings, rollingLedger] = await Promise.all([
				this.listBriefings(cwd),
				this.loadRollingLedger(cwd),
			]);
			return this.buildPendingRulings(cwd, briefings, rollingLedger);
		});
	}

	async publishBriefing(input: PublishBriefingInput): Promise<{
		briefing: SituationBriefing;
		advancedGroups: string[];
		addedLedgerCount: number;
		remainingUnreportedCount: number;
		lintSummary?: WorldLintSummary;
	}> {
		return this.withArtifactWriteLock(input.cwd, async () => {
			const key = this.pullWindowKey(input.cwd, input.sessionId);
			return publishBriefingLocked(input, {
				getExposedWindow: () => this.exposedPullWindows.get(key),
				clearExposedWindow: () => this.exposedPullWindows.delete(key),
				emitCanvas: (event) => this.emitCanvas(event),
			});
		});
	}

	async correctWorldValue(cwd: string, edit: WorldValueCorrection): Promise<WorldStateDocument> {
		return this.withWorkspaceLock(cwd, async () => {
			const state = await correctWorldValueFile(cwd, edit);
			this.emitCanvas({ kind: "workspace_changed", cwd, reason: "world_state_updated" });
			return state;
		});
	}

	async getWorldState(cwd: string): Promise<WorldStateDocument | null> {
		await recoverPendingWorldFiles(cwd);
		return loadWorldState(cwd);
	}

	async upsertWorldState(
		cwd: string,
		patch: UpsertWorldStatePatch,
		sessionId?: string,
	): Promise<{ state: WorldStateDocument; lintSummary?: WorldLintSummary }> {
		return this.withWorkspaceLock(cwd, async () => {
			const manifest = await this.readManifest(cwd);
			const state = await upsertWorldStateFile(cwd, patch, manifest?.currentEra ?? "第一回合");
			this.emitCanvas({
				kind: "workspace_changed",
				cwd,
				reason: "world_state_updated",
				...(sessionId ? { sessionId } : {}),
			});
			let lintSummary: WorldLintSummary | undefined;
			try {
				lintSummary = summarizeLintReport(await lintWenyouWorld(cwd));
			} catch {
				// 体检提醒绝不阻断状态保存
			}
			return { state, ...(lintSummary ? { lintSummary } : {}) };
		});
	}

	async settleWorldState(input: {
		cwd: string;
		operations: readonly WorldSettleOperation[];
		dryRun?: boolean;
		turnLabel?: string;
		advanceTurn?: number;
		newEra?: string;
		newBaseYear?: number;
		summary?: string;
		faction?: string;
		category?: RollingLedgerCategory;
		sourceRefs?: string[];
		sessionId?: string;
	}): Promise<WorldSettleResult> {
		return this.withWorkspaceLock(input.cwd, async () => {
			await recoverPendingWorldFiles(input.cwd);
			const { settled, now, dryRun } = await withWorldFileLock(input.cwd, async () => {
				const existing = await loadWorldStateForWrite(input.cwd);
				if (!existing) {
					throw new Error(
						'当前工作区尚未建立 world-state.json，请先调用 wenyou_world_state({ action: "upsert" }) 初始化核心状态',
					);
				}
				const now = new Date().toISOString();
				const settled = computeWorldSettlement({
					state: existing,
					operations: input.operations,
					turnLabel: input.turnLabel,
					advanceTurn: input.advanceTurn,
					newEra: input.newEra,
					newBaseYear: input.newBaseYear,
					summary: input.summary,
					faction: input.faction,
					category: input.category,
					sourceRefs: input.sourceRefs,
					now,
				});

				const dryRun = input.dryRun === true;
				if (!dryRun) {
					const ledger = await this.loadRollingLedger(input.cwd, { strict: true });
					ledger.push(settled.ledgerEntry);
					const writes: WorldFileWrite[] = [
						{ key: "state", content: serializeWorldState(settled.nextState) },
					];
					if (input.newEra?.trim()) {
						const manifest = await prepareManifestEraWrite(
							input.cwd,
							settled.nextState.calendar.currentEra,
							now,
						);
						if (manifest) writes.push(manifest);
					}
					writes.push({ key: "ledger", content: serializeRollingLedger(ledger) });
					await commitWorldFiles(input.cwd, writes);
				}
				return { settled, now, dryRun };
			});
			if (!dryRun) {
				this.emitCanvas({
					kind: "workspace_changed",
					cwd: input.cwd,
					reason: "world_state_settled",
					...(input.sessionId ? { sessionId: input.sessionId } : {}),
				});
			}

			let lintSummary: WorldLintSummary | undefined;
			if (!dryRun) {
				try {
					lintSummary = summarizeLintReport(await lintWenyouWorld(input.cwd));
				} catch {
					// 体检提醒绝不阻断结算落盘
				}
			}

			return {
				dryRun,
				updatedAt: now,
				...(input.turnLabel?.trim() ? { turnLabel: input.turnLabel.trim() } : {}),
				changes: settled.changes,
				...(dryRun ? {} : { ledgerEntry: settled.ledgerEntry }),
				state: settled.nextState,
				...(lintSummary ? { lintSummary } : {}),
			};
		});
	}

	async lintWorld(cwd: string, options?: LintWorldOptions): Promise<WorldLintReport> {
		await recoverPendingWorldFiles(cwd);
		return lintWenyouWorld(cwd, options);
	}

	async listPolicies(cwd: string): Promise<PolicyArtifact[]> {
		return listPolicies(cwd);
	}

	async writeCanonMarkdown(cwd: string, relPath: string, content: string): Promise<string> {
		return this.withWorkspaceLock(cwd, async () => {
			const path = await createCanonDocument(cwd, relPath, content);
			this.emitCanvas({ kind: "workspace_changed", cwd, reason: "world_state_updated" });
			return path;
		});
	}

	async writePolicyDocx(input: {
		cwd: string;
		title: string;
		content: string;
		actor?: string;
		turnLabel?: string;
		serialNo?: string;
		author?: string;
		sessionId?: string;
	}): Promise<WenyouWritePolicyResult> {
		const prepared = await preparePolicy(input);
		if (!prepared) return { ok: false, error: "国策标题不能为空" };
		return this.withArtifactWriteLock(input.cwd, async () => {
			const result = await writePolicyLocked(input, prepared);
			if (!result.ok) return result;
			this.emitCanvas({
				kind: "policy_written",
				cwd: input.cwd,
				policy: result.artifact,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});
			return result;
		});
	}

	async listMaps(cwd: string): Promise<MapAssetItem[]> {
		return listMapAssets(cwd);
	}

	async listMapSnapshots(cwd: string): Promise<MapSnapshotSummary[]> {
		return listMapSnapshots(cwd);
	}

	async inspectMap(cwd: string, relPath: string, options?: MapInspectOptions): Promise<MapInspectResult> {
		return inspectMapSnapshot(cwd, relPath, options);
	}

	async diffMaps(
		cwd: string,
		fromRelPath: string,
		toRelPath: string,
		theaterId?: string,
	): Promise<MapSnapshotDiffResult> {
		return diffMapSnapshots(cwd, fromRelPath, toRelPath, theaterId);
	}

	async readMapSnapshotRaw(
		cwd: string,
		relPath: string,
	): Promise<{ relPath: string; fileName: string; content: string }> {
		return readMapSnapshotRaw(cwd, relPath);
	}

	async saveMapSnapshot(
		cwd: string,
		fileName: string,
		content: string,
		sessionId?: string,
	): Promise<MapSnapshotSummary> {
		return this.withWorkspaceLock(cwd, async () => {
			const saved = await saveMapSnapshot(cwd, fileName, content);
			this.emitCanvas({
				kind: "workspace_changed",
				cwd,
				reason: "map_snapshot_saved",
				...(sessionId ? { sessionId } : {}),
			});
			return saved;
		});
	}

	async listCanonDocs(cwd: string): Promise<WenyouCanonDocSummary[]> {
		return listCanonDocs(cwd);
	}

	async readCanonDoc(cwd: string, relPath: string): Promise<{ relPath: string; content: string }> {
		return readCanonDoc(cwd, relPath);
	}

	async getOverview(cwd: string): Promise<WenyouWorkspaceOverview> {
		await recoverPendingWorldFiles(cwd);
		const initialized = await this.isCampaignWorkspace(cwd);
		const manifest = await this.readManifest(cwd);
		const allEvidence = (await evidenceSnapshot(cwd)).records;
		const rawCursors = await loadCursors(cwd);
		const cursorsMap = refreshCursorStats(allEvidence, rawCursors);
		const cursors = Object.values(cursorsMap).sort((a, b) => a.groupId.localeCompare(b.groupId));
		const unreportedCount = cursors.reduce((sum, c) => sum + c.unreportedCount, 0);
		const [briefings, rollingLedger, policies, maps, canonDocs, worldState] = await Promise.all([
			this.listBriefings(cwd),
			this.loadRollingLedger(cwd),
			this.listPolicies(cwd),
			this.listMaps(cwd),
			this.listCanonDocs(cwd),
			loadWorldState(cwd),
		]);
		const pendingRulings = await this.buildPendingRulings(cwd, briefings, rollingLedger);

		return {
			cwd,
			initialized,
			worldTitle: manifest?.title ?? basename(cwd),
			worldId: manifest?.worldId ?? slugSafe(basename(cwd)),
			...(manifest?.currentEra ? { currentEra: manifest.currentEra } : {}),
			cursors,
			totalEvidenceCount: allEvidence.length,
			unreportedCount,
			briefings,
			rollingLedger,
			pendingRulings,
			policies,
			maps,
			canonDocs,
			...(worldState ? { worldState } : {}),
		};
	}
}
