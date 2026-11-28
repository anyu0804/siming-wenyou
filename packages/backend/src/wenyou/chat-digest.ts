import type {
	EvidenceMessageRecord,
	GroupRole,
	WenyouDigestGroupWatermark,
	WenyouDigestPreview,
} from "@percho/shared";
import { inferGroupMeta, matchesDateBound, normalizeDateBound, normalizeEvidenceTimestamp } from "./qq-ingest";

export const DEFAULT_LIGHT_DIGEST_MAX_CHARS = 15_000;
export const DEFAULT_HEAVY_DIGEST_MAX_CHARS = 180_000;

const MERGE_WINDOW_SECONDS = 180;
const MERGE_UNPARSEABLE_MAX_CHARS = 800;
const LONG_POST_TRUNCATE_THRESHOLD = 4_000;
const LONG_POST_HEAD_CHARS = 3_500;
const LONG_POST_TAIL_CHARS = 500;
const HEAVY_LONG_POST_TRUNCATE_THRESHOLD = 12_000;
const HEAVY_LONG_POST_HEAD_CHARS = 9_500;
const HEAVY_LONG_POST_TAIL_CHARS = 1_500;

const CJK_CHAR_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g;

/** 按两套主流分词口径估算字符流 Token 数（DeepSeek/Qwen 中文友好口径 vs OpenAI/Claude 口径） */
export function estimateTokens(text: string): { ds: number; oai: number } {
	if (!text) return { ds: 0, oai: 0 };
	const cjkMatches = text.match(CJK_CHAR_RE);
	const cjkCount = cjkMatches ? cjkMatches.length : 0;
	const otherCount = Math.max(0, text.length - cjkCount);
	return {
		ds: Math.ceil(0.62 * cjkCount + 0.28 * otherCount),
		oai: Math.ceil(1.35 * cjkCount + 0.27 * otherCount),
	};
}

/** 将含完整日期的证据时间戳解析为 CST 秒级时间戳；纯时分秒、纯日期或空串返回 null */
export function parseRecordEpochSec(timestamp: string): number | null {
	const norm = normalizeEvidenceTimestamp(timestamp);
	if (!norm) return null;
	const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
	if (!m || !m[1] || !m[2] || !m[3] || !m[4] || !m[5] || !m[6]) return null;
	const sec =
		Math.floor(
			Date.UTC(
				Number(m[1]),
				Number(m[2]) - 1,
				Number(m[3]),
				Number(m[4]),
				Number(m[5]),
				Number(m[6]),
			) / 1000,
		) -
		8 * 3600;
	return Number.isFinite(sec) ? sec : null;
}

const DICE_SENDER_NAME_RE = /(?:骰|dice|\bbot\b|机器人|千寻|赵核|青铜龟|溯洄|海豹|木落)/i;
const GM_SENDER_NAME_RE = /(?:裁判|司历|主持|史官|天道|旁白|主脑|导游|(?<![a-z])(?:gm|kp|dm)(?![a-z]))/i;
const DICE_CONTENT_RE =
	/(?:(?:^|\s)[.。]r(?:d|\d|\s|$)|\b\d*d\d+\b|大成功|大失败|检定|暗骰|掷骰|投掷结果|困难成功|极难成功)/i;
const RULING_MARKER_RE =
	/(?:【(?:裁定|公告|世界事件|回合结算|战报结算|公报|条约|外交|战报|大事记)】|裁定如下|本回合结算|正式裁定)/;

export function hasDiceNameHint(sender: string): boolean {
	return DICE_SENDER_NAME_RE.test(sender);
}

export function hasGmNameHint(sender: string): boolean {
	return GM_SENDER_NAME_RE.test(sender);
}

