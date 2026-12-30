import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { type SessionInfo, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	EvidenceMessageRecord,
	GroupRole,
	RollingLedgerEntry,
	WenyouBulletinAnchor,
	WenyouGlobalSearchResult,
	WenyouLocalGroupStat,
	WenyouLocalWorldStats,
	WenyouSearchHit,
	WenyouSearchScope,
	WenyouSpeakerStat,
} from "@percho/shared";
import { briefingFiles, safeMarkdownFiles } from "./artifact-store";
import {
	detectSenderRoles,
	hasDiceNameHint,
	hasGmNameHint,
	isNoiseMessage,
	isPureMediaOrSystemNoise,
} from "./chat-digest";
import { evidenceSnapshot } from "./evidence-store";
import { type FileVersion, fileFingerprint, ParsedFileCache } from "./file-cache";
import {
	cursorsJsonPath,
	evidenceJsonlPath,
	inferGroupMeta,
	loadCursors,
	matchesDateBound,
	normalizeDateBound,
	normalizeEvidenceTimestamp,
	offlineFilesNeedIngest,
	pullQqGroupsIncremental,
} from "./qq-ingest";

const LOCAL_INDEX_CACHE_VERSION = 1;
const MAX_TOP_SPEAKERS = 15;
const MAX_TOP_BULLETINS = 20;
const DEFAULT_GLOBAL_SEARCH_LIMIT = 60;
const MAX_GLOBAL_SEARCH_LIMIT = 200;
const MAX_SESSIONS_TO_SCAN = 50;
const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SESSION_LINES_PER_FILE = 4_000;
const MAX_SESSION_LINE_CHARS = 200_000;
const RULING_BOOST_RE = /(?:【(?:裁定|公告|世界事件|回合结算|战报|条约|公报|大事记)】|裁定如下|本回合结算)/;

interface LocalIndexCacheEnvelope {
	version: number;
	fingerprint: string;
	stats: WenyouLocalWorldStats;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	try {
		await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
		await rename(tmp, filePath);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw err;
	}
}

async function computeEvidenceCacheFingerprint(cwd: string): Promise<string> {
	const versions = await Promise.all([
		fileFingerprint(evidenceJsonlPath(cwd)),
		fileFingerprint(cursorsJsonPath(cwd)),
	]);
	return versions.join("|");
}

/**
 * 0 Token 本地世界概况统计：
 * - 若 00-群聊收集/ 存在未入库离线文件，先静默执行离线入库（0 LLM 调用）
 * - 统计各群条数/有效条数/起止时间、Top 15 发言人（含 gm_candidate/dice_candidate 启发式）与 Top 20 高密度长公报锚点
 * - 无日期过滤时缓存至 .wenyou/local-index.json，按 evidence.jsonl/cursors.json 指纹自动失效刷新
 */
