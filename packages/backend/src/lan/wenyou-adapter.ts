import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	LanWenyouOverview,
	LanWenyouPendingRuling,
	LanWenyouWorldBrief,
	SourceContextWindow,
	WenyouWorkspaceOverview,
	WorldStateDocument,
} from "@percho/shared";
import type { PiBackend } from "../pi-backend";
import { normalizeVaultPath, resolveRealPathInsideWorkspace } from "../wenyou/vault-paths";
import type { LanWenyouProvider } from "./server";

/** 手机端只列最近活跃的有限世界数，避免一次总览把磁盘扫穿。 */
const MAX_WORLDS = 8;
/** 待裁定聚合上限（琥珀卡片区只展示最近若干条）。 */
const PENDING_RULING_LIMIT = 40;
/** 单篇定稿文档下发上限（手机端只读浏览，超长正文截断）。 */
const CANON_DOC_MAX_CHARS = 200_000;
/** 会话目录候选上限（历史目录全量 isCampaignWorkspace 探测成本过高）。 */
const CATALOG_CANDIDATE_LIMIT = 200;

/** canon 只下发定稿两册。 */
const CANON_PREFIXES = ["01-设定与国力实册/", "04-编年史与条约/"];

const ASSET_CONTENT_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".svg": "image/svg+xml",
};

export interface LanWenyouProviderOptions {
	backend: PiBackend;
	/** 额外世界根目录（如 ~/.wenyou-pro/worlds；其子目录逐个探测）。 */
	extraWorldRoots?: () => Promise<string[]>;
}

interface WorldEntry {
	/** 服务端内部保留的真实工作区绝对路径——绝不出现在任何 API 响应里。 */
	cwd: string;
	realCwd: string;
}

/**
 * 手机端文游工作台只读数据面适配器：
 * 世界索引 → 稳定短 worldKey（SHA-256 前 12 位）；对外只暴露脱敏后的目录基名。
 */