export function detectSenderRoles(records: readonly EvidenceMessageRecord[]): {
	gmSenders: Set<string>;
	diceSenders: Set<string>;
} {
	const stats = new Map<
		string,
		{ total: number; diceHits: number; rulingHits: number; longPosts: number; totalChars: number }
	>();
	for (const rec of records) {
		const s = rec.sender;
		if (!s) continue;
		let entry = stats.get(s);
		if (!entry) {
			entry = { total: 0, diceHits: 0, rulingHits: 0, longPosts: 0, totalChars: 0 };
			stats.set(s, entry);
		}
		entry.total += 1;
		entry.totalChars += rec.text.length;
		if (rec.text.length >= 260) entry.longPosts += 1;
		if (DICE_CONTENT_RE.test(rec.text)) entry.diceHits += 1;
		if (RULING_MARKER_RE.test(rec.text)) entry.rulingHits += 1;
	}

	const gmSenders = new Set<string>();
	const diceSenders = new Set<string>();
	for (const [sender, st] of stats) {
		if (hasDiceNameHint(sender) || (st.diceHits >= 2 && st.diceHits / st.total >= 0.4)) {
			diceSenders.add(sender);
			continue;
		}
		if (hasGmNameHint(sender) || st.rulingHits >= 2 || (st.rulingHits >= 1 && st.longPosts >= 2)) {
			gmSenders.add(sender);
		}
	}
	return { gmSenders, diceSenders };
}

/** 纯媒体占位符与系统灰条判定（light 与 heavy 模式共同剔除） */
const PURE_MEDIA_TAG_RE =
	/^(?:\[(?:表情|动画表情|图片|语音|视频|分享|转发|戳一戳|窗口抖动|红包|转账|位置|名片|小程序|文件|合并转发|类型\d+)\](?:\s*(?:[^\s\n[\]]{1,80}\.(?:png|jpe?g|gif|webp|bmp|amr|mp4|silk|dat)|[a-f0-9_-]{8,64}|（空）|\(空\)))?\s*)+$/i;
const STICKER_WITH_SHORT_LABEL_RE = /^\[(?:表情|动画表情)\]\s*[^\s。！？!?，,;；]{1,12}$/;
const SYSTEM_GREY_PREFIX_RE = /^\[(?:系统消息|撤回|拍一拍)\]/;
const SYSTEM_GREY_BODY_RE =
	/(?:撤回了一条(?:成员)?消息|拍了拍|加入了本群|加入本群|退出本群|被移出本群|被(?:管理员)?禁言|被解除禁言|开启了全员禁言|关闭了全员禁言|修改了?群名|成为了新的管理员|邀请.{1,30}加入了?(?:本群|群聊))/;

export function isPureMediaOrSystemNoise(rawText: string): boolean {
	const trimmed = rawText.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
	if (!trimmed) return true;
	if (PURE_MEDIA_TAG_RE.test(trimmed)) return true;
	if (STICKER_WITH_SHORT_LABEL_RE.test(trimmed)) return true;
	if (SYSTEM_GREY_PREFIX_RE.test(trimmed)) return true;
	if (trimmed.length <= 80 && SYSTEM_GREY_BODY_RE.test(trimmed)) return true;
	return false;
}

/** 强制保留规则：含数字+单位/百分号、棋盘坐标、文游动作/裁定短词、骰娘检定 */
const NUMBER_WITH_UNIT_RE =
	/(?:\d+(?:\.\d+)?\s*(?:%|％|骑|步|卒|兵|军|师|旅|团|营|舰|船|艘|炮|门|石|担|贯|两|银|金|钱|万|千|百|亿|人|户|口|城|座|里|公里|km|米|天|日|月|年|回合|轮|点|级|阶|成|分|折|斤|吨|辆|匹|支|队|州|郡|县|镇|关|港|税|引)|[一二两三四五六七八九十百千万亿半几]+(?:万|千|百)?(?:骑|步|卒|兵|军|师|旅|团|营|舰|船|艘|炮|门|石|担|贯|两|银|金|钱|人|户|口|城|座|里|天|日|月|年|回合|轮|点|级|阶|成|分|折|州|郡|县|镇|关|港|税|引))/i;
