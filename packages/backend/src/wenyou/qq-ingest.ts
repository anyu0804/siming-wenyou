import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
	EvidenceMessageRecord,
	GroupCursorRecord,
	GroupRole,
	SourceContextWindow,
	WenyouPullQqResult,
} from "@percho/shared";

import {
	cursorsJsonPath,
	evidenceJsonlPath,
	evidenceSnapshot,
	groupedEvidence,
	loadCursors,
	loadEvidenceRecords,
	reportedPosition,
	saveCursors,
	saveEvidenceRecords,
	withEvidenceWriteLock,
} from "./evidence-store";
import {
	compareEvidenceTimestamps,
	matchesDateBound,
	normalizeDateBound,
	normalizeEvidenceTimestamp,
} from "./evidence-time";
import {
	computeEvidenceFingerprint,
	inferGroupMeta,
	isGenericGroupName,
	parseChatExport,
} from "./qq-export-parsers";
import { decodeChatTextBuffer } from "./qq-text-decoder";

export {
	computeEvidenceFingerprint,
	cursorsJsonPath,
	decodeChatTextBuffer,
	evidenceJsonlPath,
	inferGroupMeta,
	loadCursors,
	loadEvidenceRecords,
	matchesDateBound,
	normalizeDateBound,
	normalizeEvidenceTimestamp,
	parseChatExport,
	saveCursors,
	saveEvidenceRecords,
};

export function computeUnreportedMessages(
	records: readonly EvidenceMessageRecord[],
	cursors: Record<string, GroupCursorRecord>,
	groupId?: string,
): EvidenceMessageRecord[] {
	const unreported: EvidenceMessageRecord[] = [];
	for (const [gid, list] of groupedEvidence(records)) {
		if (groupId && gid !== groupId) continue;
		const start = reportedPosition(records, list, cursors[gid]?.lastReportedSourceId) + 1;
		for (let i = start; i < list.length; i++) {
			const record = list[i];
			if (record) unreported.push(record);
		}
	}
	return unreported;
}

export function refreshCursorStats(
	records: readonly EvidenceMessageRecord[],
	existingCursors: Record<string, GroupCursorRecord>,
	sourceFilesByGroup?: Map<string, Set<string>>,
): Record<string, GroupCursorRecord> {
	const next: Record<string, GroupCursorRecord> = Object.fromEntries(
		Object.entries(existingCursors).map(([id, cursor]) => [id, { ...cursor }]),
	);
	for (const [gid, list] of groupedEvidence(records)) {
		const prev = existingCursors[gid];
		const last = list[list.length - 1];
		const reportedId = prev?.lastReportedSourceId ?? null;
		const unreportedCount = list.length - 1 - reportedPosition(records, list, reportedId);
		const inferred = inferGroupMeta(last?.groupName ?? gid);
		const files = new Set<string>(prev?.sourceFiles ?? []);
		for (const f of sourceFilesByGroup?.get(gid) ?? []) files.add(f);
		next[gid] = {
			groupId: gid,
			groupName: prev?.groupName || last?.groupName || inferred.groupName,
			role: prev?.role || inferred.role,
			totalIngested: list.length,
			lastIngestedSourceId: last?.sourceId ?? null,
			lastIngestedTimestamp: last?.timestamp ? last.timestamp : null,
			lastReportedSourceId: reportedId,
			lastReportedAt: prev?.lastReportedAt ?? null,
			unreportedCount,
			sourceFiles: [...files].sort(),
		};
	}
	return next;
}

async function listCollectFiles(
	dir: string,
	relPrefix = "",
): Promise<Array<{ absPath: string; relPath: string }>> {
	if (!existsSync(dir)) return [];
	const entries = await readdir(dir, { withFileTypes: true });
	const out: Array<{ absPath: string; relPath: string }> = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const absPath = join(dir, entry.name);
		const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			out.push(...(await listCollectFiles(absPath, relPath)));
		} else if (entry.isFile()) {
			const ext = extname(entry.name).toLowerCase();
			if (ext === ".txt" || ext === ".json" || ext === ".jsonl") {
				out.push({ absPath, relPath });
			}
		}
	}
	return out;
}

export const DEFAULT_SOURCE_CONTEXT_WINDOW = 30;
export const MAX_SOURCE_CONTEXT_WINDOW = 10_000;
export const DEFAULT_EVIDENCE_SEARCH_LIMIT = 50;
export const MAX_EVIDENCE_SEARCH_LIMIT = 500;