export function createLanWenyouProvider(options: LanWenyouProviderOptions): LanWenyouProvider {
	const worlds = new Map<string, WorldEntry>();
	let indexedAt = 0;

	async function refreshIndex(): Promise<void> {
		const candidates = await collectCandidateCwds(options);
		const next = new Map<string, WorldEntry>();
		for (const cwd of candidates) {
			try {
				if (!(await options.backend.wenyou.isCampaignWorkspace(cwd))) continue;
				const realCwd = await realpath(resolve(cwd));
				next.set(worldKeyOf(realCwd), { cwd, realCwd });
			} catch {
				// 目录已消失 / 无权限：跳过该候选，不影响其它世界
			}
		}
		worlds.clear();
		for (const [key, entry] of next) worlds.set(key, entry);
		indexedAt = Date.now();
	}

	async function ensureIndexed(force = false): Promise<void> {
		if (!force && worlds.size > 0 && Date.now() - indexedAt < 30_000) return;
		await refreshIndex();
	}

	async function worldOf(worldKey: string): Promise<WorldEntry | null> {
		await ensureIndexed();
		const known = worlds.get(worldKey);
		if (known) return known;
		// 冷启动 / 新开会话：强制刷新一次再判定
		await ensureIndexed(true);
		return worlds.get(worldKey) ?? null;
	}

	async function listWorlds(): Promise<LanWenyouWorldBrief[]> {
		await ensureIndexed(true);
		const keys = [...worlds.keys()].slice(0, MAX_WORLDS);
		const briefs = await Promise.all(
			keys.map(async (worldKey): Promise<LanWenyouWorldBrief | null> => {
				const entry = worlds.get(worldKey);
				if (!entry) return null;
				const overview = await safeOverview(options, entry);
				if (!overview) return null;
				const pendingRulings = await buildPendingRulings(options, entry, overview);
				return {
					worldKey,
					cwd: scrubText(basename(entry.cwd), entry),
					worldTitle: overview.worldTitle,
					...(overview.currentEra ? { currentEra: overview.currentEra } : {}),
					unreportedCount: overview.unreportedCount,
					pendingRulingCount: pendingRulings.filter((item) => item.status === "pending").length,
					briefingCount: overview.briefings.length,
					policyCount: overview.policies.length,
					mapCount: overview.maps.length,
				};
			}),
		);
		return briefs.filter((brief): brief is LanWenyouWorldBrief => brief !== null).map(scrubBrief);
	}

	async function getOverview(worldKey: string): Promise<LanWenyouOverview | null> {
		const entry = await worldOf(worldKey);
		if (!entry) return null;
		const overview = await safeOverview(options, entry);
		if (!overview) return null;
		const pendingRulings = await buildPendingRulings(options, entry, overview);
		const mapped: LanWenyouOverview = {
			worldKey,
			worldTitle: overview.worldTitle,
			worldId: overview.worldId,
			...(overview.currentEra ? { currentEra: overview.currentEra } : {}),
			totalEvidenceCount: overview.totalEvidenceCount,
			unreportedCount: overview.unreportedCount,
			cursors: overview.cursors.map((cursor) => ({
				groupId: cursor.groupId,
				groupName: cursor.groupName,
				role: cursor.role,
				totalIngested: cursor.totalIngested,
				unreportedCount: cursor.unreportedCount,
			})),
			pendingRulings,
			briefings: overview.briefings.map((briefing) => ({
				id: briefing.id,
				title: briefing.title,
				turnLabel: briefing.turnLabel,
				createdAt: briefing.createdAt,
				headline: briefing.headline,
				progressItems: briefing.progressItems.map((item) => ({
					title: item.title,
					detail: item.detail,
					status: item.status,
					sourceRefs: item.sourceRefs,
				})),
				diplomacySummary: briefing.diplomacySummary,
				intelChecks: briefing.intelChecks.map((check) => ({
					claim: check.claim,
					reliability: check.reliability,
					verdict: check.verdict,
					sourceRefs: check.sourceRefs,
				})),
				strategicJudgment: briefing.strategicJudgment,
			})),
			rollingLedger: overview.rollingLedger.map((entryItem) => ({
				id: entryItem.id,
				category: entryItem.category,
				tag: entryItem.tag,
				...(entryItem.faction ? { faction: entryItem.faction } : {}),
				summary: entryItem.summary,
				updatedAt: entryItem.updatedAt,
				sourceRefs: entryItem.sourceRefs,
			})),
			policies: overview.policies.map((policy) => ({
				id: policy.id,
				serialNo: policy.serialNo,
				title: policy.title,
				...(policy.actor ? { actor: policy.actor } : {}),
				...(policy.turnLabel ? { turnLabel: policy.turnLabel } : {}),
				createdAt: policy.createdAt,
				content: policy.content,
			})),
			canonDocs: overview.canonDocs.map((doc) => ({
				relPath: doc.relPath,
				title: doc.title,
				kind: doc.kind,
				...(doc.excerpt ? { excerpt: doc.excerpt } : {}),
			})),
			maps: overview.maps.map((map) => ({
				id: map.id,
				name: map.name,
				relPath: map.relPath,
				...(map.yearLabel ? { yearLabel: map.yearLabel } : {}),
				...(map.theater ? { theater: map.theater } : {}),
				mobileUrl: mobileAssetUrl(worldKey, map.relPath),
			})),
			...(overview.worldState ? { worldState: mapWorldState(overview.worldState) } : {}),
		};
		return scrubOverview(mapped, entry);
	}

	async function readCanonDoc(
		worldKey: string,
		relPath: string,
	): Promise<{ relPath: string; content: string } | null> {
		const entry = await worldOf(worldKey);
		if (!entry) return null;
		const normalized = normalizeVaultPath(relPath);
		if (!isAllowedCanonRelPath(normalized)) return null;
		try {
			const doc = await options.backend.wenyou.readCanonDoc(entry.cwd, normalized);
			return {
				relPath: doc.relPath,
				content: scrubText(doc.content.slice(0, CANON_DOC_MAX_CHARS), entry),
			};
		} catch {
			return null;
		}
	}

	async function lookupSource(
		worldKey: string,
		sourceId: string,
		window?: number,
	): Promise<SourceContextWindow | null> {
		const entry = await worldOf(worldKey);
		if (!entry) return null;
		try {
			const context = await options.backend.wenyou.lookupSource(entry.cwd, sourceId, window);
			if (!context) return null;
			return {
				...context,
				groupName: scrubText(context.groupName, entry),
				messages: context.messages.map((message) => ({
					...message,
					text: scrubText(message.text, entry),
					sender: scrubText(message.sender, entry),
					groupName: scrubText(message.groupName, entry),
				})),
			};
		} catch {
			return null;
		}
	}

	async function resolveMapAsset(
		worldKey: string,
		relPath: string,
	): Promise<{ absPath: string; contentType: string } | null> {
		const entry = await worldOf(worldKey);
		if (!entry) return null;
		const normalized = normalizeVaultPath(relPath);
		if (!normalized || hasForbiddenSegment(normalized)) return null;
		const contentType = ASSET_CONTENT_TYPES[extname(normalized).toLowerCase()];
		if (!contentType) return null;
		let realTarget: string;
		try {
			realTarget = await resolveRealPathInsideWorkspace(entry.cwd, normalized);
		} catch {
			return null;
		}
		// 二次校验：realpath 之后仍须落在真实工作区内（符号链接目录逃逸）
		const realRoot = await realpath(resolve(entry.cwd));
		const realRel = relative(realRoot, realTarget);
		if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;
		if (hasForbiddenSegment(normalizeVaultPath(realRel))) return null;
		if (!ASSET_CONTENT_TYPES[extname(realTarget).toLowerCase()]) return null;
		try {
			const info = await stat(realTarget);
			if (!info.isFile()) return null;
		} catch {
			return null;
		}
		return { absPath: realTarget, contentType };
	}

	return { listWorlds, getOverview, readCanonDoc, lookupSource, resolveMapAsset };
}

