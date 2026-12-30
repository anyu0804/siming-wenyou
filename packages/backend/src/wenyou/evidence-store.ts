import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EvidenceMessageRecord, GroupCursorRecord } from "@percho/shared";
import { normalizeEvidenceTimestamp } from "./evidence-time";
import { type FileVersion, fileVersion, ParsedFileCache, workspaceKey, workspaceQueue } from "./file-cache";

export async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	await writeFile(tmp, content, "utf8");
	await rename(tmp, filePath);
}

export function evidenceJsonlPath(cwd: string): string {
	return join(cwd, ".wenyou", "evidence.jsonl");
}

export function cursorsJsonPath(cwd: string): string {
	return join(cwd, ".wenyou", "cursors.json");
}

type RecordList = readonly Readonly<EvidenceMessageRecord>[];
type Groups = Map<string, RecordList>;

export interface EvidenceSnapshot {
	readonly fingerprint: string;
	readonly version: number;
	readonly records: RecordList;
	readonly bySourceId: Pick<ReadonlyMap<string, Readonly<EvidenceMessageRecord>>, "get" | "has">;
	readonly byGroup: Pick<ReadonlyMap<string, RecordList>, "get" | "has">;
	readonly groupPosition: readonly number[];
}

const snapshots = new ParsedFileCache<EvidenceSnapshot>(8, 128 * 1024 * 1024, true);
const indexes = new WeakMap<
	RecordList,
	{
		byGroup: Groups;
		bySourceId: Map<string, EvidenceMessageRecord>;
		groupPosition: readonly number[];
	}
>();
let generation = 0;

function groupRecords(records: RecordList) {
	const groups = new Map<string, EvidenceMessageRecord[]>();
	for (const rec of records) {
		let list = groups.get(rec.groupId);
		if (!list) {
			list = [];
			groups.set(rec.groupId, list);
		}
		list.push(rec);
	}
	return groups;
}

export function groupedEvidence(records: RecordList): IterableIterator<[string, RecordList]> {
	return (indexes.get(records)?.byGroup ?? groupRecords(records)).entries();
}

export function reportedPosition(records: RecordList, group: RecordList, sourceId?: string | null): number {
	if (!sourceId) return -1;
	const index = indexes.get(records);
	if (index) {
		const rec = index.bySourceId.get(sourceId);
		if (!rec) return -1;
		if (rec.groupId === group[0]?.groupId) return index.groupPosition[rec.lineIndex]!;
	}
	// A caller-supplied subset or a legacy duplicate ID in another group.
	return group.findIndex((item) => item.sourceId === sourceId);
}

// Freezing a Map alone would leave set/delete available to callers.
function indexView<T>(map: Map<string, T>) {
	return Object.freeze({ get: map.get.bind(map), has: map.has.bind(map) });
}

function parseSnapshot(raw: string, info?: FileVersion): EvidenceSnapshot {
	const records: EvidenceMessageRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<EvidenceMessageRecord>;
			if (parsed && typeof parsed.sourceId === "string" && typeof parsed.text === "string") {
				records.push({
					sourceId: parsed.sourceId,
					groupId: typeof parsed.groupId === "string" ? parsed.groupId : "",
					groupName: typeof parsed.groupName === "string" ? parsed.groupName : "",
					sender: typeof parsed.sender === "string" ? parsed.sender : "未知发言人",
					...(typeof parsed.senderId === "string" && parsed.senderId ? { senderId: parsed.senderId } : {}),
					timestamp: typeof parsed.timestamp === "string" ? normalizeEvidenceTimestamp(parsed.timestamp) : "",
					text: parsed.text,
					fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : "",
					lineIndex: records.length,
				});
			}
		} catch {
			// skip corrupted jsonl line
		}
	}

	return buildSnapshot(records, info?.fingerprint ?? "missing");
}

