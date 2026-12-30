import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	EvidenceMessageRecord,
	GroupRole,
	WenyouBootstrapDigestResult,
	WenyouDigestGroupWatermark,
	WenyouDigestPreview,
} from "@percho/shared";
import { atomicWriteArtifact } from "./artifact-write";
import { type BuiltChatDigest, buildChatDigest } from "./chat-digest";
import { evidenceSnapshot } from "./evidence-store";
import type { NtqqSyncService } from "./ntqq-sync";
import { computeUnreportedMessages, loadCursors, pullQqGroupsIncremental } from "./qq-ingest";
import { readScenarioScope, scenarioEvidence, scopeScenarioEvidence } from "./scenario-scope";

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

export type DigestOptions = { mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number };

const DIGEST_TTL_MS = 15_000;

function digestPreview(built: BuiltChatDigest): WenyouDigestPreview {
	const { digestText, groupRawSourceIds, emptyReason, ...preview } = built;
	return { ...preview, groupWatermarks: built.groupWatermarks.map((mark) => ({ ...mark })) };
}

function digestsJsonPath(cwd: string): string {
	return join(cwd, ".wenyou", "digests.json");
}

async function loadStoredDigests(cwd: string): Promise<StoredDigestRecord[]> {
	const file = digestsJsonPath(cwd);
	if (!existsSync(file)) return [];
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as { digests?: unknown[] } | unknown[];
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.digests) ? raw.digests : [];
		return list.filter((item): item is StoredDigestRecord =>
			Boolean(item && typeof item === "object" && typeof (item as StoredDigestRecord).digestId === "string"),
		);
	} catch {
		return [];
	}
}

async function saveStoredDigest(cwd: string, record: StoredDigestRecord): Promise<void> {
	const existing = await loadStoredDigests(cwd);
	const deduped = existing.filter((d) => d.digestId !== record.digestId);
	deduped.push(record);
	const trimmed = deduped.slice(-MAX_STORED_DIGESTS);
	await atomicWriteArtifact(
		digestsJsonPath(cwd),
		`${JSON.stringify({ version: 1, digests: trimmed }, null, 2)}\n`,
	);
}

export async function findStoredDigest(cwd: string, digestId: string): Promise<StoredDigestRecord | null> {
	const list = await loadStoredDigests(cwd);
	return list.find((d) => d.digestId === digestId) ?? null;
}

export class DigestService {
	private digestCache?: { key: string; expires: number; built: BuiltChatDigest };

	constructor(private readonly ntqq: Pick<NtqqSyncService, "getCampaignBindings">) {}

	private async resolveGroupMetadataMaps(cwd: string) {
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
		return { groupRoles, groupNames, cursors, bindings };
	}

	private async prepareDigestInput(cwd: string, options?: DigestOptions) {
		const [snapshot, meta, scope] = await Promise.all([
			evidenceSnapshot(cwd),
			this.resolveGroupMetadataMaps(cwd),
			readScenarioScope(cwd),
		]);
		// Snapshot generations are process-wide. Use the actual cursor contents as
		// their version so a replacement cannot be paired with a separate stat.
		const { cursors, bindings, groupNames, groupRoles } = meta;
		const key = JSON.stringify([
			snapshot.version,
			cursors,
			bindings,
			scope,
			options?.mode ?? "light",
			options?.since,
			options?.until,
			options?.maxChars,
		]);
		if (this.digestCache?.key === key && this.digestCache.expires > Date.now()) {
			return { built: this.digestCache.built, cursors };
		}
		const scoped = scope ? scopeScenarioEvidence(snapshot.records, scope) : snapshot.records;
		let sourceRecords = scoped;
		if (!options?.since?.trim() && !options?.until?.trim()) {
			const unreported = computeUnreportedMessages(snapshot.records, cursors);
			if (unreported.length && unreported.length < snapshot.records.length) {
				const pending = new Set(unreported.map((record) => record.sourceId));
				const scopedPending = scoped.filter((record) => pending.has(record.sourceId));
				if (scopedPending.length) sourceRecords = scopedPending;
			}
		}
		const built = buildChatDigest(sourceRecords, { ...options, groupRoles, groupNames });
		this.digestCache = { key, expires: Date.now() + DIGEST_TTL_MS, built };
		return { built, cursors };
	}

	async previewDigest(cwd: string, options?: DigestOptions): Promise<WenyouDigestPreview> {
		return digestPreview((await this.prepareDigestInput(cwd, options)).built);
	}

	private async persistBuiltDigest(
		cwd: string,
		built: ReturnType<typeof buildChatDigest>,
		cursors: Record<string, { lastReportedSourceId: string | null }>,
	): Promise<WenyouBootstrapDigestResult> {
		const preview = digestPreview(built);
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
		await saveStoredDigest(cwd, {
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

	async buildBootstrapDigest(cwd: string, options?: DigestOptions): Promise<WenyouBootstrapDigestResult> {
		if (!existsSync(join(cwd, ".wenyou", "evidence.jsonl")) && existsSync(join(cwd, "00-群聊收集"))) {
			await pullQqGroupsIncremental(cwd);
		}
		const { built, cursors } = await this.prepareDigestInput(cwd, options);
		return this.persistBuiltDigest(cwd, built, cursors);
	}

	/** 对指定未汇报消息集生成并落盘工作区级预提纯快照（供 wenyou_pull_qq digest 分支调用） */
	async buildDigestForMessages(
		cwd: string,
		messages: readonly EvidenceMessageRecord[],
		options?: DigestOptions,
	): Promise<WenyouBootstrapDigestResult> {
		const meta = await this.resolveGroupMetadataMaps(cwd);
		const built = buildChatDigest(await scenarioEvidence(cwd, messages, false), {
			mode: options?.mode,
			since: options?.since,
			until: options?.until,
			maxChars: options?.maxChars,
			groupRoles: meta.groupRoles,
			groupNames: meta.groupNames,
		});
		return this.persistBuiltDigest(cwd, built, meta.cursors);
	}
}