const BOARD_COORD_RE = /^[A-Za-z]\d{1,2}$/;
const WENYOU_ACTION_KEYWORD_RE =
	/(?:同意|拒绝|宣战|撤军|停战|结盟|附议|驳回|通过|生效|签约|议和|割地|赔款|出兵|增援|固守|突围|伏击|奇袭|侦察|谍报|封锁|通商|断交|称臣|纳贡|裁定|落锤|定案|确认|否决|反对|弃权|赞成|中立|参战|投降|起义|政变|行军|驻防|征兵|加税|减税|赈灾|修城)/;
const WENYOU_SINGLE_CHAR_ACTION_RE = /^(?:过|接|准|可|行|否|战|和|守|退|进|降|签|允|驳)$/;

const HAS_WORD_CONTENT_RE = /[\u4e00-\u9fffA-Za-z0-9]/;
const SPAM_REPEAT_DIGITS_RE = /^(?:(\d)\1{1,}|233+|520|114514|[+＋]1)$/;
const CASUAL_FILLER_TOKEN_RE =
	/^(?:哈+|呵+|嘻+|嘿+|嘎+|噗+|艹+|草+|额+|呃+|嗯+|哦+|噢+|啊+|哇+|呀+|唉+|诶+|哎+|呜+|嘤+|啧+|嘶+|乐+|绷+|典+|寄+|赢+|麻+|润+|急+|孝+|难绷|绷不住了?|草生|生草|确实|收到|好耶|吃瓜|冒泡|打卡|签到|早安|晚安|午安|早上好|晚上好|中午好|新年好|大佬牛逼|牛逼|牛哇|厉害|强啊|绝了|好家伙|笑死|笑死我了|笑拉了|hhh+|www+|233+|666+|nb|gg|ok|okay|lol|lmao|rofl|xd+|tql|yyds|awsl|orz|emmm+|hmm+|qaq|qwq|ovo|awa|tat|\+1|路过|围观|蹲|插眼|顶|赞|nice|cool|good|wow|omg|wtf|bruh|f|rip)$/i;
const CASUAL_COMPOUND_RE =
	/^(?:哈+|呵+|草+|艹+|乐+|确实|收到|好耶|吃瓜|冒泡|笑死|绷不住|难绷|牛逼|绝了|hhh+|www+|233+|666+|\+1|\s)+$/i;

const QUESTION_PREV_RE = /[?？吗否]|(?:是否|要不要|能不能|可不可|好不好|行不行|同不同意)/;

export interface NoiseFilterContext {
	prevRecord?: EvidenceMessageRecord;
	prevSameGroupRecord?: EvidenceMessageRecord;
	isGmOrDice?: boolean;
	gmSenders?: ReadonlySet<string>;
	diceSenders?: ReadonlySet<string>;
}

/**
 * 精确水群黑名单 + 防穿帮语义保护：
 * - 纯占位符/系统灰条必滤除
 * - 数字+单位、棋盘坐标、文游动作/裁定短词、骰娘检定、疑似 GM/骰娘、问句或 ≥80 字长文后 180s 内短回复强制保留
 * - 其余仅在命中明确刷屏/叹词/纯符号黑名单时判为水群
 */