function extractNtqqRowid(sourceId: string): bigint | null {
	const match = sourceId.match(/^qq-\d+-(\d+)(?:-\d+)?$/);
	if (!match?.[1]) return null;
	try {
		return BigInt(match[1]);
	} catch {
		return null;
	}
}

function compareRecordOrder(
	tsA: string,
	rowA: bigint | null,
	tsB: string,
	rowB: bigint | null,
	sameGroup: boolean,
): number {
	const tsCmp = compareEvidenceTimestamps(tsA, tsB);
	if (tsCmp !== 0) return tsCmp;
	if (sameGroup && rowA !== null && rowB !== null && rowA !== rowB) {
		return rowA < rowB ? -1 : 1;
	}
	return 0;
}

interface ChronoOrderState {
	hasGlobal: boolean;
	lastGlobalTs: string;
	lastGroupTs: Map<string, string>;
	lastGroupRowid: Map<string, bigint>;
	existingInverted: boolean;
}

function buildChronoOrderState(existing: readonly EvidenceMessageRecord[]): ChronoOrderState {
	const state: ChronoOrderState = {
		hasGlobal: false,
		lastGlobalTs: "",
		lastGroupTs: new Map(),
		lastGroupRowid: new Map(),
		existingInverted: false,
	};
	for (const rec of existing) {
		const rowid = extractNtqqRowid(rec.sourceId);
		if (state.hasGlobal && compareEvidenceTimestamps(rec.timestamp, state.lastGlobalTs) < 0) {
			state.existingInverted = true;
		}
		if (!state.hasGlobal || compareEvidenceTimestamps(rec.timestamp, state.lastGlobalTs) > 0) {
			state.hasGlobal = true;
			state.lastGlobalTs = rec.timestamp;
		}
		const prevGroupTs = state.lastGroupTs.get(rec.groupId);
		if (prevGroupTs !== undefined) {
			const prevRow = state.lastGroupRowid.get(rec.groupId) ?? null;
			const cmp = compareRecordOrder(rec.timestamp, rowid, prevGroupTs, prevRow, true);
			if (cmp < 0) {
				state.existingInverted = true;
			} else if (cmp > 0) {
				state.lastGroupTs.set(rec.groupId, rec.timestamp);
				if (rowid !== null) state.lastGroupRowid.set(rec.groupId, rowid);
				else state.lastGroupRowid.delete(rec.groupId);
			}
		} else {
			state.lastGroupTs.set(rec.groupId, rec.timestamp);
			if (rowid !== null) state.lastGroupRowid.set(rec.groupId, rowid);
		}
	}
	return state;
}

function observeIncomingOrder(
	state: ChronoOrderState,
	groupId: string,
	timestamp: string,
	sourceId: string,
): boolean {
	let outOfOrder = false;
	const rowid = extractNtqqRowid(sourceId);
	if (state.hasGlobal && compareEvidenceTimestamps(timestamp, state.lastGlobalTs) < 0) {
		outOfOrder = true;
	}
	const prevGroupTs = state.lastGroupTs.get(groupId);
	if (prevGroupTs !== undefined) {
		const prevRow = state.lastGroupRowid.get(groupId) ?? null;
		const cmp = compareRecordOrder(timestamp, rowid, prevGroupTs, prevRow, true);
		if (cmp < 0) {
			outOfOrder = true;
		} else if (cmp > 0) {
			state.lastGroupTs.set(groupId, timestamp);
			if (rowid !== null) state.lastGroupRowid.set(groupId, rowid);
			else state.lastGroupRowid.delete(groupId);
		}
	} else {
		state.lastGroupTs.set(groupId, timestamp);
		if (rowid !== null) state.lastGroupRowid.set(groupId, rowid);
	}
	if (!state.hasGlobal || compareEvidenceTimestamps(timestamp, state.lastGlobalTs) > 0) {
		state.hasGlobal = true;
		state.lastGlobalTs = timestamp;
	}
	return outOfOrder;
}

/**
 * 重排时间线后，若某群原有的 lastReportedSourceId 因历史无日期/乱序消息被排到更靠前位置，
 * 将该群游标修正到「原已汇报集合在重排后队列中的最靠后位置」，防止已汇报消息被整体回跳重报。
 */