/** 稳定短 worldKey：SHA-256 前 12 位 hex（对外不暴露本机路径/用户名）。 */
export function worldKeyOf(realCwd: string): string {
	return createHash("sha256").update(realCwd).digest("hex").slice(0, 12);
}

function isAllowedCanonRelPath(relPath: string): boolean {
	if (hasForbiddenSegment(relPath)) return false;
	if (extname(relPath).toLowerCase() !== ".md") return false;
	return CANON_PREFIXES.some((prefix) => relPath.startsWith(prefix) && relPath.length > prefix.length);
}

function hasForbiddenSegment(relPath: string): boolean {
	const normalized = normalizeVaultPath(relPath);
	if (!normalized) return true;
	return normalized.split("/").some((segment) => {
		const lower = segment.toLowerCase();
		return lower === ".." || lower === "private" || lower === ".wenyou";
	});
}

function mobileAssetUrl(worldKey: string, relPath: string): string {
	return `/api/wenyou/asset?world=${encodeURIComponent(worldKey)}&path=${encodeURIComponent(relPath)}`;
}

async function collectCandidateCwds(options: LanWenyouProviderOptions): Promise<string[]> {
	const found = new Set<string>();
	try {
		for (const session of options.backend.getLoadedSessions()) {
			if (session.meta.cwd) found.add(session.meta.cwd);
		}
	} catch {
		// 会话注册表不可用：继续用目录候选
	}
	try {
		const page = await options.backend.querySessionCatalog({
			archived: false,
			sort: "modified",
			limit: CATALOG_CANDIDATE_LIMIT,
		});
		for (const session of page.sessions) if (session.cwd) found.add(session.cwd);
	} catch {
		// 目录不可用（首次启动 / 磁盘错误）：退回活跃会话 + 默认世界根
	}
	let roots: string[] = [];
	try {
		roots = (await options.extraWorldRoots?.()) ?? [];
	} catch {
		roots = [];
	}
	for (const root of roots) {
		try {
			const entries = await readdir(root, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
				found.add(join(root, entry.name));
			}
		} catch {
			// 默认世界根不存在：忽略
		}
	}
	return [...found];
}