export function isNoiseMessage(record: EvidenceMessageRecord, context?: NoiseFilterContext): boolean {
	const raw = record.text.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
	if (!raw) return true;

	// 1. 纯媒体占位符与系统灰条无语义载荷，始终剔除
	if (isPureMediaOrSystemNoise(raw)) return true;

	// 2. 强制保留：疑似 GM / 骰娘发言
	if (
		context?.isGmOrDice ||
		context?.gmSenders?.has(record.sender) ||
		context?.diceSenders?.has(record.sender) ||
		hasGmNameHint(record.sender) ||
		hasDiceNameHint(record.sender)
	) {
		return false;
	}

	// 3. 强制保留：骰娘检定、数字+单位/百分号、棋盘坐标、文游动作与裁定短词
	if (DICE_CONTENT_RE.test(raw)) return false;
	if (NUMBER_WITH_UNIT_RE.test(raw)) return false;
	if (BOARD_COORD_RE.test(raw)) return false;
	if (WENYOU_ACTION_KEYWORD_RE.test(raw)) return false;
	if (WENYOU_SINGLE_CHAR_ACTION_RE.test(raw)) return false;

	// 4. 强制保留：紧跟在问句（含 ?/？/吗/否）或 ≥80 字长文后 180 秒内的短回复
	const prev = context?.prevSameGroupRecord ?? context?.prevRecord;
	if (prev && prev.groupId === record.groupId) {
		const prevText = prev.text.trim();
		const prevQualifies = prevText.length >= 80 || QUESTION_PREV_RE.test(prevText);
		if (prevQualifies) {
			const prevSec = parseRecordEpochSec(prev.timestamp);
			const curSec = parseRecordEpochSec(record.timestamp);
			const withinWindow =
				prevSec !== null && curSec !== null ? curSec >= prevSec && curSec - prevSec <= MERGE_WINDOW_SECONDS : false;
			if (withinWindow) {
				return false;
			}
		}
	}

	// 5. 黑名单：纯标点 / 纯表情符号（不含任何汉字/字母/数字）
	if (!HAS_WORD_CONTENT_RE.test(raw)) return true;

	// 6. 黑名单：无单位纯重复刷屏数字
	if (SPAM_REPEAT_DIGITS_RE.test(raw)) return true;

	// 7. 黑名单：明确水群叹词与纯复读语气词
	const stripped = raw.replace(/^[\s!！?？~～.。,，…、·•]+|[\s!！?？~～.。,，…、·•]+$/g, "");
	if (!stripped) return true;
	if (CASUAL_FILLER_TOKEN_RE.test(stripped)) return true;
	if (stripped.length <= 12 && CASUAL_COMPOUND_RE.test(stripped)) return true;

	return false;
}

export interface MergedChatUnit {
	groupId: string;
	groupName: string;
	role: GroupRole;
	sender: string;
	senderId?: string;
	firstSourceId: string;
	lastSourceId: string;
	firstTimestamp: string;
	lastEpochSec: number | null;
	lastGroupSeq: number;
	messageCount: number;
	text: string;
	orderIdx: number;
	score: number;
}

const HIGH_VALUE_KEYWORDS_RE =
	/(?:【(?:裁定|公告|战报|条约|回合|公报|外交|世界)】|宣战|停战|结盟|割地|赔款|攻克|兵力|粮草|税率|外交|照会|密约|国策|起兵|撤军|封锁|港口|舰队|条约|检定)/;

function truncateLongText(text: string, sourceId: string, mode: "light" | "heavy", maxChars: number): string {
	if (mode === "light") {
		const head = maxChars >= 8_000 ? LONG_POST_HEAD_CHARS : Math.max(800, Math.floor(maxChars * 0.45));
		const tail = maxChars >= 8_000 ? LONG_POST_TAIL_CHARS : Math.max(200, Math.floor(maxChars * 0.1));
		const threshold = Math.max(1_500, head + tail);
		if (text.length <= threshold) return text;
		return `${text.slice(0, head)}\n[长文已截断 · 完整原文请查 ${sourceId}]\n${text.slice(-tail)}`;
	}
	const head = maxChars >= 24_000 ? HEAVY_LONG_POST_HEAD_CHARS : Math.max(3_500, Math.floor(maxChars * 0.2));
	const tail = maxChars >= 24_000 ? HEAVY_LONG_POST_TAIL_CHARS : Math.max(500, Math.floor(maxChars * 0.05));
	const threshold = head + tail;
	if (text.length <= threshold) return text;
	return `${text.slice(0, head)}\n[长文已截断 · 完整原文请查 ${sourceId}]\n${text.slice(-tail)}`;
}