export async function getLocalWorldStats(
	cwd: string,
	options?: { since?: string; until?: string },
): Promise<WenyouLocalWorldStats> {
	if (await offlineFilesNeedIngest(cwd)) {
		await pullQqGroupsIncremental(cwd, undefined, false);
	}

	const hasDateFilter = Boolean(options?.since?.trim() || options?.until?.trim());
	const cachePath = join(cwd, ".wenyou", "local-index.json");
	const fingerprint = hasDateFilter ? "" : await computeEvidenceCacheFingerprint(cwd);

	if (!hasDateFilter && existsSync(cachePath)) {
		try {
			const cached = JSON.parse(await readFile(cachePath, "utf8")) as Partial<LocalIndexCacheEnvelope>;
			if (
				cached &&
				cached.version === LOCAL_INDEX_CACHE_VERSION &&
				cached.fingerprint === fingerprint &&
				cached.stats &&
				typeof cached.stats.totalEvidenceCount === "number"
			) {
				return { ...cached.stats, cwd };
			}
		} catch {
			// ignore corrupted cache and recompute
		}
	}

	const [{ records: allRecords }, cursors] = await Promise.all([evidenceSnapshot(cwd), loadCursors(cwd)]);
	const sinceNorm = normalizeDateBound(options?.since, "since");
	const untilNorm = normalizeDateBound(options?.until, "until");

	const records = !hasDateFilter
		? allRecords
		: allRecords.filter((rec) => {
				if (sinceNorm && !matchesDateBound(rec.timestamp, sinceNorm, "since")) return false;
				if (untilNorm && !matchesDateBound(rec.timestamp, untilNorm, "until")) return false;
				return true;
			});

	const { gmSenders, diceSenders } = detectSenderRoles(records);

	const groupStatsMap = new Map<
		string,
		{
			groupId: string;
			groupName: string;
			role: GroupRole;
			totalCount: number;
			meaningfulCount: number;
			earliestTimestamp: string | null;
			latestTimestamp: string | null;
		}
	>();

	const speakerStatsMap = new Map<
		string,
		{
			sender: string;
			senderId?: string;
			messageCount: number;
			totalChars: number;
			longPostCount: number;
		}
	>();

	const bulletinCandidates: Array<{ anchor: WenyouBulletinAnchor; score: number }> = [];
	const prevByGroup = new Map<string, EvidenceMessageRecord>();
	let meaningfulEvidenceCount = 0;

	for (const rec of records) {
		const cursor = cursors[rec.groupId];
		const inferred = inferGroupMeta(rec.groupName || rec.groupId);
		const groupName = cursor?.groupName || rec.groupName || inferred.groupName;
		const role: GroupRole = cursor?.role || inferred.role;

		let gStat = groupStatsMap.get(rec.groupId);
		if (!gStat) {
			gStat = {
				groupId: rec.groupId,
				groupName,
				role,
				totalCount: 0,
				meaningfulCount: 0,
				earliestTimestamp: null,
				latestTimestamp: null,
			};
			groupStatsMap.set(rec.groupId, gStat);
		}
		gStat.totalCount += 1;
		if (rec.timestamp) {
			if (!gStat.earliestTimestamp || rec.timestamp < gStat.earliestTimestamp) {
				gStat.earliestTimestamp = rec.timestamp;
			}
			if (!gStat.latestTimestamp || rec.timestamp > gStat.latestTimestamp) {
				gStat.latestTimestamp = rec.timestamp;
			}
		}

		const noise = isNoiseMessage(rec, {
			prevSameGroupRecord: prevByGroup.get(rec.groupId),
			gmSenders,
			diceSenders,
		});
		if (!isPureMediaOrSystemNoise(rec.text)) {
			prevByGroup.set(rec.groupId, rec);
		}
		if (!noise) {
			meaningfulEvidenceCount += 1;
			gStat.meaningfulCount += 1;
		}

		let sp = speakerStatsMap.get(rec.sender);
		if (!sp) {
			sp = {
				sender: rec.sender,
				...(rec.senderId ? { senderId: rec.senderId } : {}),
				messageCount: 0,
				totalChars: 0,
				longPostCount: 0,
			};
			speakerStatsMap.set(rec.sender, sp);
		} else if (!sp.senderId && rec.senderId) {
			sp.senderId = rec.senderId;
		}
		sp.messageCount += 1;
		sp.totalChars += rec.text.length;
		if (rec.text.trim().length >= 80) sp.longPostCount += 1;

		if (!noise) {
			const cleanedText = rec.text.replace(/\s+/g, " ").trim();
			const isRuling = RULING_BOOST_RE.test(rec.text);
			const isGm = gmSenders.has(rec.sender) || hasGmNameHint(rec.sender);
			if (cleanedText.length >= 40 || isRuling || (isGm && cleanedText.length >= 20)) {
				let score = Math.min(200, cleanedText.length);
				if (isRuling) score += 160;
				if (isGm) score += 90;
				if (role === "main") score += 30;
				bulletinCandidates.push({
					score,
					anchor: {
						sourceId: rec.sourceId,
						groupId: rec.groupId,
						groupName,
						sender: rec.sender,
						timestamp: rec.timestamp,
						charCount: rec.text.length,
						preview: cleanedText.slice(0, 120),
					},
				});
			}
		}
	}

	const groups: WenyouLocalGroupStat[] = [...groupStatsMap.values()].sort(
		(a, b) =>
			b.meaningfulCount - a.meaningfulCount ||
			b.totalCount - a.totalCount ||
			a.groupId.localeCompare(b.groupId),
	);

	const topSpeakers: WenyouSpeakerStat[] = [...speakerStatsMap.values()]
		.map((sp): WenyouSpeakerStat => {
			const roleHint: "gm_candidate" | "dice_candidate" | undefined =
				diceSenders.has(sp.sender) || hasDiceNameHint(sp.sender)
					? "dice_candidate"
					: gmSenders.has(sp.sender) || hasGmNameHint(sp.sender)
						? "gm_candidate"
						: undefined;
			return {
				sender: sp.sender,
				...(sp.senderId ? { senderId: sp.senderId } : {}),
				messageCount: sp.messageCount,
				totalChars: sp.totalChars,
				longPostCount: sp.longPostCount,
				...(roleHint ? { roleHint } : {}),
			};
		})
		.sort(
			(a, b) =>
				b.totalChars - a.totalChars || b.messageCount - a.messageCount || a.sender.localeCompare(b.sender),
		)
		.slice(0, MAX_TOP_SPEAKERS);

	bulletinCandidates.sort(
		(a, b) => b.score - a.score || (b.anchor.timestamp || "").localeCompare(a.anchor.timestamp || ""),
	);
	const topBulletins: WenyouBulletinAnchor[] = bulletinCandidates
		.slice(0, MAX_TOP_BULLETINS)
		.map((item) => item.anchor);

	const stats: WenyouLocalWorldStats = {
		cwd,
		totalEvidenceCount: records.length,
		meaningfulEvidenceCount,
		groups,
		topSpeakers,
		topBulletins,
		updatedAt: new Date().toISOString(),
	};

	if (!hasDateFilter && (records.length > 0 || existsSync(join(cwd, ".wenyou")))) {
		await atomicWriteJson(cachePath, {
			version: LOCAL_INDEX_CACHE_VERSION,
			fingerprint,
			stats,
		} satisfies LocalIndexCacheEnvelope).catch(() => undefined);
	}

	return stats;
}