function buildSnapshot(added: EvidenceMessageRecord[], fingerprint: string, previous?: EvidenceSnapshot) {
	const prior = previous && indexes.get(previous.records);
	const records = previous ? previous.records.concat(added) : added;
	const bySourceId = new Map(prior?.bySourceId);
	const byGroup = new Map(prior?.byGroup);
	const groupPosition = prior ? [...prior.groupPosition] : [];
	const changed = new Map<string, EvidenceMessageRecord[]>();
	for (const rec of added) {
		Object.freeze(rec);
		if (!bySourceId.has(rec.sourceId)) bySourceId.set(rec.sourceId, rec);
		let group = changed.get(rec.groupId);
		if (!group) {
			group = [...(byGroup.get(rec.groupId) ?? [])];
			changed.set(rec.groupId, group);
		}
		groupPosition.push(group.length);
		group.push(rec);
	}
	for (const [groupId, list] of changed) byGroup.set(groupId, Object.freeze(list));
	indexes.set(records, { byGroup, bySourceId, groupPosition });
	return Object.freeze({
		fingerprint,
		version: ++generation,
		records: Object.freeze(records),
		bySourceId: indexView(bySourceId),
		byGroup: indexView(byGroup),
		groupPosition: Object.freeze(groupPosition),
	});
}

export async function evidenceSnapshot(cwd: string): Promise<EvidenceSnapshot> {
	const file = evidenceJsonlPath(await workspaceKey(cwd));
	try {
		return await snapshots.read(file, parseSnapshot, { realPath: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		return parseSnapshot("");
	}
}

export async function loadEvidenceRecords(cwd: string): Promise<EvidenceMessageRecord[]> {
	return (await evidenceSnapshot(cwd)).records.map((record) => ({ ...record }));
}

export async function saveEvidenceRecords(
	cwd: string,
	records: readonly EvidenceMessageRecord[],
): Promise<void> {
	const lines = records.map((rec, idx) => JSON.stringify({ ...rec, lineIndex: idx }));
	await atomicWriteUtf8(evidenceJsonlPath(cwd), lines.length ? `${lines.join("\n")}\n` : "");
	snapshots.invalidate(evidenceJsonlPath(cwd));
}

export async function appendEvidenceRecords(
	cwd: string,
	previous: EvidenceSnapshot,
	added: EvidenceMessageRecord[],
): Promise<EvidenceSnapshot> {
	const file = evidenceJsonlPath(await workspaceKey(cwd));
	const before = await fileVersion(file);
	if (before.fingerprint !== previous.fingerprint || !(await lstat(file)).isFile()) {
		throw new Error("群聊证据文件已变更，请重新拉取");
	}
	let prefix = "";
	if (before.size) {
		const handle = await open(file, "r");
		try {
			const last = Buffer.alloc(1);
			await handle.read(last, 0, 1, before.size - 1);
			if (last[0] !== 10) prefix = "\n";
		} finally {
			await handle.close();
		}
	}
	const lines = `${prefix}${added.map((record) => JSON.stringify(record)).join("\n")}\n`;
	await appendFile(file, lines, "utf8");
	const after = await fileVersion(file);
	if (after.size !== before.size + Buffer.byteLength(lines)) {
		snapshots.invalidate(file);
		throw new Error("群聊证据文件已变更，请重新拉取");
	}
	const snapshot = buildSnapshot(added, after.fingerprint, previous);
	snapshots.publish(file, after, snapshot);
	return snapshot;
}

export async function loadCursors(cwd: string): Promise<Record<string, GroupCursorRecord>> {
	const file = cursorsJsonPath(cwd);
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as
			| { groups?: Record<string, GroupCursorRecord> }
			| Record<string, GroupCursorRecord>;
		if (raw && typeof raw === "object" && "groups" in raw && raw.groups && typeof raw.groups === "object") {
			return raw.groups as Record<string, GroupCursorRecord>;
		}
		return (raw && typeof raw === "object" ? raw : {}) as Record<string, GroupCursorRecord>;
	} catch {
		return {};
	}
}

export async function saveCursors(cwd: string, cursors: Record<string, GroupCursorRecord>): Promise<void> {
	await atomicWriteUtf8(cursorsJsonPath(cwd), JSON.stringify({ version: 1, groups: cursors }, null, 2));
}

// Service commands and the standalone ingest APIs each serialize their own layer.
// Always acquire the service queue first, then the evidence queue, never the reverse.
export const withEvidenceWriteLock = workspaceQueue();
