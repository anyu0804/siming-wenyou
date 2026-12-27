import { isDocument, readDocument } from "../documents/read";
import { randomUUID } from "node:crypto";
import { type Dirent, existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import {
	type BriefingIntelCheck,
	type BriefingProgressItem,
	buildWenyouAssetUrl,
	type EvidenceMessageRecord,
	type GroupRole,
	type MapAssetItem,
	type MapInspectResult,
	type MapSnapshotDiffResult,
	type MapSnapshotSummary,
	type PendingRulingItem,
	type PendingRulingStatus,
	type PolicyArtifact,
	type RollingLedgerCategory,
	type RollingLedgerEntry,
	type RollingLedgerNumericChange,
	type SituationBriefing,
	type SourceContextWindow,
	WENYOU_STANDARD_DIRS,
	type WenyouBootstrapDigestResult,
	type WenyouCanonDocSummary,
	type WenyouCanvasEvent,
	type WenyouDigestGroupWatermark,
	type WenyouDigestPreview,
	type WenyouGlobalSearchResult,
	type WenyouLocalWorldStats,
	type WenyouPullQqResult,
	type WenyouSearchScope,
	type WenyouScenarioScope,
	type WenyouWorkspaceOverview,
	type WenyouWritePolicyResult,
	type WorldLintReport,
	type WorldLintSummary,
	type WorldSettleOperation,
	type WorldSettleResult,
	type WorldStateDocument,
} from "@percho/shared";
import { buildChatDigest } from "./chat-digest";
import { buildPolicyDocx } from "./docx-builder";
import { getLocalWorldStats, searchWenyouWorld } from "./local-index";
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
	computeUnreportedMessages,
	DEFAULT_SOURCE_CONTEXT_WINDOW,
	loadCursors,
	loadEvidenceRecords,
	lookupSourceContext,
	matchesDateBound,
	normalizeDateBound,
	pullQqGroupsIncremental,
	refreshCursorStats,
	type SearchEvidenceResult,
	saveCursors,
	searchEvidenceRecords,
	searchEvidenceWithStats,
} from "./qq-ingest";
import {
	assertRealTargetInsideWorkspace,
	isPrivateVaultPath,
	isRawChatPath,
	normalizeVaultPath,
	parseMarkdownWithFrontmatter,
	resolveRealPathInsideWorkspace,
} from "./vault-paths";
import { type LintWorldOptions, lintWenyouWorld, summarizeLintReport } from "./world-lint";
import {
	computeWorldSettlement,
	loadWorldState,
	loadWorldStateForWrite,
	prepareManifestEraWrite,
	serializeWorldState,
	type UpsertWorldStatePatch,
	correctWorldValue as correctWorldValueFile,
	upsertWorldState as upsertWorldStateFile,
	type WorldValueCorrection,
} from "./world-state";
import {
	commitWorldFiles,
	isMissingWorldFile,
	recoverPendingWorldFiles,
	withWorldFileLock,
	type WorldFileWrite,
} from "./world-state-transaction";

function serializeRollingLedger(entries: readonly RollingLedgerEntry[]): string {
	const normalized = entries.map((entry) => ({
		...entry,
		tag: entry.category === "unconfirmed_draft" ? "[未定案草案]" : entry.tag || `[${entry.category}]`,
	}));
	return `${JSON.stringify({ version: 1, entries: normalized }, null, 2)}\n`;
}

/** 待裁定信箱持久化文件（02-局势简报与台账/pending-rulings.json）；自动聚合项不入盘，只落人工裁定覆盖 */
interface PendingRulingManualItem {
	id: string;
	title: string;
	detail: string;
	faction?: string;
	turnLabel?: string;
	sourceRefs: string[];
	createdAt: string;
	status: PendingRulingStatus;
	resolutionNote?: string;
	resolvedAt?: string;
}

interface PendingRulingsStoreFile {
	version: 1;
	manualItems: PendingRulingManualItem[];
	resolutions: Record<string, { status: PendingRulingStatus; note?: string; resolvedAt?: string }>;
}

/** 自动聚合待裁定条目（确定性稳定 ID）；人工裁定结果通过 resolutions 覆盖，绝不改写原始局势书与台账 */
export function aggregatePendingRulingItems(
	store: PendingRulingsStoreFile,
	briefings: readonly SituationBriefing[],
	rollingLedger: readonly RollingLedgerEntry[],
): PendingRulingItem[] {
	const items: PendingRulingItem[] = [];
	for (const briefing of briefings) {
		for (const [idx, item] of briefing.progressItems.entries()) {
			if (item.status !== "pending_roll" && item.status !== "blocked") continue;
			items.push({
				id: `briefing-progress:${briefing.id}:${idx}`,
				origin: "briefing_progress",
				originLabel: item.status === "pending_roll" ? "待掷骰" : "受阻",
				title: item.title,
				detail: item.detail,
				turnLabel: briefing.turnLabel,
				sourceRefs: [...item.sourceRefs],
				createdAt: briefing.createdAt,
				status: "pending",
			});
		}
		for (const [idx, check] of briefing.intelChecks.entries()) {
			if (check.reliability !== "unconfirmed_draft") continue;
			items.push({
				id: `briefing-intel:${briefing.id}:${idx}`,
				origin: "briefing_intel",
				originLabel: "未定案草案",
				title: check.claim,
				detail: check.verdict,
				turnLabel: briefing.turnLabel,
				sourceRefs: [...check.sourceRefs],
				createdAt: briefing.createdAt,
				status: "pending",
			});
		}
	}
	for (const entry of rollingLedger) {
		if (entry.category !== "unconfirmed_draft" && !entry.tag.includes("未定案草案")) continue;
		items.push({
			id: `ledger:${entry.id}`,
			origin: "ledger_draft",
			originLabel: "台账草案",
			title: entry.summary.replace(/^\[未定案草案\]\s*/, ""),
			detail: entry.summary,
			...(entry.faction ? { faction: entry.faction } : {}),
			sourceRefs: [...entry.sourceRefs],
			createdAt: entry.updatedAt,
			status: "pending",
		});
	}
	for (const manual of store.manualItems) {
		items.push({
			id: manual.id,
			origin: "manual",
			originLabel: "手动登记",
			title: manual.title,
			detail: manual.detail,
			...(manual.faction ? { faction: manual.faction } : {}),
			...(manual.turnLabel ? { turnLabel: manual.turnLabel } : {}),
			sourceRefs: [...manual.sourceRefs],
			createdAt: manual.createdAt,
			status: manual.status,
			...(manual.status === "pending" ? {} : { resolutionNote: manual.resolutionNote }),
			...(manual.status === "pending" || !manual.resolvedAt ? {} : { resolvedAt: manual.resolvedAt }),
		});
	}
	const withResolution = items.map((item) => {
		if (item.origin === "manual") return item;
		const resolution = store.resolutions[item.id];
		if (!resolution) return item;
		return {
			...item,
			status: resolution.status,
			...(resolution.status === "pending" || !resolution.note ? {} : { resolutionNote: resolution.note }),
			...(resolution.status === "pending" || !resolution.resolvedAt ? {} : { resolvedAt: resolution.resolvedAt }),
		};
	});
	const rank = (status: PendingRulingStatus) => (status === "pending" ? 0 : 1);
	return withResolution.sort(
		(a, b) =>
			rank(a.status) - rank(b.status) ||
			(b.createdAt || "").localeCompare(a.createdAt || "") ||
			a.id.localeCompare(b.id),
	);
}

/** Never infer a scenario from prose, dates, a nickname, or an embedded quotation. */
function normalizeScenarioScope(scope: WenyouScenarioScope): WenyouScenarioScope {
	const label = scope.label.trim();
	const openingSourceId = scope.openingSourceId.trim();
	const closingSourceId = scope.closingSourceId?.trim();
	const assignedSourceIds = scope.assignedSourceIds?.map((id) => id.trim()).filter(Boolean);
	if (!label || /[【】\r\n]/.test(label) || !openingSourceId) {
		throw new Error("请填写剧本名和开本消息的出处编号");
	}
	return { label, openingSourceId, ...(closingSourceId ? { closingSourceId } : {}), ...(assignedSourceIds?.length ? { assignedSourceIds } : {}) };
}