function tokenizeQuery(query: string): string[] {
	return query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((t) => t.length > 0);
}

function matchesAllTerms(haystackLower: string, terms: readonly string[]): boolean {
	for (const term of terms) {
		if (!haystackLower.includes(term)) return false;
	}
	return true;
}

function buildSnippet(rawText: string, terms: readonly string[], maxLen = 180): string {
	const cleaned = rawText.replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	if (cleaned.length <= maxLen) return cleaned;
	const lower = cleaned.toLowerCase();
	let firstPos = -1;
	for (const term of terms) {
		const idx = lower.indexOf(term);
		if (idx >= 0 && (firstPos === -1 || idx < firstPos)) {
			firstPos = idx;
		}
	}
	if (firstPos === -1) {
		return `${cleaned.slice(0, maxLen)}…`;
	}
	const start = Math.max(0, firstPos - 48);
	const end = Math.min(cleaned.length, start + maxLen);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < cleaned.length ? "…" : "";
	return `${prefix}${cleaned.slice(start, end)}${suffix}`;
}

function normalizeDirForCompare(dirPath: string): string {
	const resolved = resolve(dirPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function readSessionFileBounded(filePath: string, st: FileVersion): Promise<string> {
	const maxBytes = MAX_SESSION_FILE_BYTES;
	if (st.size <= 0) return "";
	if (st.size <= maxBytes) {
		return readFile(filePath, "utf8");
	}
	let fh: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fh = await open(filePath, "r");
		const buf = Buffer.alloc(maxBytes);
		const startOffset = st.size - maxBytes;
		let readTotal = 0;
		while (readTotal < maxBytes) {
			const { bytesRead } = await fh.read(buf, readTotal, maxBytes - readTotal, startOffset + readTotal);
			if (bytesRead <= 0) break;
			readTotal += bytesRead;
		}
		const tailText = buf.subarray(0, readTotal).toString("utf8");
		const firstNewline = tailText.indexOf("\n");
		if (firstNewline < 0) return "";
		const head = Buffer.alloc(64 * 1024);
		const { bytesRead } = await fh.read(head, 0, head.length, 0);
		const end = head.subarray(0, bytesRead).indexOf(10);
		const header = end < 0 ? "" : head.toString("utf8", 0, end);
		return `${header}\n${tailText.slice(firstNewline + 1)}`;
	} finally {
		await fh?.close().catch(() => undefined);
	}
}

function extractVisibleMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object") {
			const b = block as { type?: unknown; text?: unknown };
			if (b.type === "text" && typeof b.text === "string" && b.text) {
				parts.push(b.text);
			}
		}
	}
	return parts.join("\n");
}

function mayBeSearchableSessionLine(line: string): boolean {
	if (line.length > MAX_SESSION_LINE_CHARS) return false;
	if (line.includes('"session_info"')) return true;
	if (line.includes('"custom_message"')) {
		if (line.includes('"display":false') || line.includes('"display": false')) return false;
		return true;
	}
	if (
		line.includes('"role":"user"') ||
		line.includes('"role": "user"') ||
		line.includes('"role":"assistant"') ||
		line.includes('"role": "assistant"')
	) {
		return true;
	}
	return false;
}