function repairCursorsAfterChronoSort(
	beforeRecords: readonly EvidenceMessageRecord[],
	afterRecords: readonly EvidenceMessageRecord[],
	cursors: Record<string, GroupCursorRecord>,
): Record<string, GroupCursorRecord> {
	const beforeByGroup = new Map<string, string[]>();
	for (const rec of beforeRecords) {
		const arr = beforeByGroup.get(rec.groupId) ?? [];
		arr.push(rec.sourceId);
		beforeByGroup.set(rec.groupId, arr);
	}
	const afterByGroup = new Map<string, string[]>();
	for (const rec of afterRecords) {
		const arr = afterByGroup.get(rec.groupId) ?? [];
		arr.push(rec.sourceId);
		afterByGroup.set(rec.groupId, arr);
	}

	const repaired: Record<string, GroupCursorRecord> = { ...cursors };
	for (const [gid, cur] of Object.entries(cursors)) {
		if (!cur.lastReportedSourceId) continue;
		const beforeIds = beforeByGroup.get(gid);
		const afterIds = afterByGroup.get(gid);
		if (!beforeIds || !afterIds || afterIds.length === 0) continue;
		const prevIdx = beforeIds.indexOf(cur.lastReportedSourceId);
		if (prevIdx < 0) continue;
		const alreadyReported = new Set(beforeIds.slice(0, prevIdx + 1));
		const lastReportedSourceId = afterIds.findLast((id) => alreadyReported.has(id));
		if (lastReportedSourceId !== undefined && lastReportedSourceId !== cur.lastReportedSourceId) {
			repaired[gid] = { ...cur, lastReportedSourceId };
		}
	}
	return repaired;
}

function sortEvidenceChronologically(records: EvidenceMessageRecord[]): EvidenceMessageRecord[] {
	return records
		.map((rec, orderIdx) => ({ rec, orderIdx }))
		.sort((a, b) => {
			const tsCmp = compareEvidenceTimestamps(a.rec.timestamp, b.rec.timestamp);
			if (tsCmp !== 0) return tsCmp;
			if (a.rec.groupId === b.rec.groupId) {
				const rowA = extractNtqqRowid(a.rec.sourceId);
				const rowB = extractNtqqRowid(b.rec.sourceId);
				if (rowA !== null && rowB !== null && rowA !== rowB) return rowA < rowB ? -1 : 1;
			}
			return a.orderIdx - b.orderIdx;
		})
		.map(({ rec }, idx) => ({ ...rec, lineIndex: idx }));
}

/**
 * 将外部已解码的消息集合（如本机 NTQQ VFS 直读拉取结果）按统一指纹幂等合入 `.wenyou/evidence.jsonl` 并推进双游标。
 * 若回溯补抓了早于现有记录的历史消息，自动按时间线重排以保持上下文邻接与未汇报游标准确。
 */
export interface ExternalEvidenceMessageInput {
	sourceId?: string;
	groupId: string;
	groupName: string;
	role?: GroupRole;
	sender: string;
	senderId?: string;
	timestamp: string;
	text: string;
	sourceTag?: string;
}

export async function ingestExternalMessages(cwd: string, items: readonly ExternalEvidenceMessageInput[]) {
	return withEvidenceWriteLock(cwd, () => ingestMessages(cwd, items));
}