async function safeOverview(
	options: LanWenyouProviderOptions,
	entry: WorldEntry,
): Promise<WenyouWorkspaceOverview | null> {
	try {
		return await options.backend.wenyou.getOverview(entry.cwd);
	} catch {
		return null;
	}
}

/** 待裁定聚合：若 overview 已提供统一真相源 pendingRulings 则直接使用（避免与旧规则重复或让已裁定项复活）。 */
async function buildPendingRulings(
	_options: LanWenyouProviderOptions,
	entry: WorldEntry,
	overview: WenyouWorkspaceOverview,
): Promise<LanWenyouPendingRuling[]> {
	const rulings: LanWenyouPendingRuling[] = [];
	const seen = new Set<string>();
	const push = (item: LanWenyouPendingRuling) => {
		if (seen.has(item.id) || rulings.length >= PENDING_RULING_LIMIT) return;
		seen.add(item.id);
		rulings.push(item);
	};
	const merged = (overview as WenyouWorkspaceOverview & { pendingRulings?: LanWenyouPendingRuling[] })
		.pendingRulings;
	if (Array.isArray(merged)) {
		for (const item of merged) {
			if (!item || typeof item.id !== "string" || typeof item.title !== "string") continue;
			push({
				id: item.id,
				originLabel: typeof item.originLabel === "string" ? item.originLabel : "待裁定",
				title: item.title,
				detail: typeof item.detail === "string" ? item.detail : "",
				...(typeof item.faction === "string" ? { faction: item.faction } : {}),
				...(typeof item.turnLabel === "string" ? { turnLabel: item.turnLabel } : {}),
				sourceRefs: Array.isArray(item.sourceRefs) ? item.sourceRefs.filter((ref) => typeof ref === "string") : [],
				createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
				status: item.status === "resolved" || item.status === "dismissed" ? item.status : "pending",
				...(typeof item.resolutionNote === "string" ? { resolutionNote: item.resolutionNote } : {}),
			});
		}
		return rulings;
	}
	for (const item of await readPendingRulingFile(entry)) push(item);
	for (const briefing of overview.briefings) {
		briefing.progressItems.forEach((item, index) => {
			if (item.status !== "pending_roll" && item.status !== "blocked") return;
			push({
				id: `briefing:${briefing.id}:${index}`,
				originLabel: `局势书 ${briefing.title}`,
				title: item.title,
				detail: item.detail,
				turnLabel: briefing.turnLabel,
				sourceRefs: item.sourceRefs,
				createdAt: briefing.createdAt,
				status: "pending",
			});
		});
	}
	for (const ledger of overview.rollingLedger) {
		const isDraft = ledger.category === "unconfirmed_draft" || ledger.tag.includes("未定案草案");
		if (!isDraft) continue;
		push({
			id: `ledger:${ledger.id}`,
			originLabel: "L1 台账（未定案草案）",
			title: ledger.summary.slice(0, 60),
			detail: ledger.summary,
			...(ledger.faction ? { faction: ledger.faction } : {}),
			sourceRefs: ledger.sourceRefs,
			createdAt: ledger.updatedAt,
			status: "pending",
		});
	}
	return rulings;
}

/** 只读读取 02-局势简报与台账/pending-rulings.json（不存在/坏格式一律忽略）。 */
async function readPendingRulingFile(entry: WorldEntry): Promise<LanWenyouPendingRuling[]> {
	const file = join(entry.cwd, "02-局势简报与台账", "pending-rulings.json");
	try {
		const raw = await readFile(file, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: Array.isArray((parsed as { rulings?: unknown }).rulings)
				? ((parsed as { rulings: unknown[] }).rulings as unknown[])
				: [];
		const out: LanWenyouPendingRuling[] = [];
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const record = item as Record<string, unknown>;
			const id = typeof record.id === "string" ? record.id : null;
			const title = typeof record.title === "string" ? record.title : null;
			if (!id || !title) continue;
			const status = record.status;
			out.push({
				id,
				originLabel: typeof record.originLabel === "string" ? record.originLabel : "待裁定",
				title,
				detail: typeof record.detail === "string" ? record.detail : "",
				...(typeof record.faction === "string" ? { faction: record.faction } : {}),
				...(typeof record.turnLabel === "string" ? { turnLabel: record.turnLabel } : {}),
				sourceRefs: Array.isArray(record.sourceRefs)
					? record.sourceRefs.filter((ref): ref is string => typeof ref === "string")
					: [],
				createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
				status: status === "resolved" || status === "dismissed" ? status : "pending",
				...(typeof record.resolutionNote === "string" ? { resolutionNote: record.resolutionNote } : {}),
			});
		}
		return out;
	} catch {
		return [];
	}
}