interface VisibleSessionMessage {
	text: string;
	lower: string;
	timestamp?: string;
}

interface VisibleSession {
	header?: { id: string; cwd: string; created: number };
	activity: number;
	firstMessage: string;
	sessionName?: string;
	lowerName?: string;
	messages: VisibleSessionMessage[];
	cost: number;
}

const sessionCache = new ParsedFileCache<VisibleSession>(
	128,
	256 * 1024 * 1024,
	false,
	(value) => value.cost,
);

async function parseVisibleSessionMessages(raw: string, info: FileVersion): Promise<VisibleSession> {
	let sessionName: string | undefined;
	const messages: VisibleSessionMessage[] = [];
	let cost = 0;
	let firstMessage = "";
	let activity = 0;
	let header: VisibleSession["header"];
	const first = raw.slice(0, MAX_SESSION_LINE_CHARS).split("\n", 1)[0];
	if (first?.includes('"session"')) {
		try {
			const entry = JSON.parse(first);
			if (entry.type === "session" && typeof entry.id === "string" && typeof entry.cwd === "string") {
				header = { id: entry.id, cwd: entry.cwd, created: Date.parse(entry.timestamp) };
			}
		} catch {
			header = undefined;
		}
	}
	const rawJsonl = info.size > MAX_SESSION_FILE_BYTES ? raw.slice(raw.indexOf("\n") + 1) : raw;
	let start = rawJsonl.length;
	for (let count = 0; count < MAX_SESSION_LINES_PER_FILE && start > 0; count++) {
		start = rawJsonl.lastIndexOf("\n", start - 1);
	}
	const head = start >= 0 ? rawJsonl.slice(0, start).split(/\r?\n/, 32) : [];
	const allLines = head.concat(rawJsonl.slice(start + 1).split(/\r?\n/));
	const startLine = head.length;

	// 若因行数上限跳过头部，先快速扫描头部几行提取早期 session_info 名称
	if (startLine > 0) {
		const headLimit = Math.min(startLine, 32);
		for (let i = 0; i < headLimit; i += 1) {
			const trimmed = allLines[i]?.trim();
			if (!trimmed || !trimmed.includes('"session_info"') || trimmed.length > MAX_SESSION_LINE_CHARS)
				continue;
			try {
				const entry = JSON.parse(trimmed) as Record<string, unknown>;
				if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
					sessionName = entry.name.trim();
				}
			} catch {
				// ignore malformed head line
			}
		}
	}

	let chunkChars = 0;
	for (let i = startLine; i < allLines.length; i += 1) {
		if ((i - startLine) % 64 === 63 || chunkChars >= 256 * 1024) {
			await setImmediate();
			chunkChars = 0;
		}
		chunkChars += allLines[i]?.length ?? 0;
		const trimmed = allLines[i]?.trim();
		if (!trimmed || !mayBeSearchableSessionLine(trimmed)) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;

		if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
			sessionName = entry.name.trim();
			continue;
		}

		if (entry.type === "custom_message") {
			// 严禁检索 display === false 的内部注入消息（如态势头、隐藏钩子）
			if (entry.display !== true) continue;
			const text = extractVisibleMessageText(entry.content).trim();
			if (!text) continue;
			const ts =
				typeof entry.timestamp === "string" ? normalizeEvidenceTimestamp(entry.timestamp) : undefined;
			cost += text.length * 4 + 192;
			messages.push({ lower: text.toLowerCase(), text, ...(ts ? { timestamp: ts } : {}) });
			continue;
		}

		if (entry.type === "message") {
			const msg = entry.message as Record<string, unknown> | undefined;
			if (!msg || typeof msg !== "object") continue;
			if (msg.display === false) continue;
			const role = typeof msg.role === "string" ? msg.role : "";
			if (role !== "user" && role !== "assistant") continue;
			const time = typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(String(entry.timestamp));
			if (time > activity) activity = time;
			const text = extractVisibleMessageText(msg.content).trim();
			if (!text) continue;
			if (!firstMessage && role === "user") firstMessage = text.replace(/\s+/g, " ").slice(0, 48);
			const rawTs =
				typeof msg.timestamp === "number" || typeof msg.timestamp === "string"
					? msg.timestamp
					: typeof entry.timestamp === "string"
						? entry.timestamp
						: undefined;
			const ts = rawTs !== undefined ? normalizeEvidenceTimestamp(rawTs) : undefined;
			cost += text.length * 4 + 192;
			messages.push({ lower: text.toLowerCase(), text, ...(ts ? { timestamp: ts } : {}) });
		}
	}

	return {
		header,
		activity,
		firstMessage,
		sessionName,
		lowerName: sessionName?.toLowerCase(),
		messages,
		cost: cost + (sessionName?.length ?? 0) * 4 + (header ? (header.id.length + header.cwd.length) * 2 : 0),
	};
}