async function ingestMessages(
	cwd: string,
	items: readonly ExternalEvidenceMessageInput[],
): Promise<{
	newlyIngested: number;
	skippedDuplicates: number;
	totalEvidenceCount: number;
	perGroupCounts: Record<string, { newlyIngested: number; skippedDuplicates: number }>;
	cursors: GroupCursorRecord[];
}> {
	const { records: existing } = await evidenceSnapshot(cwd);
	let cursors = await loadCursors(cwd);
	const seenFp = new Set(existing.map((r) => r.fingerprint));
	const usedIds = new Set(existing.map((r) => r.sourceId));
	const orderState = buildChronoOrderState(existing);
	let merged: EvidenceMessageRecord[] = [...existing];
	const sourceFilesByGroup = new Map<string, Set<string>>();
	const perGroupCounts: Record<string, { newlyIngested: number; skippedDuplicates: number }> = {};

	let newlyIngested = 0;
	let skippedDuplicates = 0;
	let needsChronoSort = orderState.existingInverted;

	for (const raw of items) {
		const text = raw.text.trim();
		if (!text) continue;
		const groupId = raw.groupId.trim();
		if (!groupId) continue;
		const groupName = raw.groupName.trim() || groupId;
		const sender = raw.sender.trim() || "未知成员";
		const timestamp = normalizeEvidenceTimestamp(raw.timestamp);
		const fp = computeEvidenceFingerprint({ groupId, sender, timestamp, text });

		const tag = raw.sourceTag || `ntqq://group/${groupId}`;
		const files = sourceFilesByGroup.get(groupId) ?? new Set<string>();
		files.add(tag);
		sourceFilesByGroup.set(groupId, files);

		const counter = perGroupCounts[groupId] ?? { newlyIngested: 0, skippedDuplicates: 0 };
		perGroupCounts[groupId] = counter;

		const explicitSourceId = raw.sourceId?.trim() || "";
		if (explicitSourceId) {
			if (usedIds.has(explicitSourceId)) {
				skippedDuplicates += 1;
				counter.skippedDuplicates += 1;
				continue;
			}
		} else if (seenFp.has(fp)) {
			skippedDuplicates += 1;
			counter.skippedDuplicates += 1;
			continue;
		}
		let sourceId = explicitSourceId || `qq-${groupId}-${fp.slice(0, 8)}`;
		if (!explicitSourceId && usedIds.has(sourceId)) {
			let suffix = 2;
			while (usedIds.has(`${sourceId}-${suffix}`)) suffix += 1;
			sourceId = `${sourceId}-${suffix}`;
		}
		if (observeIncomingOrder(orderState, groupId, timestamp, sourceId)) {
			needsChronoSort = true;
		}
		seenFp.add(fp);
		usedIds.add(sourceId);
		merged.push({
			sourceId,
			groupId,
			groupName,
			sender,
			...(raw.senderId ? { senderId: raw.senderId } : {}),
			timestamp,
			text,
			fingerprint: fp,
			lineIndex: merged.length,
		});
		newlyIngested += 1;
		counter.newlyIngested += 1;
	}

	if (newlyIngested > 0 && needsChronoSort) {
		merged = sortEvidenceChronologically(merged);
		cursors = repairCursorsAfterChronoSort(existing, merged, cursors);
	}

	if (newlyIngested > 0 || !existsSync(evidenceJsonlPath(cwd))) {
		await saveEvidenceRecords(cwd, merged);
	}
	const updatedCursors = refreshCursorStats(newlyIngested ? merged : existing, cursors, sourceFilesByGroup);
	for (const raw of items) {
		const gid = raw.groupId.trim();
		const cur = updatedCursors[gid];
		if (cur) {
			if (raw.groupName.trim()) cur.groupName = raw.groupName.trim();
			if (raw.role) cur.role = raw.role;
		}
	}
	if (newlyIngested || !isDeepStrictEqual(cursors, updatedCursors) || !existsSync(cursorsJsonPath(cwd))) {
		await saveCursors(cwd, updatedCursors);
	}

	return {
		newlyIngested,
		skippedDuplicates,
		totalEvidenceCount: merged.length,
		perGroupCounts,
		cursors: Object.values(updatedCursors).sort((a, b) => a.groupId.localeCompare(b.groupId)),
	};
}

/**
 * 扫描 `00-群聊收集/` 多群聊天文件并增量合入 `.wenyou/evidence.jsonl`：
 * - 支持 QQ 纯文本粘贴 `.txt`、QCE `.json`、`.jsonl`
 * - 按显式 sourceId（优先）与指纹幂等去重
 * - 严格区分总入库游标 (`lastIngestedSourceId`) 与上次简报已汇报游标 (`lastReportedSourceId`)
 */
export async function pullQqGroupsIncremental(
	cwd: string,
	groupIdFilter?: string,
	includeMessages = true,
): Promise<WenyouPullQqResult> {
	return withEvidenceWriteLock(cwd, () => ingestFiles(cwd, groupIdFilter, includeMessages));
}