function formatUnitLine(unit: MergedChatUnit, mode: "light" | "heavy", maxChars: number): string {
	const body = truncateLongText(unit.text, unit.firstSourceId, mode, maxChars);
	const tsPart = unit.firstTimestamp ? `${unit.firstTimestamp} ` : "";
	const tailSuffix =
		unit.messageCount > 1 ? ` (+${unit.messageCount - 1}条续发至 ${unit.lastSourceId})` : "";
	return `[${unit.firstSourceId}] ${tsPart}${unit.sender}: ${body}${tailSuffix}`;
}

function scoreUnit(
	unit: MergedChatUnit,
	totalUnits: number,
	gmSenders: ReadonlySet<string>,
	diceSenders: ReadonlySet<string>,
): number {
	let score = Math.min(40, Math.floor(unit.text.length / 15));
	if (gmSenders.has(unit.sender) || hasGmNameHint(unit.sender)) score += 50;
	if (diceSenders.has(unit.sender) || hasDiceNameHint(unit.sender) || DICE_CONTENT_RE.test(unit.text)) score += 40;
	if (RULING_MARKER_RE.test(unit.text)) score += 45;
	if (HIGH_VALUE_KEYWORDS_RE.test(unit.text)) score += 30;
	if (NUMBER_WITH_UNIT_RE.test(unit.text)) score += 15;
	if (unit.role === "main") score += 20;
	else if (unit.role === "dice" || unit.role === "diplomacy") score += 15;
	else if (unit.role === "cabinet") score += 10;
	else score += 5;
	if (totalUnits > 1) {
		score += Math.round((unit.orderIdx / (totalUnits - 1)) * 10);
	}
	return score;
}

const ROLE_SECTIONS: ReadonlyArray<{ role: GroupRole; heading: string }> = [
	{ role: "main", heading: "## 【主群 · 公开正史与裁判裁定】" },
	{ role: "dice", heading: "## 【骰子群 · 检定与结算记录】" },
	{ role: "diplomacy", heading: "## 【外交群 · 多边交涉与照会】" },
	{ role: "other", heading: "## 【其他关联群聊】" },
	{ role: "cabinet", heading: "## ⚠️ 【内阁密群 · 未定案草案隔离区（未经主群GM落锤严禁写入正史）】" },
];

export interface BuildChatDigestOptions {
	mode?: "light" | "heavy";
	since?: string;
	until?: string;
	maxChars?: number;
	groupRoles?: ReadonlyMap<string, GroupRole>;
	groupNames?: ReadonlyMap<string, string>;
}

export interface BuiltChatDigest extends WenyouDigestPreview {
	digestText: string;
	emptyReason?: string;
	groupRawSourceIds: Record<string, string[]>;
}

/**
 * 本地确定性史料预提纯漏斗：
 * - light 模式：水群黑名单 + 防穿帮语义保护 + 同人 180s 合并 + 信息密度打分选取并恢复时间正序（默认 15,000 字）
 * - heavy 模式：仅去纯媒体占位符、系统灰条与 ≥3 次连续复读，保留完整对话流（默认 180,000 字）
 * - 两种模式均按群角色严格分区，内阁密群置入未定案草案隔离区
 */