export interface GlobalSearchOptions {
	query: string;
	scope?: WenyouSearchScope;
	since?: string;
	until?: string;
	excludeNoise?: boolean;
	limit?: number;
	signal?: AbortSignal;
	listSessions?: (cwd: string) => Promise<SessionInfo[]>;
}

async function mapSessions<Input, Output>(
	items: Input[],
	signal: AbortSignal | undefined,
	visit: (item: Input) => Promise<Output>,
) {
	const results = new Array<Output>(items.length);
	let next = 0;
	async function worker() {
		while (next < items.length) {
			signal?.throwIfAborted();
			const index = next++;
			results[index] = await visit(items[index]!);
		}
	}
	await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
	signal?.throwIfAborted();
	return results;
}

type SearchSession = Pick<SessionInfo, "path" | "modified"> &
	Partial<Pick<SessionInfo, "id" | "firstMessage" | "name">>;

async function listSearchSessions(cwd: string, options: GlobalSearchOptions, allowed: Set<string>) {
	let sessions: SearchSession[];
	if (options.listSessions) {
		sessions = (await options.listSessions(cwd)).filter(
			(info) => info?.cwd?.trim() && allowed.has(normalizeDirForCompare(info.cwd)),
		);
	} else {
		const dir = SessionManager.create(cwd).getSessionDir();
		const files = (await readdir(dir, { withFileTypes: true })).filter(
			(entry) => entry.isFile() && entry.name.endsWith(".jsonl"),
		);
		const entries = await mapSessions(files, options.signal, async (entry) => {
			const path = join(dir, entry.name);
			const info = await stat(path).catch(() => null);
			return info ? { path, modified: info.mtime } : null;
		});
		sessions = entries.filter((info) => info !== null);
	}
	return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
}

function matchSession(
	parsed: VisibleSession,
	lowerTitle: string,
	terms: string[],
	modified: string | undefined,
	inRange: (time?: string) => boolean,
) {
	const needed = terms.filter((term) => !lowerTitle.includes(term));
	const remaining = new Set(needed);
	let latest: VisibleSessionMessage | undefined;
	for (let index = parsed.messages.length - 1; index >= 0; index--) {
		const message = parsed.messages[index]!;
		const exact = matchesAllTerms(message.lower, needed);
		if (!exact && (needed.length <= 1 || !terms.some((term) => message.lower.includes(term)))) continue;
		if (!inRange(message.timestamp || modified)) continue;
		if (exact) return message;
		latest ??= message;
		for (const term of remaining) {
			if (message.lower.includes(term)) remaining.delete(term);
		}
	}
	if (!needed.length && inRange(modified)) return parsed.messages.at(-1) ?? { text: "", timestamp: modified };
	return remaining.size === 0 ? latest : undefined;
}

/**
 * 0 Token 世界全景搜索引擎（支持空格分词多关键词 AND 匹配，大小写不敏感）：
 * - evidence: L0 群聊消息（支持 since/until 与 excludeNoise）
 * - briefing_ledger: L1 局势简报与跨群滚动台账
 * - canon_policy: L2 01-设定与国力实册/、04-编年史与条约/ 与 03-国策与文书/
 * - sessions: 当前世界关联的历史会话（标题 + 可见对话文本，跳过 display === false 内部消息）
 */