async function ingestFiles(
	cwd: string,
	groupIdFilter: string | undefined,
	includeMessages: boolean,
): Promise<WenyouPullQqResult> {
	const { records: existing } = await evidenceSnapshot(cwd);
	let cursors = await loadCursors(cwd);
	const seenFp = new Set(existing.map((r) => r.fingerprint));
	const usedIds = new Set(existing.map((r) => r.sourceId));
	const orderState = buildChronoOrderState(existing);
	let merged: EvidenceMessageRecord[] = [...existing];
	const sourceFilesByGroup = new Map<string, Set<string>>();

	let newlyIngested = 0;
	let skippedDuplicates = 0;
	let needsChronoSort = orderState.existingInverted;

	const collectDir = join(cwd, "00-群聊收集");
	const files = await listCollectFiles(collectDir);
	const resolvedHeaderMetaByGroup = new Map<string, { groupName: string; role: GroupRole }>();

	for (const file of files) {
		const meta = inferGroupMeta(file.relPath);
		const ext = extname(file.absPath).toLowerCase();
		// .json / .jsonl 可能在文件内部声明 groupId 或 chatInfo.uin，不能在读取内容前仅凭文件名跳过
		if (groupIdFilter && ext === ".txt" && meta.groupId !== groupIdFilter) continue;
		const content = decodeChatTextBuffer(await readFile(file.absPath));
		const parsed = parseChatExport(content, ext, meta);
		if (ext === ".txt" && parsed.length > 0 && !isGenericGroupName(meta.groupName)) {
			resolvedHeaderMetaByGroup.set(meta.groupId, { groupName: meta.groupName, role: meta.role });
		}

		for (const candidate of parsed) {
			const item = candidate.record;
			if (groupIdFilter && item.groupId !== groupIdFilter) continue;
			const set = sourceFilesByGroup.get(item.groupId) ?? new Set<string>();
			set.add(`00-群聊收集/${file.relPath}`);
			sourceFilesByGroup.set(item.groupId, set);

			if (candidate.hasExplicitSourceId) {
				if (usedIds.has(item.sourceId)) {
					skippedDuplicates += 1;
					continue;
				}
			} else if (seenFp.has(item.fingerprint)) {
				skippedDuplicates += 1;
				continue;
			}
			let sourceId = item.sourceId;
			if (!candidate.hasExplicitSourceId && usedIds.has(sourceId)) {
				let suffix = 2;
				while (usedIds.has(`${sourceId}-${suffix}`)) suffix += 1;
				sourceId = `${sourceId}-${suffix}`;
			}
			if (observeIncomingOrder(orderState, item.groupId, item.timestamp, sourceId)) {
				needsChronoSort = true;
			}
			seenFp.add(item.fingerprint);
			usedIds.add(sourceId);
			merged.push({ ...item, sourceId, lineIndex: merged.length });
			newlyIngested += 1;
		}
	}

	if (newlyIngested > 0 && needsChronoSort) {
		merged = sortEvidenceChronologically(merged);
		cursors = repairCursorsAfterChronoSort(existing, merged, cursors);
	}

	if (newlyIngested > 0 || !existsSync(evidenceJsonlPath(cwd))) {
		await saveEvidenceRecords(cwd, merged);
	}
	const updatedCursors = refreshCursorStats(newlyIngested ? merged : existing, cursors, sourceFilesByGroup);
	for (const [gid, headerMeta] of resolvedHeaderMetaByGroup) {
		const cur = updatedCursors[gid];
		if (!cur) continue;
		if (isGenericGroupName(cur.groupName) && headerMeta.groupName) {
			cur.groupName = headerMeta.groupName;
		}
		if (cur.role === "other" && headerMeta.role !== "other") {
			cur.role = headerMeta.role;
		}
	}
	if (newlyIngested || !isDeepStrictEqual(cursors, updatedCursors) || !existsSync(cursorsJsonPath(cwd))) {
		await saveCursors(cwd, updatedCursors);
	}

	// 游标已统计未报条数。画布只读摘要时，无需收集、复制整批原文。
	const unreportedMessages = includeMessages
		? computeUnreportedMessages(newlyIngested ? merged : existing, updatedCursors, groupIdFilter)
		: [];
	return {
		cwd,
		newlyIngested,
		skippedDuplicates,
		totalEvidenceCount: merged.length,
		unreportedMessages: unreportedMessages.map((record) => ({ ...record })),
		cursors: Object.values(updatedCursors).sort((a, b) => a.groupId.localeCompare(b.groupId)),
	};
}