/** 世界真相源投影：clock 刻意过滤 visibility=secret 的暗线时钟。 */
function mapWorldState(state: WorldStateDocument): NonNullable<LanWenyouOverview["worldState"]> {
	return {
		currentEra: state.calendar.currentEra,
		currentTurn: state.calendar.currentTurn,
		clocks: state.clocks
			.filter((clock) => clock.visibility !== "secret")
			.map((clock) => ({
				id: clock.id,
				title: clock.title,
				current: clock.current,
				max: clock.max,
				...(clock.note ? { note: clock.note } : {}),
			})),
		entities: Object.entries(state.entities).map(([id, entity]) => ({
			id: entity.id || id,
			kind: entity.kind,
			name: entity.name,
			...(entity.status ? { status: entity.status } : {}),
			metrics: Object.entries(entity.metrics).map(([key, metric]) => ({
				key,
				label: metric.label ?? key,
				value: metric.value,
				...(metric.unit ? { unit: metric.unit } : {}),
			})),
		})),
	};
}

const ABSOLUTE_PATH_PATTERNS: RegExp[] = [
	/[A-Za-z]:[\\/][^\s"'<>|]*/g,
	/\/(?:Users|home|root|var|tmp|private|Volumes|mnt|opt|srv)(?:\/[^\s"'<>|]*)?/g,
];

/** 单串脱敏：先替换世界根目录，再抹掉家目录与任何残留绝对路径。 */
function scrubText(text: string, entry: WorldEntry): string {
	if (!text) return text;
	let out = text;
	const roots = [entry.realCwd, entry.cwd].sort((left, right) => right.length - left.length);
	for (const root of roots) {
		if (!root) continue;
		out = out.split(root).join("［世界目录］");
		out = out.split(root.replace(/\\/g, "/")).join("［世界目录］");
		out = out.split(root.replace(/\//g, "\\")).join("［世界目录］");
	}
	const home = homedir();
	if (home) {
		out = out.split(home).join("~");
		out = out.split(home.replace(/\\/g, "/")).join("~");
		out = out.split(home.replace(/\//g, "\\")).join("~");
	}
	for (const pattern of ABSOLUTE_PATH_PATTERNS) out = out.replace(pattern, "…");
	return out;
}

function scrubBrief(brief: LanWenyouWorldBrief): LanWenyouWorldBrief {
	const entry: WorldEntry = { cwd: "", realCwd: "" };
	return {
		...brief,
		cwd: scrubText(brief.cwd, entry),
		worldTitle: scrubText(brief.worldTitle, entry),
		...(brief.currentEra ? { currentEra: scrubText(brief.currentEra, entry) } : {}),
	};
}

/** 深度脱敏：所有字符串字段过 scrubText，数组/对象递归。 */
function scrubDeep<T>(value: T, entry: WorldEntry): T {
	if (typeof value === "string") return scrubText(value, entry) as unknown as T;
	if (Array.isArray(value)) return value.map((item) => scrubDeep(item, entry)) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			out[key] = scrubDeep(item, entry);
		}
		return out as unknown as T;
	}
	return value;
}

function scrubOverview(overview: LanWenyouOverview, entry: WorldEntry): LanWenyouOverview {
	const scrubbed = scrubDeep(overview, entry);
	// mobileUrl 是相对路径 + 编码查询，重新拼装确保不被脱敏改写
	return {
		...scrubbed,
		maps: scrubbed.maps.map((map, index) => ({
			...map,
			mobileUrl: mobileAssetUrl(overview.worldKey, overview.maps[index]?.relPath ?? map.relPath),
		})),
	};
}