export async function searchWenyouWorld(
	cwd: string,
	options: GlobalSearchOptions,
): Promise<WenyouGlobalSearchResult> {
	const scope: WenyouSearchScope = options.scope ?? "all";
	const limit = Math.max(
		1,
		Math.min(MAX_GLOBAL_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_GLOBAL_SEARCH_LIMIT)),
	);
	const terms = tokenizeQuery(options.query);
	if (terms.length === 0) {
		return {
			query: options.query,
			scope,
			totalMatched: 0,
			hits: [],
		};
	}

	const sinceNorm = normalizeDateBound(options.since, "since");
	const untilNorm = normalizeDateBound(options.until, "until");

	const matchesOptionalDate = (rawTs: string | undefined): boolean => {
		if (!sinceNorm && !untilNorm) return true;
		if (!rawTs) return false;
		const norm = normalizeEvidenceTimestamp(rawTs);
		if (!norm) return false;
		if (sinceNorm && !matchesDateBound(norm, sinceNorm, "since")) return false;
		if (untilNorm && !matchesDateBound(norm, untilNorm, "until")) return false;
		return true;
	};

	// Keep at most one page per category until the quota is known. Only the
	// final selection materializes hits and computes snippets.
	type HitFactory = () => WenyouSearchHit;
	let totalMatched = 0;
	const evidenceHits: HitFactory[] = [];
	const briefingHits: HitFactory[] = [];
	const ledgerHits: HitFactory[] = [];
	const canonHits: HitFactory[] = [];
	const policyHits: HitFactory[] = [];
	const sessionHits: HitFactory[] = [];

	// 1. evidence
	if (scope === "all" || scope === "evidence") {
		options.signal?.throwIfAborted();
		const { records } = await evidenceSnapshot(cwd);
		const roles = options.excludeNoise ? detectSenderRoles(records) : null;
		const prevByGroup = new Map<string, EvidenceMessageRecord>();
		const nonNoiseIds = new Set<string>();
		if (options.excludeNoise && roles) {
			for (const rec of records) {
				const noise = isNoiseMessage(rec, {
					prevSameGroupRecord: prevByGroup.get(rec.groupId),
					gmSenders: roles.gmSenders,
					diceSenders: roles.diceSenders,
				});
				if (!isPureMediaOrSystemNoise(rec.text)) {
					prevByGroup.set(rec.groupId, rec);
				}
				if (!noise) nonNoiseIds.add(rec.sourceId);
			}
		}

		// 倒序遍历使最新命中优先
		for (let i = records.length - 1; i >= 0; i -= 1) {
			const rec = records[i]!;
			if (options.excludeNoise && !nonNoiseIds.has(rec.sourceId)) continue;
			if (sinceNorm && !matchesDateBound(rec.timestamp, sinceNorm, "since")) continue;
			if (untilNorm && !matchesDateBound(rec.timestamp, untilNorm, "until")) continue;
			const hay = `${rec.sender}\n${rec.groupName}\n${rec.sourceId}\n${rec.text}`.toLowerCase();
			if (!matchesAllTerms(hay, terms)) continue;
			totalMatched++;
			if (evidenceHits.length >= limit) continue;
			evidenceHits.push(() => ({
				id: `evidence:${rec.sourceId}`,
				category: "evidence",
				title: rec.sender,
				subtitle: rec.groupName || rec.groupId,
				snippet: buildSnippet(rec.text, terms),
				...(rec.timestamp ? { timestamp: rec.timestamp } : {}),
				sourceId: rec.sourceId,
			}));
		}
	}

	// 2. briefing_ledger
	if (scope === "all" || scope === "briefing_ledger") {
		options.signal?.throwIfAborted();
		const briefingsDir = join(cwd, "02-局势简报与台账", "briefings");
		if (existsSync(briefingsDir)) {
			try {
				const briefings = await briefingFiles(cwd);
				for (const b of briefings) {
					if (!matchesOptionalDate(b.createdAt)) continue;
					const progressText = b.progressItems.map((p) => `${p.title ?? ""} ${p.detail ?? ""}`).join("\n");
					const intelText = b.intelChecks.map((c) => `${c.claim ?? ""} ${c.verdict ?? ""}`).join("\n");
					const fullBody = [b.headline, b.diplomacySummary, b.strategicJudgment, progressText, intelText]
						.filter(Boolean)
						.join("\n");
					const hay = `${b.title}\n${b.turnLabel}\n${b.id}\n${fullBody}`.toLowerCase();
					if (!matchesAllTerms(hay, terms)) continue;
					totalMatched++;
					if (briefingHits.length >= limit) continue;
					briefingHits.push(() => ({
						id: `briefing:${b.id}`,
						category: "briefing",
						title: b.title,
						subtitle: b.turnLabel || b.id,
						snippet: buildSnippet(fullBody || b.title, terms),
						...(b.createdAt ? { timestamp: normalizeEvidenceTimestamp(b.createdAt) || b.createdAt } : {}),
						relPath: b.markdownPath || b.jsonPath,
						artifactId: b.id,
					}));
				}
			} catch {
				// ignore unreadable briefings dir
			}
		}

		const ledgerFile = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		if (existsSync(ledgerFile)) {
			try {
				const raw = JSON.parse(await readFile(ledgerFile, "utf8")) as { entries?: unknown[] } | unknown[];
				const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
				for (let i = list.length - 1; i >= 0; i -= 1) {
					const rawItem = list[i];
					if (!rawItem || typeof rawItem !== "object") continue;
					const entry = rawItem as Partial<RollingLedgerEntry>;
					if (!matchesOptionalDate(entry.updatedAt)) continue;
					const tag =
						entry.category === "unconfirmed_draft"
							? "[未定案草案]"
							: typeof entry.tag === "string" && entry.tag
								? entry.tag
								: `[${entry.category ?? "fact"}]`;
					const summary = typeof entry.summary === "string" ? entry.summary : "";
					const faction = typeof entry.faction === "string" ? entry.faction : "";
					const refs = Array.isArray(entry.sourceRefs)
						? entry.sourceRefs.filter((r): r is string => typeof r === "string")
						: [];
					const hay = `${tag}\n${faction}\n${summary}\n${refs.join(" ")}`.toLowerCase();
					if (!matchesAllTerms(hay, terms)) continue;
					const entryId = typeof entry.id === "string" && entry.id ? entry.id : `ledger-${i + 1}`;
					totalMatched++;
					if (ledgerHits.length >= limit) continue;
					ledgerHits.push(() => ({
						id: `ledger:${entryId}`,
						category: "ledger",
						title: faction ? `${tag} ${faction}` : tag,
						subtitle: "跨群滚动台账",
						snippet: buildSnippet(summary, terms),
						...(typeof entry.updatedAt === "string" && entry.updatedAt
							? { timestamp: normalizeEvidenceTimestamp(entry.updatedAt) || entry.updatedAt }
							: {}),
						...(refs[0] ? { sourceId: refs[0] } : {}),
						artifactId: entryId,
					}));
				}
			} catch {
				// ignore invalid ledger json
			}
		}
	}

	// 3. canon_policy
	if (scope === "all" || scope === "canon_policy") {
		options.signal?.throwIfAborted();
		const canonRoots: Array<{ dir: string; label: string }> = [
			{ dir: "01-设定与国力实册", label: "设定与国力实册" },
			{ dir: "04-编年史与条约", label: "编年史与条约" },
		];
		for (const { dir, label } of canonRoots) {
			for (const { rel, data, body, mtimeMs } of await safeMarkdownFiles(cwd, dir)) {
				const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
				const title = typeof data.title === "string" ? data.title : heading || basename(rel, ".md");
				const hay = `${title}\n${rel}\n${body}`.toLowerCase();
				if (!matchesAllTerms(hay, terms)) continue;
				const ts = normalizeEvidenceTimestamp(mtimeMs);
				totalMatched++;
				if (canonHits.length >= limit) continue;
				canonHits.push(() => ({
					id: `canon:${rel}`,
					category: "canon",
					title,
					subtitle: label,
					snippet: buildSnippet(body || title, terms),
					...(ts ? { timestamp: ts } : {}),
					relPath: rel,
				}));
			}
		}

		for (const { rel, data, body, mtimeMs } of await safeMarkdownFiles(cwd, "03-国策与文书")) {
			const stem = basename(rel, ".md");
			const createdAt = typeof data.createdAt === "string" ? data.createdAt : new Date(mtimeMs).toISOString();
			if (!matchesOptionalDate(createdAt)) continue;
			const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
			const title = typeof data.title === "string" ? data.title : heading || stem;
			const actor = typeof data.actor === "string" ? data.actor : "";
			const turnLabel = typeof data.turnLabel === "string" ? data.turnLabel : "";
			const serialNo = typeof data.serialNo === "string" ? data.serialNo : "";
			const hay = `${title}\n${actor}\n${turnLabel}\n${rel}\n${body}`.toLowerCase();
			if (!matchesAllTerms(hay, terms)) continue;
			const artifactId = typeof data.id === "string" ? data.id : stem;
			totalMatched++;
			if (policyHits.length >= limit) continue;
			policyHits.push(() => ({
				id: `policy:${artifactId}`,
				category: "policy",
				title,
				subtitle:
					[serialNo ? `#${serialNo}` : "", actor, turnLabel].filter(Boolean).join(" · ") || "国策与文书",
				snippet: buildSnippet(body || title, terms),
				...(createdAt ? { timestamp: normalizeEvidenceTimestamp(createdAt) || createdAt } : {}),
				relPath: rel,
				artifactId,
			}));
		}
	}

	// 4. sessions
	if (scope === "all" || scope === "sessions") {
		options.signal?.throwIfAborted();
		const allowed = new Set([normalizeDirForCompare(cwd)]);
		const canonical = await realpath(resolve(cwd)).catch(() => cwd);
		allowed.add(normalizeDirForCompare(canonical));
		const sessions = await listSearchSessions(cwd, options, allowed).catch(() => []);
		options.signal?.throwIfAborted();
		const results = await mapSessions(
			sessions.slice(0, MAX_SESSIONS_TO_SCAN),
			options.signal,
			async (info) => {
				const parsed = await sessionCache
					.read(info.path, parseVisibleSessionMessages, {
						readRaw: readSessionFileBounded,
					})
					.catch(() => null);
				options.signal?.throwIfAborted();
				if (!parsed) return null;
				if (!options.listSessions && !parsed.header) return null;
				if (
					parsed.header &&
					(!parsed.header.cwd.trim() || !allowed.has(normalizeDirForCompare(parsed.header.cwd)))
				) {
					return null;
				}
				const id = info.id || parsed.header?.id;
				if (!id) return null;
				const title =
					parsed.sessionName ||
					info.name?.trim() ||
					info.firstMessage?.trim().replace(/\s+/g, " ").slice(0, 48) ||
					(options.listSessions ? id : parsed.firstMessage || "(no messages)");
				const modified = options.listSessions
					? info.modified.getTime()
					: parsed.activity || parsed.header?.created || info.modified.getTime();
				const modTs = normalizeEvidenceTimestamp(modified);
				const message = matchSession(
					parsed,
					parsed.lowerName ?? title.toLowerCase(),
					terms,
					modTs,
					matchesOptionalDate,
				);
				if (!message) return null;
				const timestamp = message.timestamp || modTs;
				const hit: HitFactory = () => ({
					id: `session:${id}`,
					category: "session",
					title,
					subtitle: "历史会话",
					snippet: buildSnippet(message.text || title, terms) || title,
					...(timestamp ? { timestamp } : {}),
					sessionId: id,
					sessionFile: info.path,
				});
				return { modified, hit };
			},
		);
		const matches = results.filter((result) => result !== null);
		totalMatched += matches.length;
		matches.sort((left, right) => right.modified - left.modified);
		for (const match of matches.slice(0, limit)) sessionHits.push(match.hit);
	}

	let hits: HitFactory[];
	if (scope === "all") {
		// 全景模式均衡配额：避免高频群聊把简报/台账/设定/国策/历史会话挤出前 limit 条
		const structuredBuckets = [briefingHits, ledgerHits, canonHits, policyHits, sessionHits];
		const selected: HitFactory[] = [];
		const leftovers: HitFactory[] = [];
		const perBucketQuota = Math.max(4, Math.min(10, Math.floor(limit / 6)));

		for (const bucket of structuredBuckets) {
			selected.push(...bucket.slice(0, perBucketQuota));
			leftovers.push(...bucket.slice(perBucketQuota));
		}
		const remainingForEvidence = Math.max(0, limit - selected.length);
		selected.push(...evidenceHits.slice(0, remainingForEvidence));
		if (selected.length < limit) {
			selected.push(...leftovers.slice(0, limit - selected.length));
		}
		if (selected.length < limit && evidenceHits.length > remainingForEvidence) {
			selected.push(
				...evidenceHits.slice(remainingForEvidence, remainingForEvidence + (limit - selected.length)),
			);
		}
		hits = selected.slice(0, limit);
	} else if (scope === "evidence") {
		hits = evidenceHits.slice(0, limit);
	} else if (scope === "briefing_ledger") {
		hits = [...briefingHits, ...ledgerHits].slice(0, limit);
	} else if (scope === "canon_policy") {
		hits = [...canonHits, ...policyHits].slice(0, limit);
	} else {
		hits = sessionHits.slice(0, limit);
	}

	return {
		query: options.query,
		scope,
		totalMatched,
		hits: hits.map((makeHit) => makeHit()),
	};
}