export function scopeScenarioEvidence(
	records: readonly EvidenceMessageRecord[],
	scope: WenyouScenarioScope,
): EvidenceMessageRecord[] {
	const start = records.findIndex((rec) => rec.sourceId === scope.openingSourceId);
	if (start < 0) return [];
	const groupId = records[start]!.groupId;
	const end = scope.closingSourceId
		? records.findIndex((rec) => rec.sourceId === scope.closingSourceId && rec.groupId === groupId)
		: records.length - 1;
	if (end < start) return [];
	const assigned = new Set([scope.openingSourceId, ...(scope.closingSourceId ? [scope.closingSourceId] : []), ...(scope.assignedSourceIds ?? [])]);
	const tag = "【" + scope.label + "】";
	return records.slice(start, end + 1).filter((rec) => rec.groupId === groupId &&
		(assigned.has(rec.sourceId) || rec.text.trimStart().startsWith(tag)));
}

const MAP_IMAGE_EXTS = new Set([
	".svg",
	".png",
	".jpg",
	".jpeg",
	".jfif",
	".webp",
	".avif",
	".gif",
	".bmp",
	".tif",
	".tiff",
]);
const SERIAL_NO_RE = /^[A-Za-z0-9_-]{1,24}$/;
export const DEFAULT_PULL_EXPOSURE_LIMIT = 80;