/** 按 sourceId 回查同群前后 N（默认 30，最高支持 10,000 单侧即覆盖 20,000 条单群上限）条上下文 */
export async function lookupSourceContext(
	cwd: string,
	sourceId: string,
	windowSize = DEFAULT_SOURCE_CONTEXT_WINDOW,
	filter?: (records: EvidenceMessageRecord[]) => EvidenceMessageRecord[],
): Promise<SourceContextWindow | null> {
	const snapshot = await evidenceSnapshot(cwd);
	// Public filters may reorder, replace or mutate their input.
	const filtered = filter?.(snapshot.records.map((rec) => ({ ...rec })));
	const hit = filtered
		? filtered.find((rec) => rec.sourceId === sourceId)
		: snapshot.bySourceId.get(sourceId);
	if (!hit) return null;
	const sameGroup = filtered
		? filtered.filter((rec) => rec.groupId === hit.groupId)
		: snapshot.byGroup.get(hit.groupId);
	if (!sameGroup) return null;
	const idx = filtered
		? sameGroup.findIndex((rec) => rec.sourceId === sourceId)
		: snapshot.groupPosition[hit.lineIndex];
	if (idx === undefined || idx === -1) return null;
	const win = Math.max(0, Math.min(MAX_SOURCE_CONTEXT_WINDOW, Math.floor(windowSize)));
	const start = Math.max(0, idx - win);
	const end = Math.min(sameGroup.length, idx + win + 1);
	return {
		targetSourceId: hit.sourceId,
		groupId: hit.groupId,
		groupName: hit.groupName,
		targetIndex: idx - start,
		messages: sameGroup.slice(start, end).map((rec) => ({ ...rec })),
		windowSize: win,
		totalGroupMessages: sameGroup.length,
		beforeRemaining: start,
		afterRemaining: Math.max(0, sameGroup.length - end),
	};
}

export interface SearchEvidenceQuery {
	keyword?: string;
	sender?: string;
	groupId?: string;
	since?: string;
	until?: string;
	order?: "latest" | "earliest";
	limit?: number;
}

export interface SearchEvidenceResult {
	records: EvidenceMessageRecord[];
	totalScanned: number;
	totalMatched: number;
	order: "latest" | "earliest";
}

/** 按关键词/发言人/时间段全库检索 L0 证据库，返回全库扫描与命中统计，支持按最早或最近顺序回溯 */
export async function searchEvidenceWithStats(
	cwd: string,
	query: SearchEvidenceQuery,
	filter?: (records: EvidenceMessageRecord[]) => EvidenceMessageRecord[],
): Promise<SearchEvidenceResult> {
	const snapshot = await evidenceSnapshot(cwd);
	const all = filter ? filter(snapshot.records.map((rec) => ({ ...rec }))) : snapshot.records;
	const candidates = !filter && query.groupId ? (snapshot.byGroup.get(query.groupId) ?? []) : all;
	const kw = query.keyword?.trim().toLowerCase();
	const senderKw = query.sender?.trim().toLowerCase();
	const sinceNorm = normalizeDateBound(query.since, "since");
	const untilNorm = normalizeDateBound(query.until, "until");
	const limit = Math.max(
		1,
		Math.min(MAX_EVIDENCE_SEARCH_LIMIT, Math.floor(query.limit ?? DEFAULT_EVIDENCE_SEARCH_LIMIT)),
	);
	const order: "latest" | "earliest" = query.order === "earliest" ? "earliest" : "latest";
	const records: EvidenceMessageRecord[] = [];
	let totalMatched = 0;
	for (let i = 0; i < candidates.length; i++) {
		const rec = candidates[order === "earliest" ? i : candidates.length - 1 - i];
		if (!rec) continue;
		if (query.groupId && rec.groupId !== query.groupId) continue;
		if (sinceNorm && !matchesDateBound(rec.timestamp, sinceNorm, "since")) continue;
		if (untilNorm && !matchesDateBound(rec.timestamp, untilNorm, "until")) continue;
		if (senderKw && !rec.sender.toLowerCase().includes(senderKw)) continue;
		if (kw && !rec.text.toLowerCase().includes(kw) && !rec.sender.toLowerCase().includes(kw)) continue;
		totalMatched++;
		if (records.length < limit) records.push({ ...rec });
	}
	if (order === "latest") records.reverse();
	return {
		records,
		totalScanned: all.length,
		totalMatched,
		order,
	};
}

/** 按关键词/发言人检索 L0 证据库 */
export async function searchEvidenceRecords(
	cwd: string,
	query: SearchEvidenceQuery,
): Promise<EvidenceMessageRecord[]> {
	const res = await searchEvidenceWithStats(cwd, query);
	return res.records;
}
