import { randomUUID } from "node:crypto";
import { type Dirent, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { type SessionInfo, SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	EvidenceMessageRecord,
	GroupRole,
	RollingLedgerEntry,
	SituationBriefing,
	WenyouBulletinAnchor,
	WenyouGlobalSearchResult,
	WenyouLocalGroupStat,
	WenyouLocalWorldStats,
	WenyouSearchHit,
	WenyouSearchScope,
	WenyouSpeakerStat,
} from "@percho/shared";
import {
	detectSenderRoles,
	hasDiceNameHint,
	hasGmNameHint,
	isNoiseMessage,
	isPureMediaOrSystemNoise,
} from "./chat-digest";
import {
	cursorsJsonPath,
	evidenceJsonlPath,
	inferGroupMeta,
	loadCursors,
	loadEvidenceRecords,
	matchesDateBound,
	normalizeDateBound,
	normalizeEvidenceTimestamp,
	pullQqGroupsIncremental,
} from "./qq-ingest";
import {
	isPrivateVaultPath,
	isRawChatPath,
	normalizeVaultPath,
	parseMarkdownWithFrontmatter,
	resolveRealPathInsideWorkspace,
} from "./vault-paths";

const LOCAL_INDEX_CACHE_VERSION = 1;
const MAX_TOP_SPEAKERS = 15;
const MAX_TOP_BULLETINS = 20;
const DEFAULT_GLOBAL_SEARCH_LIMIT = 60;
const MAX_GLOBAL_SEARCH_LIMIT = 200;
const MAX_SESSIONS_TO_SCAN = 50;
const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SESSION_LINES_PER_FILE = 4_000;
const MAX_SESSION_LINE_CHARS = 200_000;
const MAX_MARKDOWN_FILE_BYTES = 2 * 1024 * 1024;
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

async function readBoundarySample(filePath: string, size: number): Promise<string> {
	if (size <= 0) return "";
	let fh: Awaited<ReturnType<typeof open>> | null = null;
	try {
		fh = await open(filePath, "r");
		const sampleLen = Math.min(64, size);
		const headBuf = Buffer.alloc(sampleLen);
		await fh.read(headBuf, 0, sampleLen, 0);
		if (size <= 64) {
			return headBuf.toString("hex");
		}
		const tailBuf = Buffer.alloc(sampleLen);
		await fh.read(tailBuf, 0, sampleLen, size - sampleLen);
		return `${headBuf.toString("hex")}:${tailBuf.toString("hex")}`;
	} catch {
		return "";
	} finally {
		await fh?.close().catch(() => undefined);
	}
}

async function computeEvidenceCacheFingerprint(cwd: string): Promise<string> {
	const evFile = evidenceJsonlPath(cwd);
	const curFile = cursorsJsonPath(cwd);
	const [evStat, curStat] = await Promise.all([
		existsSync(evFile) ? stat(evFile).catch(() => null) : Promise.resolve(null),
		existsSync(curFile) ? stat(curFile).catch(() => null) : Promise.resolve(null),
	]);
	const evSample = evStat ? await readBoundarySample(evFile, evStat.size) : "";
	return [
		evStat ? `${evStat.size}:${Math.trunc(evStat.mtimeMs)}:${evSample}` : "no-ev",
		curStat ? `${curStat.size}:${Math.trunc(curStat.mtimeMs)}` : "no-cur",
	].join("|");
}

async function collectOfflineFilesNeedingIngest(cwd: string): Promise<boolean> {
	const collectDir = join(cwd, "00-群聊收集");
	if (!existsSync(collectDir)) return false;

	const cursors = await loadCursors(cwd);
	const knownFiles = new Set<string>();
	for (const cur of Object.values(cursors)) {
		for (const f of cur.sourceFiles ?? []) knownFiles.add(f);
	}
	const curFile = cursorsJsonPath(cwd);
	const curMtimeMs = existsSync(curFile) ? (await stat(curFile).catch(() => null))?.mtimeMs ?? 0 : 0;

	async function scanDir(dir: string, relPrefix = ""): Promise<boolean> {
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			const abs = join(dir, entry.name);
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (await scanDir(abs, rel)) return true;
			} else if (entry.isFile()) {
				const ext = extname(entry.name).toLowerCase();
				if (ext !== ".txt" && ext !== ".json" && ext !== ".jsonl") continue;
				const tag = `00-群聊收集/${rel}`;
				if (!knownFiles.has(tag)) return true;
				const st = await stat(abs).catch(() => null);
				if (st && st.mtimeMs > curMtimeMs + 1) return true;
			}
		}
		return false;
	}

	return scanDir(collectDir);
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
	if (await collectOfflineFilesNeedingIngest(cwd)) {
		await pullQqGroupsIncremental(cwd);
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

	const [allRecords, cursors] = await Promise.all([loadEvidenceRecords(cwd), loadCursors(cwd)]);
	const sinceNorm = normalizeDateBound(options?.since, "since");
	const untilNorm = normalizeDateBound(options?.until, "until");

	const records = allRecords.filter((rec) => {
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
		(a, b) => b.meaningfulCount - a.meaningfulCount || b.totalCount - a.totalCount || a.groupId.localeCompare(b.groupId),
	);

	const topSpeakers: WenyouSpeakerStat[] = [...speakerStatsMap.values()]
		.map((sp): WenyouSpeakerStat => {
			const roleHint: "gm_candidate" | "dice_candidate" | undefined = diceSenders.has(sp.sender) || hasDiceNameHint(sp.sender)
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
		.sort((a, b) => b.totalChars - a.totalChars || b.messageCount - a.messageCount || a.sender.localeCompare(b.sender))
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

const SKIPPED_WALK_DIRS = new Set(["private", ".wenyou", ".git", "node_modules"]);

async function walkMarkdownFiles(root: string, relDir: string): Promise<string[]> {
	const dir = join(root, relDir);
	if (!existsSync(dir)) return [];
	try {
		const dirLstat = await lstat(dir);
		if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) return [];
	} catch {
		return [];
	}
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink()) continue;
		const rel = `${relDir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (SKIPPED_WALK_DIRS.has(entry.name.toLowerCase())) continue;
			out.push(...(await walkMarkdownFiles(root, rel)));
		} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
			if (isPrivateVaultPath(rel)) continue;
			out.push(rel);
		}
	}
	return out;
}

async function readSafeWorkspaceMarkdown(
	cwd: string,
	realRoot: string,
	relPath: string,
): Promise<{ raw: string; mtimeMs: number } | null> {
	if (isPrivateVaultPath(relPath) || isRawChatPath(relPath)) return null;
	let realTarget: string;
	try {
		realTarget = await resolveRealPathInsideWorkspace(cwd, relPath);
	} catch {
		return null;
	}
	const realRel = normalizeVaultPath(relative(realRoot, realTarget));
	if (isPrivateVaultPath(realRel) || isRawChatPath(realRel)) return null;
	try {
		const st = await stat(realTarget);
		if (!st.isFile() || st.size > MAX_MARKDOWN_FILE_BYTES) return null;
		const raw = await readFile(realTarget, "utf8");
		return { raw, mtimeMs: st.mtimeMs };
	} catch {
		return null;
	}
}

async function readSessionFileBounded(filePath: string, maxBytes = MAX_SESSION_FILE_BYTES): Promise<string> {
	const st = await stat(filePath);
	if (!st.isFile() || st.size <= 0) return "";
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
		return firstNewline >= 0 ? tailText.slice(firstNewline + 1) : "";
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

function parseVisibleSessionMessages(rawJsonl: string): {
	sessionName?: string;
	messages: Array<{ role: string; text: string; timestamp?: string }>;
} {
	let sessionName: string | undefined;
	const messages: Array<{ role: string; text: string; timestamp?: string }> = [];

	const allLines = rawJsonl.split(/\r?\n/);
	const startLine = allLines.length > MAX_SESSION_LINES_PER_FILE ? allLines.length - MAX_SESSION_LINES_PER_FILE : 0;

	// 若因行数上限跳过头部，先快速扫描头部几行提取早期 session_info 名称
	if (startLine > 0) {
		const headLimit = Math.min(startLine, 32);
		for (let i = 0; i < headLimit; i += 1) {
			const trimmed = allLines[i]?.trim();
			if (!trimmed || !trimmed.includes('"session_info"') || trimmed.length > MAX_SESSION_LINE_CHARS) continue;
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

	for (let i = startLine; i < allLines.length; i += 1) {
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
			const ts = typeof entry.timestamp === "string" ? normalizeEvidenceTimestamp(entry.timestamp) : undefined;
			messages.push({ role: "custom", text, ...(ts ? { timestamp: ts } : {}) });
			continue;
		}

		if (entry.type === "message") {
			const msg = entry.message as Record<string, unknown> | undefined;
			if (!msg || typeof msg !== "object") continue;
			if (msg.display === false) continue;
			const role = typeof msg.role === "string" ? msg.role : "";
			if (role !== "user" && role !== "assistant") continue;
			const text = extractVisibleMessageText(msg.content).trim();
			if (!text) continue;
			const rawTs =
				typeof msg.timestamp === "number" || typeof msg.timestamp === "string"
					? msg.timestamp
					: typeof entry.timestamp === "string"
						? entry.timestamp
						: undefined;
			const ts = rawTs !== undefined ? normalizeEvidenceTimestamp(rawTs) : undefined;
			messages.push({ role, text, ...(ts ? { timestamp: ts } : {}) });
		}
	}

	return { sessionName, messages };
}

export interface GlobalSearchOptions {
	query: string;
	scope?: WenyouSearchScope;
	since?: string;
	until?: string;
	excludeNoise?: boolean;
	limit?: number;
	/** 可选依赖注入：用于单元测试模拟历史会话列表，默认调用 SessionManager.list(cwd) */
	listSessions?: (cwd: string) => Promise<SessionInfo[]>;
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
	const limit = Math.max(1, Math.min(MAX_GLOBAL_SEARCH_LIMIT, Math.floor(options.limit ?? DEFAULT_GLOBAL_SEARCH_LIMIT)));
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

	const evidenceHits: WenyouSearchHit[] = [];
	const briefingHits: WenyouSearchHit[] = [];
	const ledgerHits: WenyouSearchHit[] = [];
	const canonHits: WenyouSearchHit[] = [];
	const policyHits: WenyouSearchHit[] = [];
	const sessionHits: WenyouSearchHit[] = [];

	// 1. evidence
	if (scope === "all" || scope === "evidence") {
		const records = await loadEvidenceRecords(cwd);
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
			evidenceHits.push({
				id: `evidence:${rec.sourceId}`,
				category: "evidence",
				title: rec.sender,
				subtitle: rec.groupName || rec.groupId,
				snippet: buildSnippet(rec.text, terms),
				...(rec.timestamp ? { timestamp: rec.timestamp } : {}),
				sourceId: rec.sourceId,
			});
		}
	}

	// 2. briefing_ledger
	if (scope === "all" || scope === "briefing_ledger") {
		const briefingsDir = join(cwd, "02-局势简报与台账", "briefings");
		if (existsSync(briefingsDir)) {
			try {
				const entries = await readdir(briefingsDir, { withFileTypes: true });
				const briefings: SituationBriefing[] = [];
				for (const entry of entries) {
					if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
					try {
						const parsed = JSON.parse(await readFile(join(briefingsDir, entry.name), "utf8")) as Partial<SituationBriefing>;
						if (typeof parsed.id === "string" && typeof parsed.headline === "string") {
							briefings.push({
								id: parsed.id,
								title: typeof parsed.title === "string" ? parsed.title : parsed.id,
								turnLabel: typeof parsed.turnLabel === "string" ? parsed.turnLabel : "",
								createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
								headline: parsed.headline,
								progressItems: Array.isArray(parsed.progressItems) ? parsed.progressItems : [],
								diplomacySummary: typeof parsed.diplomacySummary === "string" ? parsed.diplomacySummary : "",
								intelChecks: Array.isArray(parsed.intelChecks) ? parsed.intelChecks : [],
								strategicJudgment: typeof parsed.strategicJudgment === "string" ? parsed.strategicJudgment : "",
								coveredSourceIds: Array.isArray(parsed.coveredSourceIds) ? parsed.coveredSourceIds : [],
								markdownPath: typeof parsed.markdownPath === "string" ? parsed.markdownPath : "",
								jsonPath:
									typeof parsed.jsonPath === "string"
										? parsed.jsonPath
										: `02-局势简报与台账/briefings/${entry.name}`,
							});
						}
					} catch {
						// skip invalid briefing json
					}
				}
				briefings.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "") || b.id.localeCompare(a.id));
				for (const b of briefings) {
					if (!matchesOptionalDate(b.createdAt)) continue;
					const progressText = b.progressItems.map((p) => `${p.title ?? ""} ${p.detail ?? ""}`).join("\n");
					const intelText = b.intelChecks.map((c) => `${c.claim ?? ""} ${c.verdict ?? ""}`).join("\n");
					const fullBody = [
						b.headline,
						b.diplomacySummary,
						b.strategicJudgment,
						progressText,
						intelText,
					]
						.filter(Boolean)
						.join("\n");
					const hay = `${b.title}\n${b.turnLabel}\n${b.id}\n${fullBody}`.toLowerCase();
					if (!matchesAllTerms(hay, terms)) continue;
					briefingHits.push({
						id: `briefing:${b.id}`,
						category: "briefing",
						title: b.title,
						subtitle: b.turnLabel || b.id,
						snippet: buildSnippet(fullBody || b.title, terms),
						...(b.createdAt ? { timestamp: normalizeEvidenceTimestamp(b.createdAt) || b.createdAt } : {}),
						relPath: b.markdownPath || b.jsonPath,
						artifactId: b.id,
					});
				}
			} catch {
				// ignore unreadable briefings dir
			}
		}

		const ledgerFile = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		if (existsSync(ledgerFile)) {
			try {
				const raw = JSON.parse(await readFile(ledgerFile, "utf8")) as
					| { entries?: unknown[] }
					| unknown[];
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
					ledgerHits.push({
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
					});
				}
			} catch {
				// ignore invalid ledger json
			}
		}
	}

	// 3. canon_policy
	if (scope === "all" || scope === "canon_policy") {
		let realRoot = resolve(cwd);
		try {
			realRoot = await realpath(realRoot);
		} catch {
			// fall back to resolved cwd
		}

		const canonRoots: Array<{ dir: string; label: string }> = [
			{ dir: "01-设定与国力实册", label: "设定与国力实册" },
			{ dir: "04-编年史与条约", label: "编年史与条约" },
		];
		for (const { dir, label } of canonRoots) {
			const files = await walkMarkdownFiles(cwd, dir);
			for (const rel of files) {
				const loaded = await readSafeWorkspaceMarkdown(cwd, realRoot, rel);
				if (!loaded) continue;
				const { data, body } = parseMarkdownWithFrontmatter(loaded.raw);
				const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
				const title = typeof data.title === "string" ? data.title : heading || basename(rel, ".md");
				const hay = `${title}\n${rel}\n${body}`.toLowerCase();
				if (!matchesAllTerms(hay, terms)) continue;
				const ts = normalizeEvidenceTimestamp(loaded.mtimeMs);
				canonHits.push({
					id: `canon:${rel}`,
					category: "canon",
					title,
					subtitle: label,
					snippet: buildSnippet(body || title, terms),
					...(ts ? { timestamp: ts } : {}),
					relPath: rel,
				});
			}
		}

		const policyFiles = await walkMarkdownFiles(cwd, "03-国策与文书");
		for (const rel of policyFiles) {
			const loaded = await readSafeWorkspaceMarkdown(cwd, realRoot, rel);
			if (!loaded) continue;
			const { data, body } = parseMarkdownWithFrontmatter(loaded.raw);
			const stem = basename(rel, ".md");
			const createdAt =
				typeof data.createdAt === "string" ? data.createdAt : new Date(loaded.mtimeMs).toISOString();
			if (!matchesOptionalDate(createdAt)) continue;
			const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
			const title = typeof data.title === "string" ? data.title : heading || stem;
			const actor = typeof data.actor === "string" ? data.actor : "";
			const turnLabel = typeof data.turnLabel === "string" ? data.turnLabel : "";
			const serialNo = typeof data.serialNo === "string" ? data.serialNo : "";
			const hay = `${title}\n${actor}\n${turnLabel}\n${rel}\n${body}`.toLowerCase();
			if (!matchesAllTerms(hay, terms)) continue;
			const artifactId = typeof data.id === "string" ? data.id : stem;
			policyHits.push({
				id: `policy:${artifactId}`,
				category: "policy",
				title,
				subtitle: [serialNo ? `#${serialNo}` : "", actor, turnLabel].filter(Boolean).join(" · ") || "国策与文书",
				snippet: buildSnippet(body || title, terms),
				...(createdAt ? { timestamp: normalizeEvidenceTimestamp(createdAt) || createdAt } : {}),
				relPath: rel,
				artifactId,
			});
		}
	}

	// 4. sessions
	if (scope === "all" || scope === "sessions") {
		let sessions: SessionInfo[] = [];
		try {
			const listFn = options.listSessions ?? ((dir: string) => SessionManager.list(dir));
			sessions = await listFn(cwd);
		} catch {
			sessions = [];
		}

		// 二次核验归一化工作区路径，防止 SDK 路径 `-` 编码碰撞混入其他目录会话，并限制最多扫描前 50 个最近会话
		const allowedWorkspaceDirs = new Set<string>([normalizeDirForCompare(cwd)]);
		try {
			allowedWorkspaceDirs.add(normalizeDirForCompare(await realpath(resolve(cwd))));
		} catch {
			// ignore
		}
		const ownSessions = sessions
			.filter((info) => {
				if (!info?.cwd || !info.cwd.trim()) return false;
				return allowedWorkspaceDirs.has(normalizeDirForCompare(info.cwd));
			})
			.sort((a, b) => (b.modified?.getTime?.() ?? 0) - (a.modified?.getTime?.() ?? 0))
			.slice(0, MAX_SESSIONS_TO_SCAN);

		for (const info of ownSessions) {
			if (!info?.path || !existsSync(info.path)) continue;
			try {
				const rawJsonl = await readSessionFileBounded(info.path);
				if (!rawJsonl) continue;
				const parsed = parseVisibleSessionMessages(rawJsonl);
				const title =
					parsed.sessionName ||
					info.name?.trim() ||
					(info.firstMessage?.trim().replace(/\s+/g, " ").slice(0, 48) || info.id);
				const modTs = info.modified ? normalizeEvidenceTimestamp(info.modified.getTime()) : undefined;

				let matchedSnippet = "";
				let matchedTs = modTs;
				let matched = false;

				// 先检查会话标题直接命中
				if (matchesAllTerms(title.toLowerCase(), terms) && matchesOptionalDate(modTs)) {
					matched = true;
					const latestMsg = parsed.messages[parsed.messages.length - 1];
					matchedSnippet = buildSnippet(latestMsg?.text || title, terms);
					matchedTs = latestMsg?.timestamp || modTs;
				}

				// 优先从最新可见用户/助手消息向前查找精确命中片段
				for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
					const m = parsed.messages[i]!;
					if (!matchesOptionalDate(m.timestamp || modTs)) continue;
					if (matchesAllTerms(`${title}\n${m.text}`.toLowerCase(), terms)) {
						matched = true;
						matchedSnippet = buildSnippet(m.text, terms);
						matchedTs = m.timestamp || modTs;
						break;
					}
				}

				// 多关键词跨条对话兜底匹配（仅在标题+单条未命中但整场对话可见正文包含全部关键词时）
				if (!matched && terms.length > 1 && parsed.messages.length > 0) {
					const visibleInRange = parsed.messages.filter((m) => matchesOptionalDate(m.timestamp || modTs));
					if (visibleInRange.length > 0) {
						const combined = `${title}\n${visibleInRange.map((m) => m.text).join("\n")}`;
						if (matchesAllTerms(combined.toLowerCase(), terms)) {
							matched = true;
							const hitMsg =
								[...visibleInRange].reverse().find((m) => terms.some((t) => m.text.toLowerCase().includes(t))) ??
								visibleInRange[visibleInRange.length - 1]!;
							matchedSnippet = buildSnippet(hitMsg.text, terms);
							matchedTs = hitMsg.timestamp || modTs;
						}
					}
				}

				if (!matched) continue;
				sessionHits.push({
					id: `session:${info.id}`,
					category: "session",
					title,
					subtitle: "历史会话",
					snippet: matchedSnippet || title,
					...(matchedTs ? { timestamp: matchedTs } : {}),
					sessionId: info.id,
					sessionFile: info.path,
				});
			} catch {
				// skip unreadable session jsonl
			}
		}
	}

	const totalMatched =
		evidenceHits.length +
		briefingHits.length +
		ledgerHits.length +
		canonHits.length +
		policyHits.length +
		sessionHits.length;

	let hits: WenyouSearchHit[];
	if (scope === "all") {
		// 全景模式均衡配额：避免高频群聊把简报/台账/设定/国策/历史会话挤出前 limit 条
		const structuredBuckets = [briefingHits, ledgerHits, canonHits, policyHits, sessionHits];
		const selected: WenyouSearchHit[] = [];
		const leftovers: WenyouSearchHit[] = [];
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
			selected.push(...evidenceHits.slice(remainingForEvidence, remainingForEvidence + (limit - selected.length)));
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
		hits,
	};
}