function normalizeWorkspaceKey(cwd: string): string {
	const resolved = resolve(cwd);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 出处编号保留；只清理已知账号与明确标成 QQ 的号码，避免误删人口等史实数字。 */
export function createQqDocumentRedactor(records: readonly EvidenceMessageRecord[]) {
	const numericIds = new Set(records.map((record) => record.senderId).filter(Boolean));
	const sources = new Set(records.map((record) => record.sourceId));
	const label =
		/((?:QQ\s*(?:ID|UIN|号(?:码)?|账号|帐号|群号)?|群号码?|腾讯QQ)\s*[：:=]?\s*[（(]?[\t ]*)([1-9][0-9]{4,11})(?![0-9])/gi;
	return (text: string): string =>
		text.replace(/\[([^\]\r\n]+)\]|[^[]+|\[/g, (part, source: string | undefined) => {
			if (source && sources.has(source)) return part;
			return part
				.replace(label, "$1〔已隐藏〕")
				.replace(/(?<![0-9])[1-9][0-9]{4,11}(?![0-9])/g, (number) =>
					numericIds.has(number) ? "〔QQ号已隐藏〕" : number,
				);
		});
}

function slugSafe(raw: string): string {
	return (
		raw
			.trim()
			.replace(/[\\/:*?"<>|]+/g, "-")
			.replace(/\s+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 64) || "untitled"
	);
}

async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	try {
		await writeFile(tmp, content, "utf8");
		await rename(tmp, filePath);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw err;
	}
}

async function atomicWriteBuffer(filePath: string, content: Buffer): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	try {
		await writeFile(tmp, content);
		await rename(tmp, filePath);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw err;
	}
}

async function walkRelativeFiles(root: string, relPrefix = ""): Promise<string[]> {
	const dir = relPrefix ? join(root, relPrefix) : root;
	if (!existsSync(dir)) return [];
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			out.push(...(await walkRelativeFiles(root, rel)));
		} else if (entry.isFile()) {
			out.push(rel);
		}
	}
	return out;
}

export interface PublishBriefingInput {
	cwd: string;
	title: string;
	turnLabel: string;
	headline: string;
	progressItems: BriefingProgressItem[];
	diplomacySummary: string;
	intelChecks: BriefingIntelCheck[];
	strategicJudgment: string;
	coveredSourceIds?: string[];
	digestId?: string;
	advanceUpTo?: Array<{ groupId: string; upToSourceId: string }>;
	ledgerUpdates?: Array<{
		category: RollingLedgerCategory;
		faction?: string;
		summary: string;
		sourceRefs?: string[];
	}>;
	sessionId?: string;
}

const MAX_STORED_DIGESTS = 10;

interface StoredDigestGroupSnapshot {
	groupId: string;
	groupName: string;
	role: GroupRole;
	fromSourceId: string | null;
	toSourceId: string;
	rawCount: number;
	keptCount: number;
	baseReportedSourceId: string | null;
	rawSourceIds: string[];
}

interface StoredDigestRecord {
	digestId: string;
	createdAt: string;
	mode: "light" | "heavy";
	since?: string;
	until?: string;
	groupWatermarks: WenyouDigestGroupWatermark[];
	groups: StoredDigestGroupSnapshot[];
}

export interface ParsedCampaignManifest {
	worldId: string;
	title: string;
	currentEra?: string;
}

export class WenyouService {
	readonly ntqq: NtqqSyncService;
	private readonly workspaceLocks = new Map<string, Promise<unknown>>();
	private readonly exposedPullWindows = new Map<string, Set<string>>();

	constructor(
		private readonly emitCanvasEvent?: (event: WenyouCanvasEvent) => void,
		ntqqOptions?: NtqqSyncServiceOptions,
	) {
		this.ntqq = new NtqqSyncService(ntqqOptions);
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

	private async withWorkspaceLock<T>(cwd: string, task: () => Promise<T>): Promise<T> {
		const key = normalizeWorkspaceKey(cwd);
		const prev = this.workspaceLocks.get(key) ?? Promise.resolve();
		const next = prev.then(task, task);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		this.workspaceLocks.set(key, settled);
		try {
			return await next;
		} finally {
			if (this.workspaceLocks.get(key) === settled) {
				this.workspaceLocks.delete(key);
			}
		}
	}

	/** 跨服务实例串行分配产物编号、读取发布游标和落盘，不能只锁单个实例。 */
	private async withArtifactWriteLock<T>(cwd: string, task: () => Promise<T>): Promise<T> {
		return this.withWorkspaceLock(cwd, async () => {
			await mkdir(cwd, { recursive: true });
			return withWorldFileLock(cwd, task);
		});
	}

	async initCampaign(
		cwd: string,
		options?: { worldTitle?: string; currentEra?: string; sessionId?: string; scenarioScope?: WenyouScenarioScope },
	): Promise<WenyouWorkspaceOverview> {
		for (const dir of WENYOU_STANDARD_DIRS) {
			await mkdir(join(cwd, dir), { recursive: true });
		}
		await mkdir(join(cwd, "02-局势简报与台账", "briefings"), { recursive: true });

		const manifestPath = join(cwd, "manifest.json");
		const worldTitle = options?.worldTitle?.trim() || basename(cwd) || "新建推演战役";
		const currentEra = options?.currentEra?.trim() || "第一回合";
		const scenarioScope = options?.scenarioScope && normalizeScenarioScope(options.scenarioScope);
		if (scenarioScope && existsSync(manifestPath)) {
			throw new Error("请在新世界启用分本整理，旧世界档案不会被覆盖");
		}
		if (!existsSync(manifestPath)) {
			const manifest = {
				schemaVersion: 1,
				worldId: slugSafe(worldTitle).toLowerCase(),
				title: worldTitle,
				currentEra,
				updatedAt: new Date().toISOString(),
				branches: [{ id: "main", title: "主线", currentEra }],
				bindings: [],
			};
			await atomicWriteUtf8(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
		}

		if (scenarioScope) {
			await atomicWriteUtf8(join(cwd, ".wenyou", "scenario-scope.json"), JSON.stringify(scenarioScope) + "\n");
		}

		const ledgerPath = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		if (!existsSync(ledgerPath)) {
			await atomicWriteUtf8(ledgerPath, `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`);
		}

		const cursorsFile = join(cwd, ".wenyou", "cursors.json");
		if (!existsSync(cursorsFile)) {
			await atomicWriteUtf8(cursorsFile, `${JSON.stringify({ version: 1, groups: {} }, null, 2)}\n`);
		}

		this.emitCanvas({
			kind: "workspace_changed",
			cwd,
			reason: "init_campaign",
			...(options?.sessionId ? { sessionId: options.sessionId } : {}),
		});
		return this.getOverview(cwd);
	}

	async readManifest(cwd: string): Promise<ParsedCampaignManifest | null> {
		const file = join(cwd, "manifest.json");
		if (!existsSync(file)) return null;
		try {
			const raw = JSON.parse(await readFile(file, "utf8")) as {
				worldId?: string;
				title?: string;
				currentEra?: string;
				branches?: Array<{
					currentEra?: string;
				}>;
			};
			const firstBranch = raw.branches?.[0];
			return {
				worldId: raw.worldId || slugSafe(basename(cwd)),
				title: raw.title || basename(cwd),
				currentEra: raw.currentEra ?? firstBranch?.currentEra,
			};
		} catch {
			return null;
		}
	}

	private async readScenarioScope(cwd: string): Promise<WenyouScenarioScope | undefined> {
		const path = join(cwd, ".wenyou", "scenario-scope.json");
		if (!existsSync(path)) return undefined;
		return normalizeScenarioScope(JSON.parse(await readFile(path, "utf8")) as WenyouScenarioScope);
	}

	async scenarioEvidence(
		cwd: string,
		records: readonly EvidenceMessageRecord[],
		completeArchive = true,
	): Promise<EvidenceMessageRecord[]> {
		const scope = await this.readScenarioScope(cwd);
		if (!scope) return [...records];
		if (completeArchive) return scopeScenarioEvidence(records, scope);
		const ids = new Set(scopeScenarioEvidence(await loadEvidenceRecords(cwd), scope).map((record) => record.sourceId));
		return records.filter((record) => ids.has(record.sourceId));
	}

	async isCampaignWorkspace(cwd: string): Promise<boolean> {
		return (
			existsSync(join(cwd, "manifest.json")) ||
			existsSync(join(cwd, ".wenyou")) ||
			existsSync(join(cwd, "00-群聊收集")) ||
			existsSync(join(cwd, "02-局势简报与台账"))
		);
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

			const fileResult = await pullQqGroupsIncremental(cwd, groupId);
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

	private digestsJsonPath(cwd: string): string {
		return join(cwd, ".wenyou", "digests.json");
	}

	private async loadStoredDigests(cwd: string): Promise<StoredDigestRecord[]> {
		const file = this.digestsJsonPath(cwd);
		if (!existsSync(file)) return [];
		try {
			const raw = JSON.parse(await readFile(file, "utf8")) as { digests?: unknown[] } | unknown[];
			const list = Array.isArray(raw) ? raw : Array.isArray(raw?.digests) ? raw.digests : [];
			return list.filter((item): item is StoredDigestRecord =>
				Boolean(
					item && typeof item === "object" && typeof (item as StoredDigestRecord).digestId === "string",
				),
			);
		} catch {
			return [];
		}
	}

	private async saveStoredDigest(cwd: string, record: StoredDigestRecord): Promise<void> {
		const existing = await this.loadStoredDigests(cwd);
		const deduped = existing.filter((d) => d.digestId !== record.digestId);
		deduped.push(record);
		const trimmed = deduped.slice(-MAX_STORED_DIGESTS);
		await atomicWriteUtf8(
			this.digestsJsonPath(cwd),
			`${JSON.stringify({ version: 1, digests: trimmed }, null, 2)}\n`,
		);
	}

	private async findStoredDigest(cwd: string, digestId: string): Promise<StoredDigestRecord | null> {
		const list = await this.loadStoredDigests(cwd);
		return list.find((d) => d.digestId === digestId) ?? null;
	}

	private async resolveGroupMetadataMaps(
		cwd: string,
	): Promise<{ groupRoles: Map<string, GroupRole>; groupNames: Map<string, string> }> {
		const [cursors, bindings] = await Promise.all([
			loadCursors(cwd),
			this.ntqq.getCampaignBindings(cwd).catch(() => []),
		]);
		const groupRoles = new Map<string, GroupRole>();
		const groupNames = new Map<string, string>();
		for (const cur of Object.values(cursors)) {
			if (cur.role) groupRoles.set(cur.groupId, cur.role);
			if (cur.groupName) groupNames.set(cur.groupId, cur.groupName);
		}
		for (const b of bindings) {
			if (b.role) groupRoles.set(b.groupId, b.role);
			if (b.groupName) groupNames.set(b.groupId, b.groupName);
		}
		return { groupRoles, groupNames };
	}

	async getLocalStats(
		cwd: string,
		options?: { since?: string; until?: string },
	): Promise<WenyouLocalWorldStats> {
		return getLocalWorldStats(cwd, options);
	}

	async previewDigest(
		cwd: string,
		options?: { mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number },
	): Promise<WenyouDigestPreview> {
		const [allEvidence, rawCursors, meta] = await Promise.all([
			loadEvidenceRecords(cwd),
			loadCursors(cwd),
			this.resolveGroupMetadataMaps(cwd),
		]);
		const cursors = refreshCursorStats(allEvidence, rawCursors);
		const hasDateFilter = Boolean(options?.since?.trim() || options?.until?.trim());
		const unreported = computeUnreportedMessages(allEvidence, cursors);
		const scoped = await this.scenarioEvidence(cwd, allEvidence);
		const pending = new Set(unreported.map((record) => record.sourceId));
		const scopedPending = scoped.filter((record) => pending.has(record.sourceId));
		const sourceRecords = hasDateFilter || !scopedPending.length ? scoped : scopedPending;
		const built = buildChatDigest(sourceRecords, {
			mode: options?.mode,
			since: options?.since,
			until: options?.until,
			maxChars: options?.maxChars,
			groupRoles: meta.groupRoles,
			groupNames: meta.groupNames,
		});
		return {
			mode: built.mode,
			...(built.since ? { since: built.since } : {}),
			...(built.until ? { until: built.until } : {}),
			rawMessageCount: built.rawMessageCount,
			keptUnitCount: built.keptUnitCount,
			noiseFilteredCount: built.noiseFilteredCount,
			digestChars: built.digestChars,
			estimatedTokensDs: built.estimatedTokensDs,
			estimatedTokensOai: built.estimatedTokensOai,
			groupWatermarks: built.groupWatermarks,
		};
	}

	private async persistBuiltDigest(
		cwd: string,
		built: ReturnType<typeof buildChatDigest>,
		cursors: Record<string, { lastReportedSourceId: string | null }>,
	): Promise<WenyouBootstrapDigestResult> {
		const preview: WenyouDigestPreview = {
			mode: built.mode,
			...(built.since ? { since: built.since } : {}),
			...(built.until ? { until: built.until } : {}),
			rawMessageCount: built.rawMessageCount,
			keptUnitCount: built.keptUnitCount,
			noiseFilteredCount: built.noiseFilteredCount,
			digestChars: built.digestChars,
			estimatedTokensDs: built.estimatedTokensDs,
			estimatedTokensOai: built.estimatedTokensOai,
			groupWatermarks: built.groupWatermarks,
		};
		if (built.keptUnitCount === 0 || !built.digestText) {
			return {
				...preview,
				digestId: null,
				digestText: "",
				emptyReason: built.emptyReason ?? "所选范围内暂无有效史料消息。",
			};
		}

		const digestId = `dg-${randomUUID().slice(0, 12)}`;
		const createdAt = new Date().toISOString();
		const groups: StoredDigestGroupSnapshot[] = built.groupWatermarks.map((wm) => ({
			...wm,
			baseReportedSourceId: cursors[wm.groupId]?.lastReportedSourceId ?? null,
			rawSourceIds: built.groupRawSourceIds[wm.groupId] ?? [],
		}));
		await this.saveStoredDigest(cwd, {
			digestId,
			createdAt,
			mode: built.mode,
			...(built.since ? { since: built.since } : {}),
			...(built.until ? { until: built.until } : {}),
			groupWatermarks: built.groupWatermarks,
			groups,
		});

		return {
			...preview,
			digestId,
			digestText: built.digestText,
		};
	}

	async buildBootstrapDigest(
		cwd: string,
		options?: { mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number },
	): Promise<WenyouBootstrapDigestResult> {
		return this.withWorkspaceLock(cwd, async () => {
			if (!existsSync(join(cwd, ".wenyou", "evidence.jsonl")) && existsSync(join(cwd, "00-群聊收集"))) {
				await pullQqGroupsIncremental(cwd);
			}
			const [allEvidence, rawCursors, meta] = await Promise.all([
				loadEvidenceRecords(cwd),
				loadCursors(cwd),
				this.resolveGroupMetadataMaps(cwd),
			]);
			const cursors = refreshCursorStats(allEvidence, rawCursors);
			const hasDateFilter = Boolean(options?.since?.trim() || options?.until?.trim());
			const unreported = computeUnreportedMessages(allEvidence, cursors);
			const scoped = await this.scenarioEvidence(cwd, allEvidence);
		const pending = new Set(unreported.map((record) => record.sourceId));
		const scopedPending = scoped.filter((record) => pending.has(record.sourceId));
		const sourceRecords = hasDateFilter || !scopedPending.length ? scoped : scopedPending;
			const built = buildChatDigest(sourceRecords, {
				mode: options?.mode,
				since: options?.since,
				until: options?.until,
				maxChars: options?.maxChars,
				groupRoles: meta.groupRoles,
				groupNames: meta.groupNames,
			});
			return this.persistBuiltDigest(cwd, built, cursors);
		});
	}

	/** 对指定未汇报消息集生成并落盘工作区级预提纯快照（供 wenyou_pull_qq digest 分支调用） */
	async buildDigestForMessages(
		cwd: string,
		messages: readonly EvidenceMessageRecord[],
		options?: { mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number },
	): Promise<WenyouBootstrapDigestResult> {
		return this.withWorkspaceLock(cwd, async () => {
			const [rawCursors, meta] = await Promise.all([loadCursors(cwd), this.resolveGroupMetadataMaps(cwd)]);
			const built = buildChatDigest(await this.scenarioEvidence(cwd, messages, false), {
				mode: options?.mode,
				since: options?.since,
				until: options?.until,
				maxChars: options?.maxChars,
				groupRoles: meta.groupRoles,
				groupNames: meta.groupNames,
			});
			return this.persistBuiltDigest(cwd, built, rawCursors);
		});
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
		return searchWenyouWorld(cwd, options);
	}

	/**
	 * 轻量读取工作区极简单行态势头（<= 80 字）：
	 * 仅读 manifest.json + .wenyou/cursors.json + 简报目录文件名，绝不扫描 evidence.jsonl。
	 */
	async readLightweightStatusLine(cwd: string): Promise<string | null> {
		if (!(await this.isCampaignWorkspace(cwd))) return null;
		const [manifest, cursors] = await Promise.all([this.readManifest(cwd), loadCursors(cwd)]);
		let totalIngested = 0;
		let unreportedCount = 0;
		for (const cur of Object.values(cursors)) {
			totalIngested += Math.max(0, Number(cur.totalIngested) || 0);
			unreportedCount += Math.max(0, Number(cur.unreportedCount) || 0);
		}
		let latestBriefingId: string | null = null;
		const briefingsDir = join(cwd, "02-局势简报与台账", "briefings");
		if (existsSync(briefingsDir)) {
			try {
				const entries = await readdir(briefingsDir, { withFileTypes: true });
				let bestNum = -1;
				for (const entry of entries) {
					if (!entry.isFile()) continue;
					const m = entry.name.match(/^(briefing-(\d+))/);
					if (m?.[1] && m[2]) {
						const n = Number.parseInt(m[2], 10);
						if (Number.isFinite(n) && n > bestNum) {
							bestNum = n;
							latestBriefingId = m[1];
						}
					}
				}
			} catch {
				// ignore unreadable briefings dir
			}
		}
		const title = (manifest?.title || basename(cwd) || "文游战役").replace(/\s+/g, " ").trim().slice(0, 16);
		const era = (manifest?.currentEra || "未定").replace(/\s+/g, " ").trim().slice(0, 12);
		const line = `[司命态] ${title}｜${era}｜消息${totalIngested}(未报${unreportedCount})｜简报${latestBriefingId ?? "无"}`;
		return line.length <= 80 ? line : line.slice(0, 80);
	}

	async lookupSource(
		cwd: string,
		sourceId: string,
		windowSize = DEFAULT_SOURCE_CONTEXT_WINDOW,
		forModel = false,
	): Promise<SourceContextWindow | null> {
		const scope = forModel ? await this.readScenarioScope(cwd) : undefined;
		return lookupSourceContext(cwd, sourceId, windowSize, scope ? (records) => scopeScenarioEvidence(records, scope) : undefined);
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
		const scope = forModel ? await this.readScenarioScope(cwd) : undefined;
		return searchEvidenceWithStats(cwd, {
			keyword: query.keyword,
			sender: query.sender,
			groupId: query.groupId,
			since: query.since,
			until: query.until,
			order: query.order,
			limit: query.limit,
		}, scope ? (records) => scopeScenarioEvidence(records, scope) : undefined);
	}

	async listBriefings(cwd: string): Promise<SituationBriefing[]> {
		const dir = join(cwd, "02-局势简报与台账", "briefings");
		if (!existsSync(dir)) return [];
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const briefings: SituationBriefing[] = [];
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
			try {
				const raw = JSON.parse(await readFile(join(dir, entry.name), "utf8")) as unknown;
				if (!raw || typeof raw !== "object") continue;
				const parsed = raw as Partial<SituationBriefing>;
				if (typeof parsed.id !== "string" || typeof parsed.headline !== "string") continue;
				const progressItems: BriefingProgressItem[] = Array.isArray(parsed.progressItems)
					? parsed.progressItems
							.filter((item): item is BriefingProgressItem => Boolean(item && typeof item === "object"))
							.map((item) => ({
								title: typeof item.title === "string" ? item.title : "",
								detail: typeof item.detail === "string" ? item.detail : "",
								status: item.status ?? "in_progress",
								sourceRefs: Array.isArray(item.sourceRefs)
									? item.sourceRefs.filter((r): r is string => typeof r === "string")
									: [],
							}))
					: [];
				const intelChecks: BriefingIntelCheck[] = Array.isArray(parsed.intelChecks)
					? parsed.intelChecks
							.filter((item): item is BriefingIntelCheck => Boolean(item && typeof item === "object"))
							.map((item) => ({
								claim: typeof item.claim === "string" ? item.claim : "",
								reliability: item.reliability ?? "unconfirmed_draft",
								verdict: typeof item.verdict === "string" ? item.verdict : "",
								sourceRefs: Array.isArray(item.sourceRefs)
									? item.sourceRefs.filter((r): r is string => typeof r === "string")
									: [],
							}))
					: [];
				briefings.push({
					id: parsed.id,
					title: typeof parsed.title === "string" ? parsed.title : parsed.id,
					turnLabel: typeof parsed.turnLabel === "string" ? parsed.turnLabel : "",
					createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
					headline: parsed.headline,
					progressItems,
					diplomacySummary: typeof parsed.diplomacySummary === "string" ? parsed.diplomacySummary : "",
					intelChecks,
					strategicJudgment: typeof parsed.strategicJudgment === "string" ? parsed.strategicJudgment : "",
					coveredSourceIds: Array.isArray(parsed.coveredSourceIds)
						? parsed.coveredSourceIds.filter((r): r is string => typeof r === "string")
						: [],
					...(Array.isArray(parsed.coveredRanges)
						? {
								coveredRanges: parsed.coveredRanges
									.filter((r): r is NonNullable<SituationBriefing["coveredRanges"]>[number] =>
										Boolean(
											r &&
												typeof r === "object" &&
												typeof r.groupId === "string" &&
												typeof r.toSourceId === "string",
										),
									)
									.map((r) => ({
										groupId: r.groupId,
										fromSourceId: typeof r.fromSourceId === "string" ? r.fromSourceId : null,
										toSourceId: r.toSourceId,
										count: Number.isFinite(Number(r.count)) ? Number(r.count) : 0,
									})),
							}
						: {}),
					markdownPath: typeof parsed.markdownPath === "string" ? parsed.markdownPath : "",
					jsonPath:
						typeof parsed.jsonPath === "string"
							? parsed.jsonPath
							: `02-局势简报与台账/briefings/${entry.name}`,
				});
			} catch {
				// ignore malformed or unreadable briefing json
			}
		}
		return briefings.sort(
			(a, b) => (b.createdAt || "").localeCompare(a.createdAt || "") || b.id.localeCompare(a.id),
		);
	}

	async loadRollingLedger(cwd: string, options?: { strict?: boolean }): Promise<RollingLedgerEntry[]> {
		const file = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		try {
			if (options?.strict) await assertRealTargetInsideWorkspace(cwd, file);
			const text = await readFile(file, "utf8");
			const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as { entries?: unknown[] } | unknown[];
			const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : null;
			if (!list) {
				if (options?.strict) throw new Error("台账条目列表格式无效");
				return [];
			}
			const out: RollingLedgerEntry[] = [];
			for (const rawEntry of list) {
				if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
					if (options?.strict) throw new Error("台账含有格式无效的条目");
					continue;
				}
				const entry = rawEntry as Partial<RollingLedgerEntry>;
				const category = typeof entry.category === "string" && entry.category ? entry.category : "fact";
				const tag =
					category === "unconfirmed_draft"
						? "[未定案草案]"
						: typeof entry.tag === "string" && entry.tag
							? entry.tag
							: `[${category}]`;
				out.push({
					id: typeof entry.id === "string" && entry.id ? entry.id : `ledger-${out.length + 1}`,
					category: category as RollingLedgerCategory,
					tag,
					...(typeof entry.faction === "string" && entry.faction ? { faction: entry.faction } : {}),
					summary: typeof entry.summary === "string" ? entry.summary : "",
					updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
					sourceRefs: Array.isArray(entry.sourceRefs)
						? entry.sourceRefs.filter((r): r is string => typeof r === "string")
						: [],
					...(Array.isArray(entry.numericChanges) && entry.numericChanges.length > 0
						? {
								numericChanges: entry.numericChanges.filter((c): c is RollingLedgerNumericChange =>
									Boolean(
										c &&
											typeof c === "object" &&
											typeof c.targetId === "string" &&
											typeof c.metric === "string" &&
											Number.isFinite(Number(c.before)) &&
											Number.isFinite(Number(c.after)),
									),
								),
							}
						: {}),
				});
			}
			return out;
		} catch (error) {
			if (options?.strict && !isMissingWorldFile(error)) {
				throw new Error("rolling-ledger.json 无法读取或解析，已保留原文件", { cause: error });
			}
			return [];
		}
	}

	async saveRollingLedger(cwd: string, entries: RollingLedgerEntry[]): Promise<void> {
		const file = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		await atomicWriteUtf8(file, serializeRollingLedger(entries));
	}

	private pendingRulingsPath(cwd: string): string {
		return join(cwd, "02-局势简报与台账", "pending-rulings.json");
	}

	/** 读取待裁定信箱存档；文件不存在或损坏时安全回退为空结构，绝不影响原始局势书与台账 */
	private async loadPendingRulingsStore(cwd: string): Promise<PendingRulingsStoreFile> {
		const file = this.pendingRulingsPath(cwd);
		if (!existsSync(file)) return { version: 1, manualItems: [], resolutions: {} };
		try {
			const raw = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")) as Partial<
				PendingRulingsStoreFile
			> | null;
			const manualItems = Array.isArray(raw?.manualItems)
				? raw.manualItems.filter(
						(item): item is PendingRulingManualItem =>
							Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.title === "string"),
					)
				: [];
			const resolutions: PendingRulingsStoreFile["resolutions"] = {};
			if (raw?.resolutions && typeof raw.resolutions === "object" && !Array.isArray(raw.resolutions)) {
				for (const [id, resolution] of Object.entries(raw.resolutions)) {
					if (
						resolution &&
						typeof resolution === "object" &&
						(resolution.status === "pending" || resolution.status === "resolved" || resolution.status === "dismissed")
					) {
						resolutions[id] = {
							status: resolution.status,
							...(typeof resolution.note === "string" && resolution.note ? { note: resolution.note } : {}),
							...(typeof resolution.resolvedAt === "string" && resolution.resolvedAt
								? { resolvedAt: resolution.resolvedAt }
								: {}),
						};
					}
				}
			}
			return { version: 1, manualItems, resolutions };
		} catch {
			return { version: 1, manualItems: [], resolutions: {} };
		}
	}

	private async savePendingRulingsStore(cwd: string, store: PendingRulingsStoreFile): Promise<void> {
		await atomicWriteUtf8(
			this.pendingRulingsPath(cwd),
			`${JSON.stringify({ version: 1, manualItems: store.manualItems, resolutions: store.resolutions }, null, 2)}\n`,
		);
	}

	/** 聚合局势书待掷骰/受阻、未定案情报、台账草案与手动登记为统一待裁定列表 */
	async buildPendingRulings(
		cwd: string,
		briefings: readonly SituationBriefing[],
		rollingLedger: readonly RollingLedgerEntry[],
	): Promise<PendingRulingItem[]> {
		const store = await this.loadPendingRulingsStore(cwd);
		return aggregatePendingRulingItems(store, briefings, rollingLedger);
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
		const title = input.title.trim();
		if (!title) throw new Error("待裁定事项标题不能为空");
		const sourceRefs = [
			...new Set(
				(input.sourceRefs ?? [])
					.map((ref) => ref.trim().replace(/^\[|\]$/g, ""))
					.filter(Boolean),
			),
		];
		const detail = input.detail?.trim() ?? "";
		const faction = input.faction?.trim() ?? "";
		const turnLabel = input.turnLabel?.trim() ?? "";
		return this.withWorkspaceLock(cwd, async () => {
			const store = await this.loadPendingRulingsStore(cwd);
			const createdAt = new Date().toISOString();
			const id = `manual:${randomUUID().slice(0, 12)}`;
			const manual: PendingRulingManualItem = {
				id,
				title,
				detail,
				...(faction ? { faction } : {}),
				...(turnLabel ? { turnLabel } : {}),
				sourceRefs,
				createdAt,
				status: "pending",
			};
			store.manualItems.push(manual);
			await this.savePendingRulingsStore(cwd, store);
			this.emitCanvas({
				kind: "workspace_changed",
				cwd,
				reason: "pending_ruling_added",
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});
			return {
				id,
				origin: "manual",
				originLabel: "手动登记",
				title,
				detail,
				...(faction ? { faction } : {}),
				...(turnLabel ? { turnLabel } : {}),
				sourceRefs,
				createdAt,
				status: "pending",
			};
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
			const store = await this.loadPendingRulingsStore(cwd);
			const now = new Date().toISOString();
			const manual = store.manualItems.find((item) => item.id === id);
			if (manual) {
				manual.status = input.status;
				if (input.status === "pending") {
					delete manual.resolutionNote;
					delete manual.resolvedAt;
				} else {
					if (note) manual.resolutionNote = note;
					else delete manual.resolutionNote;
					manual.resolvedAt = now;
				}
			} else if (input.status === "pending") {
				delete store.resolutions[id];
			} else {
				store.resolutions[id] = {
					status: input.status,
					...(note ? { note } : {}),
					resolvedAt: now,
				};
			}
			await this.savePendingRulingsStore(cwd, store);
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

	private renderBriefingMarkdown(b: SituationBriefing): string {
		const lines: string[] = [
			`# ${b.title}`,
			"",
			`> 轮次：${b.turnLabel}｜生成时间：${b.createdAt}｜编号：${b.id}`,
			"",
			`## 核心结论`,
			"",
			b.headline,
			"",
			`## 【进度】`,
			"",
		];
		for (const item of b.progressItems) {
			const refs = item.sourceRefs.length ? ` ${item.sourceRefs.map((r) => `[${r}]`).join(" ")}` : "";
			lines.push(`- **${item.title}**（${item.status}）：${item.detail}${refs}`);
		}
		lines.push("", `## 【外交局势】`, "", b.diplomacySummary, "", `## 【情报核查】`, "");
		for (const check of b.intelChecks) {
			const refs = check.sourceRefs.length ? ` ${check.sourceRefs.map((r) => `[${r}]`).join(" ")}` : "";
			lines.push(`- [${check.reliability}] **${check.claim}** — ${check.verdict}${refs}`);
		}
		lines.push("", `## 战略判断`, "", b.strategicJudgment, "");
		return lines.join("\n");
	}

	private async nextBriefingSeqNumber(briefingsDir: string): Promise<number> {
		let maxNum = 0;
		if (existsSync(briefingsDir)) {
			const entries = await readdir(briefingsDir, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				const nameMatch = entry.name.match(/^briefing-(\d+)/);
				if (nameMatch?.[1]) {
					const n = Number.parseInt(nameMatch[1], 10);
					if (Number.isFinite(n)) maxNum = Math.max(maxNum, n);
				}
				if (entry.name.endsWith(".json")) {
					try {
						const parsed = JSON.parse(await readFile(join(briefingsDir, entry.name), "utf8")) as {
							id?: unknown;
						};
						const idMatch = typeof parsed?.id === "string" ? parsed.id.match(/^briefing-(\d+)$/) : null;
						if (idMatch?.[1]) {
							const n = Number.parseInt(idMatch[1], 10);
							if (Number.isFinite(n)) maxNum = Math.max(maxNum, n);
						}
					} catch {
						// ignore malformed file
					}
				}
			}
		}
		return maxNum + 1;
	}

	async publishBriefing(input: PublishBriefingInput): Promise<{
		briefing: SituationBriefing;
		advancedGroups: string[];
		addedLedgerCount: number;
		remainingUnreportedCount: number;
		lintSummary?: WorldLintSummary;
	}> {
		return this.withArtifactWriteLock(input.cwd, async () => {
			const archive = await loadEvidenceRecords(input.cwd);
			const redact = createQqDocumentRedactor(archive);
			const scope = await this.readScenarioScope(input.cwd);
			const allEvidence = scope ? scopeScenarioEvidence(archive, scope) : archive;
			if (scope) {
				const allowed = new Set(allEvidence.map((record) => record.sourceId));
				const referencedItems = [...input.progressItems, ...input.intelChecks, ...(input.ledgerUpdates ?? [])];
				const cited = [...(input.coveredSourceIds ?? []), ...(input.advanceUpTo ?? []).map((entry) => entry.upToSourceId),
					...referencedItems.flatMap((item) => item.sourceRefs ?? [])];
				if (!allowed.size || !cited.length || referencedItems.some((item) => !item.sourceRefs?.length) ||
					cited.some((id) => !allowed.has(id))) {
					throw new Error("暂无本剧本出处，或引用了其他剧本的原文；未写入局势书");
				}
			}
			const briefingsDir = join(input.cwd, "02-局势简报与台账", "briefings");
			await mkdir(briefingsDir, { recursive: true });
			const nextNum = await this.nextBriefingSeqNumber(briefingsDir);
			const seq = String(nextNum).padStart(3, "0");
			const id = `briefing-${seq}`;
			const now = new Date().toISOString();
			const headline = redact(input.headline.trim());

			const cursors = refreshCursorStats(allEvidence, await loadCursors(input.cwd));

			const windowKey = this.pullWindowKey(input.cwd, input.sessionId);
			const exposedWindow = this.exposedPullWindows.get(windowKey);
			const storedDigest = input.digestId ? await this.findStoredDigest(input.cwd, input.digestId) : null;
			const advanceUpToMap = new Map<string, string>();
			for (const entry of input.advanceUpTo ?? []) {
				if (entry?.groupId && entry.upToSourceId) {
					advanceUpToMap.set(entry.groupId, entry.upToSourceId);
				}
			}
			const hasDigestAdvance = Boolean(storedDigest && storedDigest.groups.length > 0);
			const hasAdvanceUpTo = advanceUpToMap.size > 0;
			const explicitCoveredIds = Boolean(input.coveredSourceIds && input.coveredSourceIds.length > 0);
			const explicitCovered = explicitCoveredIds || hasDigestAdvance || hasAdvanceUpTo;

			// 引用与已实际返回的原文是两种覆盖证据；不要用全量待报列表推断模型见过哪些消息。
			const referenced = new Set<string>(input.coveredSourceIds ?? []);
			for (const item of input.progressItems) for (const r of item.sourceRefs) referenced.add(r);
			for (const chk of input.intelChecks) for (const r of chk.sourceRefs) referenced.add(r);
			const implicitCoveredIds = !explicitCovered && exposedWindow ? new Set(exposedWindow) : undefined;
			if (referenced.size === 0 && implicitCoveredIds) {
				for (const sourceId of implicitCoveredIds) referenced.add(sourceId);
			}

			// 除了主动指定的 advanceUpTo，游标只推进已覆盖的连续前缀。
			// digest 快照仍是该群的安全上限，避免引用越过补抓形成的空洞。
			const advancedGroups: string[] = [];
			const coveredRanges: NonNullable<SituationBriefing["coveredRanges"]> = [];
			const byGroup = new Map<string, string[]>();
			for (const rec of allEvidence) {
				const arr = byGroup.get(rec.groupId) ?? [];
				arr.push(rec.sourceId);
				byGroup.set(rec.groupId, arr);
			}
			for (const [gid, cursor] of Object.entries(cursors)) {
				const ids = byGroup.get(gid) ?? [];
				const prevIdx = cursor.lastReportedSourceId ? ids.indexOf(cursor.lastReportedSourceId) : -1;
				const digestSnap = storedDigest?.groups.find((g) => g.groupId === gid);
				const explicitUpTo = advanceUpToMap.get(gid);

				let targetIdx = -1;
				if (digestSnap && !explicitCoveredIds && !explicitUpTo) {
					const toIdx = ids.indexOf(digestSnap.toSourceId);
					const fromIdx = digestSnap.fromSourceId ? ids.indexOf(digestSnap.fromSourceId) : -1;
					const hasEarlierUnreportedGap = Boolean(storedDigest?.since) && fromIdx > prevIdx + 1;
					if (!hasEarlierUnreportedGap && toIdx > prevIdx) {
						const coveredSet = new Set(digestSnap.rawSourceIds);
						const spanStart = prevIdx + 1;
						if (coveredSet.size > 0) {
							let contiguousIdx = prevIdx;
							for (let i = spanStart; i <= toIdx; i += 1) {
								if (coveredSet.has(ids[i]!)) {
									contiguousIdx = i;
								} else {
									break;
								}
							}
							targetIdx = contiguousIdx;
						} else if (toIdx - spanStart + 1 === digestSnap.rawCount) {
							targetIdx = toIdx;
						}
					}
				} else {
					// advanceUpTo 是主动确认该范围已处理，唯一允许跨过未单独覆盖的条目。
					targetIdx = Math.max(prevIdx, explicitUpTo ? ids.indexOf(explicitUpTo) : -1);
					for (let i = targetIdx + 1; i < ids.length; i += 1) {
						const sourceId = ids[i]!;
						if (!referenced.has(sourceId) && !implicitCoveredIds?.has(sourceId)) break;
						targetIdx = i;
					}
				}

				const nextIdx = Math.max(prevIdx, targetIdx);
				if (nextIdx >= 0 && nextIdx > prevIdx) {
					const rangeFromIdx = prevIdx + 1;
					coveredRanges.push({
						groupId: gid,
						fromSourceId: ids[rangeFromIdx] ?? null,
						toSourceId: ids[nextIdx]!,
						count: Math.max(0, nextIdx - rangeFromIdx + 1),
					});
					cursor.lastReportedSourceId = ids[nextIdx]!;
					cursor.lastReportedAt = now;
					cursor.unreportedCount = Math.max(0, ids.length - 1 - nextIdx);
					advancedGroups.push(gid);
				} else if (prevIdx >= 0) {
					cursor.unreportedCount = Math.max(0, ids.length - 1 - prevIdx);
				}
			}
			const title = redact(input.title.trim());
			const slug = slugSafe(title);
			const jsonRel = `02-局势简报与台账/briefings/${id}-${slug}.json`;
			const mdRel = `02-局势简报与台账/briefings/${id}-${slug}.md`;

			const briefing: SituationBriefing = {
				id,
				title,
				turnLabel: redact(input.turnLabel.trim()),
				createdAt: now,
				headline,
				progressItems: input.progressItems.map((item) => ({
					...item,
					title: redact(item.title),
					detail: redact(item.detail),
				})),
				diplomacySummary: redact(input.diplomacySummary.trim()),
				intelChecks: input.intelChecks.map((item) => ({
					...item,
					claim: redact(item.claim),
					verdict: redact(item.verdict),
				})),
				strategicJudgment: redact(input.strategicJudgment.trim()),
				coveredSourceIds: [...referenced],
				...(coveredRanges.length > 0 ? { coveredRanges } : {}),
				markdownPath: mdRel,
				jsonPath: jsonRel,
			};

			let addedLedgerCount = 0;
			// Validate before publishing or advancing the cursor. A corrupt
			// ledger must never be treated as empty by a briefing append.
			const ledger = input.ledgerUpdates?.length
				? await this.loadRollingLedger(input.cwd, { strict: true })
				: undefined;

			await atomicWriteUtf8(join(input.cwd, jsonRel), `${JSON.stringify(briefing, null, 2)}\n`);
			await atomicWriteUtf8(join(input.cwd, mdRel), this.renderBriefingMarkdown(briefing));

			// 追加 L1 滚动台账，强制标记 [未定案草案]
			if (ledger && input.ledgerUpdates) {
				for (const upd of input.ledgerUpdates) {
					const tag = upd.category === "unconfirmed_draft" ? "[未定案草案]" : `[${upd.category}]`;
					ledger.push({
						id: `ledger-${randomUUID().slice(0, 8)}`,
						category: upd.category,
						tag,
						...(upd.faction ? { faction: upd.faction } : {}),
						summary:
							upd.category === "unconfirmed_draft" && !upd.summary.includes("[未定案草案]")
								? `[未定案草案] ${upd.summary.trim()}`
								: upd.summary.trim(),
						updatedAt: now,
						sourceRefs: upd.sourceRefs ?? [],
					});
					addedLedgerCount += 1;
				}
				await commitWorldFiles(input.cwd, [{ key: "ledger", content: serializeRollingLedger(ledger) }]);
			}
			await saveCursors(input.cwd, cursors);
			if (exposedWindow) {
				if (implicitCoveredIds) {
					for (const sourceId of implicitCoveredIds) exposedWindow.delete(sourceId);
				} else {
					for (const range of coveredRanges) {
						const ids = byGroup.get(range.groupId) ?? [];
						const end = ids.indexOf(range.toSourceId);
						for (let i = 0; i <= end; i += 1) exposedWindow.delete(ids[i]!);
					}
				}
				if (exposedWindow.size === 0) this.exposedPullWindows.delete(windowKey);
			}
			const remainingUnreportedCount = Object.values(cursors).reduce((sum, c) => sum + c.unreportedCount, 0);

			this.emitCanvas({
				kind: "briefing_published",
				cwd: input.cwd,
				briefing,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});

			let lintSummary: WorldLintSummary | undefined;
			try {
				lintSummary = summarizeLintReport(await lintWenyouWorld(input.cwd));
			} catch {
				// 体检提醒绝不阻断简报发布
			}

			return {
				briefing,
				advancedGroups,
				addedLedgerCount,
				remainingUnreportedCount,
				...(lintSummary ? { lintSummary } : {}),
			};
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

	private async nextPolicySerialNumber(dir: string): Promise<number> {
		if (!existsSync(dir)) return 1;
		const entries = await readdir(dir, { withFileTypes: true });
		let maxNum = 0;
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			const stem = basename(entry.name, ".md");
			const stemMatch = stem.match(/^(\d{1,6})[-_]/);
			if (stemMatch?.[1]) {
				const n = Number.parseInt(stemMatch[1], 10);
				if (Number.isFinite(n)) maxNum = Math.max(maxNum, n);
			}
			try {
				const raw = await readFile(join(dir, entry.name), "utf8");
				const { data } = parseMarkdownWithFrontmatter(raw);
				if (typeof data.serialNo === "string") {
					const n = Number.parseInt(data.serialNo, 10);
					if (Number.isFinite(n)) maxNum = Math.max(maxNum, n);
				}
			} catch {
				// ignore unreadable file
			}
		}
		return maxNum + 1;
	}

	async listPolicies(cwd: string): Promise<PolicyArtifact[]> {
		const dir = join(cwd, "03-国策与文书");
		if (!existsSync(dir)) return [];
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const policies: PolicyArtifact[] = [];
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			try {
				const mdPath = join(dir, entry.name);
				const relMd = `03-国策与文书/${entry.name}`;
				const stem = basename(entry.name, ".md");
				const docxCandidate = join(dir, `${stem}.docx`);
				const relDocx = existsSync(docxCandidate) ? `03-国策与文书/${stem}.docx` : undefined;
				const raw = await readFile(mdPath, "utf8");
				const fileStat = await stat(mdPath);
				const { data, body } = parseMarkdownWithFrontmatter(raw);
				const serialMatch = stem.match(/^(\d{2,4})[-_]/);
				const serialNo =
					typeof data.serialNo === "string"
						? data.serialNo
						: (serialMatch?.[1] ?? String(policies.length + 1).padStart(3, "0"));
				const headingMatch = body.match(/^#\s+(.+)$/m);
				const title =
					typeof data.title === "string"
						? data.title
						: headingMatch?.[1]?.trim() || stem.replace(/^\d{2,4}[-_]/, "");
				const excerpt = body.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 140);
				policies.push({
					id: typeof data.id === "string" ? data.id : stem,
					serialNo,
					title,
					...(typeof data.actor === "string" ? { actor: data.actor } : {}),
					...(typeof data.turnLabel === "string" ? { turnLabel: data.turnLabel } : {}),
					createdAt:
						typeof data.createdAt === "string" ? data.createdAt : new Date(fileStat.mtimeMs).toISOString(),
					markdownPath: relMd,
					...(relDocx ? { docxPath: relDocx } : {}),
					excerpt,
					content: body.trim(),
				});
			} catch {
				// ignore unreadable or locked policy file
			}
		}
		return policies.sort(
			(a, b) => b.serialNo.localeCompare(a.serialNo) || b.createdAt.localeCompare(a.createdAt),
		);
	}

	async writeCanonMarkdown(cwd: string, relPath: string, content: string): Promise<string> {
		return this.withWorkspaceLock(cwd, async () => {
			const allowed = /^(?:01-设定与国力实册|04-编年史与条约)\/.+\.md$/i;
			const normalized = normalizeVaultPath(relPath);
			if (!allowed.test(normalized) || isPrivateVaultPath(normalized)) throw new Error("请选择设定或编年史目录中的 Markdown 文件。");
			const redact = createQqDocumentRedactor(/[0-9]{5}/.test(content + normalized) ? await loadEvidenceRecords(cwd) : []);
			const output = redact(normalized).replaceAll("〔QQ号已隐藏〕", "匿名");
			const target = await assertRealTargetInsideWorkspace(cwd, output);
			if (!allowed.test(target.realRelPath) || isPrivateVaultPath(target.realRelPath)) throw new Error("档案路径越界。");
			await mkdir(dirname(target.absPath), { recursive: true });
			await writeFile(target.absPath, redact(content), { encoding: "utf8", flag: "wx" });
			this.emitCanvas({ kind: "workspace_changed", cwd, reason: "world_state_updated" });
			return target.realRelPath;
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
		const prose = [input.title, input.content, input.actor, input.turnLabel, input.author].join(" ");
		const redact = createQqDocumentRedactor(
			/[0-9]{5}/.test(prose) ? await loadEvidenceRecords(input.cwd) : [],
		);
		const trimmedTitle = redact(input.title.trim());
		if (!trimmedTitle) {
			return { ok: false, error: "国策标题不能为空" };
		}

		if (input.serialNo !== undefined && input.serialNo.trim() !== "") {
			const trimmedSerial = input.serialNo.trim();
			if (!SERIAL_NO_RE.test(trimmedSerial)) {
				throw new Error(
					`非法国策编号 serialNo：${input.serialNo}（仅允许 1-24 位字母、数字、下划线或短横线，禁止路径穿越字符）`,
				);
			}
		}

		return this.withArtifactWriteLock(input.cwd, async () => {
			const dir = join(input.cwd, "03-国策与文书");
			await mkdir(dir, { recursive: true });
			const nextNum = await this.nextPolicySerialNumber(dir);
			const serialNo = input.serialNo?.trim() || String(nextNum).padStart(3, "0");
			if (!SERIAL_NO_RE.test(serialNo)) {
				throw new Error(`非法国策编号 serialNo：${serialNo}`);
			}
			const stem = `${serialNo}-${slugSafe(trimmedTitle)}`;
			const mdRel = `03-国策与文书/${stem}.md`;
			const docxRel = `03-国策与文书/${stem}.docx`;
			const [mdChecked, docxChecked] = await Promise.all([
				assertRealTargetInsideWorkspace(input.cwd, mdRel),
				assertRealTargetInsideWorkspace(input.cwd, docxRel),
			]);
			if (
				!mdChecked.realRelPath.startsWith("03-国策与文书/") ||
				!docxChecked.realRelPath.startsWith("03-国策与文书/")
			) {
				throw new Error("国策输出路径越界或落入受限目录，已拒绝写入");
			}
			const createdAt = new Date().toISOString();
			const trimmedActor = input.actor ? redact(input.actor.trim()) : undefined;
			const trimmedTurnLabel = input.turnLabel ? redact(input.turnLabel.trim()) : undefined;

			const fmLines = [
				"---",
				`id: ${stem}`,
				`serialNo: "${serialNo}"`,
				`title: ${JSON.stringify(trimmedTitle)}`,
				...(trimmedActor ? [`actor: ${JSON.stringify(trimmedActor)}`] : []),
				...(trimmedTurnLabel ? [`turnLabel: ${JSON.stringify(trimmedTurnLabel)}`] : []),
				`createdAt: ${JSON.stringify(createdAt)}`,
				"---",
			];
			const cleanBody = redact(parseMarkdownWithFrontmatter(input.content).body.trim());
			const subtitleParts = [trimmedActor, trimmedTurnLabel].filter(Boolean);

			let docxBuf: Buffer;
			try {
				docxBuf = buildPolicyDocx({
					title: trimmedTitle,
					bodyMarkdown: cleanBody,
					subtitle: subtitleParts.length ? subtitleParts.join(" · ") : undefined,
					createdAt,
					author: input.author ? redact(input.author) : undefined,
				});
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}

			let prevMdBuf: Buffer | null = null;
			if (existsSync(mdChecked.absPath)) {
				try {
					prevMdBuf = await readFile(mdChecked.absPath);
				} catch {
					prevMdBuf = null;
				}
			}

			try {
				await atomicWriteUtf8(mdChecked.absPath, `${fmLines.join("\n")}\n\n${cleanBody}\n`);
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}

			try {
				await atomicWriteBuffer(docxChecked.absPath, docxBuf);
			} catch (err) {
				if (prevMdBuf !== null) {
					await atomicWriteBuffer(mdChecked.absPath, prevMdBuf).catch(() => undefined);
				} else {
					await rm(mdChecked.absPath, { force: true }).catch(() => undefined);
				}
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}

			const artifact: PolicyArtifact = {
				id: stem,
				serialNo,
				title: trimmedTitle,
				...(trimmedActor ? { actor: trimmedActor } : {}),
				...(trimmedTurnLabel ? { turnLabel: trimmedTurnLabel } : {}),
				createdAt,
				markdownPath: mdRel,
				docxPath: docxRel,
				excerpt: cleanBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 140),
				content: cleanBody,
			};

			this.emitCanvas({
				kind: "policy_written",
				cwd: input.cwd,
				policy: artifact,
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			});

			return { ok: true, artifact };
		});
	}

	async listMaps(cwd: string): Promise<MapAssetItem[]> {
		const searchRoots = ["05-沙盘与图集", "maps", "assets/maps", "01-设定与国力实册"];
		const items: MapAssetItem[] = [];
		const seen = new Set<string>();
		let realRoot: string | null = null;
		try {
			realRoot = await realpath(resolve(cwd));
		} catch {
			realRoot = null;
		}

		const pushMapItem = async (rel: string, abs: string) => {
			const normalized = normalizeVaultPath(rel);
			if (!normalized || seen.has(normalized) || isPrivateVaultPath(normalized)) return;
			const ext = extname(normalized).toLowerCase();
			if (!MAP_IMAGE_EXTS.has(ext)) return;
			seen.add(normalized);
			try {
				const info = await stat(abs);
				if (!info.isFile()) return;
				const name = basename(normalized, ext);
				const yearMatch = name.match(/(?:^|[-_\s])([^\-_]*?(?:年|春|夏|秋|冬|纪|回合|T\d+)[^\-_]*)/);
				items.push({
					id: normalized,
					name,
					relPath: normalized,
					assetUrl: buildWenyouAssetUrl(cwd, normalized, Math.trunc(info.mtimeMs)),
					ext,
					...(yearMatch?.[1] ? { yearLabel: yearMatch[1].trim() } : {}),
					sizeBytes: info.size,
					modifiedAt: info.mtimeMs,
				});
			} catch {
				// ignore unreadable or locked map image
			}
		};

		for (const root of searchRoots) {
			const files = await walkRelativeFiles(cwd, root);
			for (const rel of files) {
				await pushMapItem(rel, join(cwd, rel));
			}
		}

		// 补充扫描工作区根目录顶层直属图片（非递归，跳过符号链接越界、private 与 .wenyou）
		try {
			const rootEntries = await readdir(cwd, { withFileTypes: true });
			for (const entry of rootEntries.sort((a, b) => a.name.localeCompare(b.name))) {
				if (
					entry.name === "private" ||
					entry.name === ".wenyou" ||
					entry.name === "node_modules" ||
					entry.name === ".git"
				) {
					continue;
				}
				if (entry.isDirectory()) continue;
				if (!entry.isFile() && !entry.isSymbolicLink()) continue;
				const ext = extname(entry.name).toLowerCase();
				if (!MAP_IMAGE_EXTS.has(ext)) continue;
				try {
					const realTarget = await resolveRealPathInsideWorkspace(cwd, entry.name);
					if (realRoot) {
						const realRel = normalizeVaultPath(relative(realRoot, realTarget));
						if (isPrivateVaultPath(realRel)) continue;
					}
					await pushMapItem(entry.name, realTarget);
				} catch {
					// 跳过越界符号链接或不可读文件
				}
			}
		} catch {
			// ignore unreadable workspace root
		}

		const bucketOf = (relPath: string): number => {
			if (relPath.startsWith("05-沙盘与图集/")) return 0;
			if (relPath.startsWith("maps/") || relPath.startsWith("assets/maps/")) return 1;
			if (relPath.startsWith("01-设定与国力实册/")) return 2;
			return 3;
		};
		return items.sort((a, b) => {
			const diff = bucketOf(a.relPath) - bucketOf(b.relPath);
			return diff !== 0 ? diff : a.relPath.localeCompare(b.relPath);
		});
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
		const roots: Array<{ dir: string; kind: "setting" | "chronicle" }> = [
			{ dir: "01-设定与国力实册", kind: "setting" },
			{ dir: "04-编年史与条约", kind: "chronicle" },
		];
		const docs: WenyouCanonDocSummary[] = [];
		for (const { dir, kind } of roots) {
			const files = await walkRelativeFiles(cwd, dir);
			for (const rel of files) {
				if (!rel.endsWith(".md")) continue;
				try {
					const raw = await readFile(join(cwd, rel), "utf8");
					const { data, body } = parseMarkdownWithFrontmatter(raw);
					const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
					const trimmedBody = body.trim();
					const excerpt = trimmedBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 80);
					docs.push({
						relPath: rel,
						title: typeof data.title === "string" ? data.title : heading || basename(rel, ".md"),
						kind,
						...(typeof data.turn === "number" ? { turn: data.turn } : {}),
						...(typeof data.era === "string" ? { era: data.era } : {}),
						charCount: trimmedBody.length,
						...(excerpt ? { excerpt } : {}),
					});
				} catch {
					// ignore unreadable or locked canon doc
				}
			}
		}
		return docs;
	}

	async readCanonDoc(cwd: string, relPath: string): Promise<{ relPath: string; content: string }> {
		const normalized = normalizeVaultPath(relPath);
		if (!normalized || normalized.split("/").includes("..")) {
			throw new Error(`非法文档路径：${relPath}`);
		}
		if (isRawChatPath(normalized)) {
			throw new Error("当前接口禁止读取 00-群聊收集/ 原始群聊目录");
		}
		if (isPrivateVaultPath(normalized)) {
			throw new Error("当前接口禁止读取 private/ 或 .wenyou/ 目录");
		}
		const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
		const realRoot = await realpath(resolve(cwd));
		const realRel = normalizeVaultPath(relative(realRoot, realTarget));
		if (isRawChatPath(realRel)) {
			throw new Error("符号链接目标落入 00-群聊收集/，已拒绝读取");
		}
		if (isPrivateVaultPath(realRel)) {
			throw new Error("符号链接目标落入受限目录，已拒绝读取");
		}
		const targetStat = await stat(realTarget);
		if (!targetStat.isFile()) {
			throw new Error(`目标不是常规文件：${normalized}`);
		}
		if (isDocument(realTarget)) return { relPath: normalized, content: await readDocument(realTarget) };
		const raw = await readFile(realTarget, "utf8");
		const { body } = parseMarkdownWithFrontmatter(raw);
		return {
			relPath: normalized,
			content: body,
		};
	}

	async getOverview(cwd: string): Promise<WenyouWorkspaceOverview> {
		await recoverPendingWorldFiles(cwd);
		const initialized = await this.isCampaignWorkspace(cwd);
		const manifest = await this.readManifest(cwd);
		const allEvidence = await loadEvidenceRecords(cwd);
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