export function buildChatDigest(
	allRecords: readonly EvidenceMessageRecord[],
	options?: BuildChatDigestOptions,
): BuiltChatDigest {
	const mode: "light" | "heavy" = options?.mode === "heavy" ? "heavy" : "light";
	const defaultBudget = mode === "heavy" ? DEFAULT_HEAVY_DIGEST_MAX_CHARS : DEFAULT_LIGHT_DIGEST_MAX_CHARS;
	const maxChars = Math.max(500, Math.floor(options?.maxChars ?? defaultBudget));
	const sinceNorm = normalizeDateBound(options?.since, "since");
	const untilNorm = normalizeDateBound(options?.until, "until");

	const filtered = allRecords.filter((rec) => {
		if (sinceNorm && !matchesDateBound(rec.timestamp, sinceNorm, "since")) return false;
		if (untilNorm && !matchesDateBound(rec.timestamp, untilNorm, "until")) return false;
		return true;
	});

	if (filtered.length === 0) {
		return {
			mode,
			...(options?.since ? { since: options.since } : {}),
			...(options?.until ? { until: options.until } : {}),
			rawMessageCount: 0,
			keptUnitCount: 0,
			noiseFilteredCount: 0,
			digestChars: 0,
			estimatedTokensDs: 0,
			estimatedTokensOai: 0,
			groupWatermarks: [],
			digestText: "",
			emptyReason: "所选时间范围内暂无已入库的群聊消息。",
			groupRawSourceIds: {},
		};
	}

	const { gmSenders, diceSenders } = detectSenderRoles(filtered);
	const resolveRole = (rec: EvidenceMessageRecord): GroupRole =>
		options?.groupRoles?.get(rec.groupId) ?? inferGroupMeta(rec.groupName || rec.groupId).role;
	const resolveName = (rec: EvidenceMessageRecord): string =>
		options?.groupNames?.get(rec.groupId) || rec.groupName || rec.groupId;

	// 按群聚合原始顺序，确保水群上下文、连续复读检测、同人合并与群水位准确
	const rawByGroup = new Map<string, EvidenceMessageRecord[]>();
	const groupRawSourceIds: Record<string, string[]> = {};
	const globalOrderMap = new Map<string, number>();

	for (let i = 0; i < filtered.length; i += 1) {
		const rec = filtered[i]!;
		globalOrderMap.set(rec.sourceId, i);
		const arr = rawByGroup.get(rec.groupId) ?? [];
		arr.push(rec);
		rawByGroup.set(rec.groupId, arr);
		const ids = groupRawSourceIds[rec.groupId] ?? [];
		ids.push(rec.sourceId);
		groupRawSourceIds[rec.groupId] = ids;
	}

	let noiseFilteredCount = 0;
	const mergedUnits: MergedChatUnit[] = [];
	const keptCountByGroup = new Map<string, number>();

	for (const [gid, groupRecords] of rawByGroup) {
		const firstRec = groupRecords[0]!;
		const role = resolveRole(firstRec);
		const groupName = resolveName(firstRec);

		let lastRawText = "";
		let repeatStreak = 0;
		let currentUnit: MergedChatUnit | null = null;
		let prevMeaningfulOrRaw: EvidenceMessageRecord | undefined;

		for (let idx = 0; idx < groupRecords.length; idx += 1) {
			const rec = groupRecords[idx]!;
			const trimmed = rec.text.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();

			if (trimmed === lastRawText && trimmed.length > 0) {
				repeatStreak += 1;
			} else {
				lastRawText = trimmed;
				repeatStreak = 1;
			}

			let isNoise = false;
			if (mode === "heavy") {
				if (isPureMediaOrSystemNoise(trimmed)) {
					isNoise = true;
				} else if (repeatStreak >= 3 && !DICE_CONTENT_RE.test(trimmed)) {
					isNoise = true;
				}
			} else {
				if (repeatStreak >= 3 && !DICE_CONTENT_RE.test(trimmed)) {
					isNoise = true;
				} else {
					isNoise = isNoiseMessage(rec, {
						prevSameGroupRecord: prevMeaningfulOrRaw,
						gmSenders,
						diceSenders,
					});
				}
			}

			// 即使当前是短回复，保留上一条非纯媒体消息作为上下文参考
			if (!isPureMediaOrSystemNoise(trimmed)) {
				prevMeaningfulOrRaw = rec;
			}

			if (isNoise) {
				noiseFilteredCount += 1;
				continue;
			}

			keptCountByGroup.set(gid, (keptCountByGroup.get(gid) ?? 0) + 1);
			const curEpoch = parseRecordEpochSec(rec.timestamp);

			let canMerge = false;
			if (currentUnit && currentUnit.sender === rec.sender) {
				const sameIdentity =
					!currentUnit.senderId || !rec.senderId || currentUnit.senderId === rec.senderId;
				if (sameIdentity) {
					if (currentUnit.lastEpochSec !== null && curEpoch !== null) {
						canMerge = curEpoch >= currentUnit.lastEpochSec && curEpoch - currentUnit.lastEpochSec <= MERGE_WINDOW_SECONDS;
					} else {
						canMerge =
							idx === currentUnit.lastGroupSeq + 1 &&
							currentUnit.text.length + 1 + trimmed.length <= MERGE_UNPARSEABLE_MAX_CHARS;
					}
				}
			}

			if (canMerge && currentUnit) {
				currentUnit.text = `${currentUnit.text}\n${trimmed}`;
				currentUnit.lastSourceId = rec.sourceId;
				currentUnit.lastEpochSec = curEpoch ?? currentUnit.lastEpochSec;
				currentUnit.lastGroupSeq = idx;
				currentUnit.messageCount += 1;
			} else {
				if (currentUnit) mergedUnits.push(currentUnit);
				currentUnit = {
					groupId: gid,
					groupName,
					role,
					sender: rec.sender,
					...(rec.senderId ? { senderId: rec.senderId } : {}),
					firstSourceId: rec.sourceId,
					lastSourceId: rec.sourceId,
					firstTimestamp: rec.timestamp,
					lastEpochSec: curEpoch,
					lastGroupSeq: idx,
					messageCount: 1,
					text: trimmed,
					orderIdx: globalOrderMap.get(rec.sourceId) ?? mergedUnits.length,
					score: 0,
				};
			}
		}
		if (currentUnit) mergedUnits.push(currentUnit);
	}

	// 全局时间正序
	mergedUnits.sort((a, b) => a.orderIdx - b.orderIdx);

	const groupWatermarks: WenyouDigestGroupWatermark[] = [];
	for (const [gid, groupRecords] of rawByGroup) {
		const first = groupRecords[0]!;
		const last = groupRecords[groupRecords.length - 1]!;
		groupWatermarks.push({
			groupId: gid,
			groupName: resolveName(first),
			role: resolveRole(first),
			fromSourceId: first.sourceId ?? null,
			toSourceId: last.sourceId,
			rawCount: groupRecords.length,
			keptCount: keptCountByGroup.get(gid) ?? 0,
		});
	}
	groupWatermarks.sort((a, b) => a.groupId.localeCompare(b.groupId));

	if (mergedUnits.length === 0) {
		return {
			mode,
			...(options?.since ? { since: options.since } : {}),
			...(options?.until ? { until: options.until } : {}),
			rawMessageCount: filtered.length,
			keptUnitCount: 0,
			noiseFilteredCount,
			digestChars: 0,
			estimatedTokensDs: 0,
			estimatedTokensOai: 0,
			groupWatermarks,
			digestText: "",
			emptyReason: `所选时间范围内仅包含水群或占位消息（共过滤 ${noiseFilteredCount} 条），暂无有效史料。`,
			groupRawSourceIds,
		};
	}

	// 计算信息密度得分
	for (const unit of mergedUnits) {
		unit.score = scoreUnit(unit, mergedUnits.length, gmSenders, diceSenders);
	}

	// 预算裁剪（light 按信息密度选优后恢复时间正序；heavy 优先保留全量或最近完整对话流+高密度锚点）
	const formattedMap = new Map<MergedChatUnit, string>();
	let totalFormattedChars = 0;
	for (const unit of mergedUnits) {
		const line = formatUnitLine(unit, mode, maxChars);
		formattedMap.set(unit, line);
		totalFormattedChars += line.length + 1;
	}

	// 为角色分区标题预留少量字符开销
	const headerReserve = Math.min(800, 120 + rawByGroup.size * 60);
	const effectiveBodyBudget = Math.max(300, maxChars - headerReserve);

	let selectedUnits: MergedChatUnit[];
	if (totalFormattedChars <= effectiveBodyBudget) {
		selectedUnits = mergedUnits;
	} else if (mode === "light") {
		const ranked = [...mergedUnits].sort((a, b) => b.score - a.score || a.orderIdx - b.orderIdx);
		const picked = new Set<MergedChatUnit>();
		let used = 0;
		for (const unit of ranked) {
			const lineLen = (formattedMap.get(unit)?.length ?? 0) + 1;
			if (picked.size > 0 && used + lineLen > effectiveBodyBudget) continue;
			picked.add(unit);
			used += lineLen;
			if (used >= effectiveBodyBudget) break;
		}
		// 严格恢复时间正序
		selectedUnits = mergedUnits.filter((u) => picked.has(u));
	} else {
		// heavy 模式超限时：先优先保住尾部连续对话流（占 75% 预算），余下 25% 按高密度挑早期锚点，全部恢复时间正序
		const tailBudget = Math.floor(effectiveBodyBudget * 0.75);
		const picked = new Set<MergedChatUnit>();
		let used = 0;
		for (let i = mergedUnits.length - 1; i >= 0; i -= 1) {
			const unit = mergedUnits[i]!;
			const lineLen = (formattedMap.get(unit)?.length ?? 0) + 1;
			if (picked.size > 0 && used + lineLen > tailBudget) break;
			picked.add(unit);
			used += lineLen;
		}
		const remainingRanked = mergedUnits
			.filter((u) => !picked.has(u))
			.sort((a, b) => b.score - a.score || a.orderIdx - b.orderIdx);
		for (const unit of remainingRanked) {
			const lineLen = (formattedMap.get(unit)?.length ?? 0) + 1;
			if (used + lineLen > effectiveBodyBudget) continue;
			picked.add(unit);
			used += lineLen;
		}
		selectedUnits = mergedUnits.filter((u) => picked.has(u));
	}

	// 按群角色分区组装输出（内阁密群独立隔离）
	const outputSections: string[] = [];
	const rangeLabel =
		options?.since || options?.until
			? `｜时间范围：${options?.since || "起始"} ~ ${options?.until || "最新"}`
			: "";
	outputSections.push(
		`# 文游群聊预提纯史料包（${mode === "heavy" ? "重量全开模式" : "轻量省流模式"}${rangeLabel}）\n` +
			`> 原始消息 ${filtered.length} 条 → 滤除水群/占位 ${noiseFilteredCount} 条 → 合并保留 ${selectedUnits.length} 条精华单元（覆盖 ${rawByGroup.size} 个群）。所有 [sourceId] 均对应 L0 原文可一键溯源。`,
	);

	for (const { role, heading } of ROLE_SECTIONS) {
		const roleUnits = selectedUnits.filter((u) => u.role === role);
		if (roleUnits.length === 0) continue;
		const byGroupInRole = new Map<string, MergedChatUnit[]>();
		for (const u of roleUnits) {
			const arr = byGroupInRole.get(u.groupId) ?? [];
			arr.push(u);
			byGroupInRole.set(u.groupId, arr);
		}
		const partLines: string[] = [heading];
		for (const [gid, units] of byGroupInRole) {
			const gName = units[0]!.groupName;
			partLines.push(`### ${gName} (${gid})`);
			for (const unit of units) {
				partLines.push(formattedMap.get(unit)!);
			}
		}
		outputSections.push(partLines.join("\n"));
	}

	const digestText = outputSections.join("\n\n");
	const { ds, oai } = estimateTokens(digestText);

	return {
		mode,
		...(options?.since ? { since: options.since } : {}),
		...(options?.until ? { until: options.until } : {}),
		rawMessageCount: filtered.length,
		keptUnitCount: selectedUnits.length,
		noiseFilteredCount,
		digestChars: digestText.length,
		estimatedTokensDs: ds,
		estimatedTokensOai: oai,
		groupWatermarks,
		digestText,
		groupRawSourceIds,
	};
}
