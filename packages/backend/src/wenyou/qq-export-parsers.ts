import { basename, extname } from "node:path";
import type { EvidenceMessageRecord, GroupRole } from "@percho/shared";
import { normalizeEvidenceTimestamp, pad2 } from "./evidence-time";

const QQ_DATE_TIME_RE =
	/^(.+?)\s+(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+([01]?\d|2[0-3]):([0-5]?\d)(?::([0-5]?\d))?$/;
const QQ_DATE_FIRST_RE =
	/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+([01]?\d|2[0-3]):([0-5]?\d)(?::([0-5]?\d))?\s+(.+)$/;
const QQ_TIME_WITH_SEC_RE = /^(.+?)\s+([01]?\d|2[0-3]):([0-5]\d):([0-5]\d)$/;
const QQ_TIME_NO_SEC_RE = /^(.+?)\s+([01]?\d|2[0-3]):([0-5]\d)$/;
function isPlausibleShortTimeSender(rawSender: string): boolean {
	const trimmed = rawSender.trim();
	if (!trimmed || trimmed.length > 40) return false;
	// 排除包含正文句末/分句标点或以冒号/等号收尾的普通句子，避免误拆正文中的 "12:30"、"08:30:00" 或比分
	if (/[。！？，；、：]/.test(trimmed)) return false;
	if (/[.,!?;:=]$/.test(trimmed)) return false;
	if (/[:;]\s/.test(trimmed)) return false;
	return true;
}

function cleanSender(rawSender: string): { sender: string; senderId?: string } {
	const trimmed = rawSender.trim();
	const idMatch = trimmed.match(
		/(?:[（(](qq-demo-\d+|\d{5,15}|[^()（）\s]+@[^()（）\s]+)[)）]|<(\d{5,15}|[^<>\s]+@[^<>\s]+)>)$/,
	);
	const senderId = idMatch?.[1] ?? idMatch?.[2];
	const cleaned = idMatch ? trimmed.slice(0, trimmed.length - idMatch[0].length).trim() : trimmed;
	return { sender: cleaned.length > 0 ? cleaned : trimmed, ...(senderId ? { senderId } : {}) };
}

export function computeEvidenceFingerprint(record: {
	groupId: string;
	sender: string;
	timestamp: string;
	text: string;
}): string {
	const payload = `${record.groupId}\0${record.sender}\0${record.timestamp}\0${record.text}`;
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b1;
	for (let i = 0; i < payload.length; i += 1) {
		const code = payload.charCodeAt(i);
		h1 ^= code;
		h1 = Math.imul(h1, 0x01000193) >>> 0;
		h2 ^= code ^ (i & 0xff);
		h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
	}
	return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function inferGroupRoleFromText(raw: string): GroupRole {
	const lower = raw.toLowerCase();
	if (lower.includes("主群") || lower.includes("main")) {
		return "main";
	}
	if (lower.includes("骰") || lower.includes("dice")) {
		return "dice";
	}
	if (
		lower.includes("内阁") ||
		lower.includes("密") ||
		lower.includes("cabinet") ||
		lower.includes("private")
	) {
		return "cabinet";
	}
	if (lower.includes("外交") || lower.includes("diplomacy")) {
		return "diplomacy";
	}
	return "other";
}

export function isGenericGroupName(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed) return true;
	if (/^\d{1,12}$/.test(trimmed)) return true;
	const lower = trimmed.toLowerCase();
	return /^(?:消息记录|聊天记录|群聊记录|导出的?消息|新建文本文档|chat|export|log|messages?|qq[-_\s]?chat|qq[-_\s]?export)(?:[-_\s()（）\d]*)$/.test(
		lower,
	);
}

export function inferGroupMeta(fileName: string): {
	groupId: string;
	groupName: string;
	role: GroupRole;
} {
	const stem = basename(fileName, extname(fileName));
	const idMatch = stem.match(/(group-[a-z0-9-]+|\d{6,12})/i);
	const fallbackSlug = stem
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const groupId = idMatch?.[1]?.toLowerCase() ?? (fallbackSlug || stem.toLowerCase());
	const role = inferGroupRoleFromText(stem);
	const groupName = stem.replace(/[_-]group-[a-z0-9-]+$/i, "").trim() || stem;
	return { groupId, groupName, role };
}

interface ParsedEvidenceCandidate {
	record: Omit<EvidenceMessageRecord, "lineIndex">;
	hasExplicitSourceId: boolean;
}

function parsePlainTextMessages(
	rawText: string,
	meta: { groupId: string; groupName: string; role: GroupRole },
): ParsedEvidenceCandidate[] {
	const lines = rawText
		.replace(/^\uFEFF/, "")
		.replace(/\r\n/g, "\n")
		.split("\n");
	// 扫描前 25 行老版 PC QQ 导出表头「消息对象: xxx」：当文件名属于泛化默认名时自动采用真实群名并复核 role
	for (let i = 0; i < Math.min(25, lines.length); i += 1) {
		const headerMatch = lines[i]?.trim().match(/^消息对象[:：]\s*(.+)$/);
		if (!headerMatch?.[1]) continue;
		const rawObj = headerMatch[1].trim();
		const cleanedObj = rawObj.replace(/\s*[（(]\d{5,15}[)）]$/, "").trim() || rawObj;
		if (cleanedObj && isGenericGroupName(meta.groupName)) {
			meta.groupName = cleanedObj;
			if (meta.role === "other") {
				meta.role = inferGroupRoleFromText(cleanedObj);
			}
		}
		break;
	}
	const records: ParsedEvidenceCandidate[] = [];
	let current: { sender: string; senderId?: string; timestamp: string; body: string[] } | null = null;
	let lastSeenDate: string | undefined;

	const flush = () => {
		if (!current) return;
		const text = current.body.join("\n").trim();
		if (!text) {
			current = null;
			return;
		}
		const fp = computeEvidenceFingerprint({
			groupId: meta.groupId,
			sender: current.sender,
			timestamp: current.timestamp,
			text,
		});
		records.push({
			hasExplicitSourceId: false,
			record: {
				sourceId: `${meta.groupId}-${fp.slice(0, 8)}`,
				groupId: meta.groupId,
				groupName: meta.groupName,
				sender: current.sender,
				...(current.senderId ? { senderId: current.senderId } : {}),
				timestamp: current.timestamp,
				text,
				fingerprint: fp,
			},
		});
		current = null;
	};

	for (const line of lines) {
		const trimmed = line.trim();
		const dtFirstMatch = trimmed.match(QQ_DATE_FIRST_RE);
		if (
			dtFirstMatch?.[1] &&
			dtFirstMatch[2] &&
			dtFirstMatch[3] &&
			dtFirstMatch[4] &&
			dtFirstMatch[5] &&
			dtFirstMatch[7]
		) {
			const cleaned = cleanSender(dtFirstMatch[7]);
			if (cleaned.senderId || isPlausibleShortTimeSender(cleaned.sender)) {
				flush();
				const datePart = `${dtFirstMatch[1]}-${pad2(dtFirstMatch[2])}-${pad2(dtFirstMatch[3])}`;
				lastSeenDate = datePart;
				current = {
					sender: cleaned.sender,
					senderId: cleaned.senderId,
					timestamp: `${datePart} ${pad2(dtFirstMatch[4])}:${pad2(dtFirstMatch[5])}:${pad2(dtFirstMatch[6] ?? "00")}`,
					body: [],
				};
				continue;
			}
		}
		const dtMatch = trimmed.match(QQ_DATE_TIME_RE);
		if (dtMatch?.[1] && dtMatch[2] && dtMatch[3] && dtMatch[4] && dtMatch[5] && dtMatch[6]) {
			flush();
			const datePart = `${dtMatch[2]}-${pad2(dtMatch[3])}-${pad2(dtMatch[4])}`;
			lastSeenDate = datePart;
			const cleaned = cleanSender(dtMatch[1]);
			current = {
				sender: cleaned.sender,
				senderId: cleaned.senderId,
				timestamp: `${datePart} ${pad2(dtMatch[5])}:${pad2(dtMatch[6])}:${pad2(dtMatch[7] ?? "00")}`,
				body: [],
			};
			continue;
		}
		const secMatch = trimmed.match(QQ_TIME_WITH_SEC_RE);
		if (secMatch?.[1] && secMatch[2] && secMatch[3] && secMatch[4]) {
			const cleaned = cleanSender(secMatch[1]);
			if (isPlausibleShortTimeSender(cleaned.sender)) {
				flush();
				const timePart = `${pad2(secMatch[2])}:${pad2(secMatch[3])}:${pad2(secMatch[4])}`;
				current = {
					sender: cleaned.sender,
					senderId: cleaned.senderId,
					timestamp: lastSeenDate ? `${lastSeenDate} ${timePart}` : timePart,
					body: [],
				};
				continue;
			}
		}
		if (lastSeenDate) {
			const shortMatch = trimmed.match(QQ_TIME_NO_SEC_RE);
			if (shortMatch?.[1] && shortMatch[2] && shortMatch[3]) {
				const cleaned = cleanSender(shortMatch[1]);
				if (isPlausibleShortTimeSender(cleaned.sender)) {
					flush();
					current = {
						sender: cleaned.sender,
						senderId: cleaned.senderId,
						timestamp: `${lastSeenDate} ${pad2(shortMatch[2])}:${pad2(shortMatch[3])}:00`,
						body: [],
					};
					continue;
				}
			}
		}
		if (current) current.body.push(line);
	}
	flush();
	return records;
}

interface RawJsonMessage {
	sourceId?: unknown;
	id?: unknown;
	messageId?: unknown;
	sender?: unknown;
	senderName?: unknown;
	nickname?: unknown;
	senderId?: unknown;
	uid?: unknown;
	uin?: unknown;
	timestamp?: unknown;
	time?: unknown;
	msgTime?: unknown;
	text?: unknown;
	content?: unknown;
	groupId?: unknown;
	groupName?: unknown;
}

function toNonEmptyIdString(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) {
		return Number.isInteger(value) ? BigInt(value).toString(10) : String(value);
	}
	if (typeof value === "bigint") return value.toString(10);
	return "";
}

function normalizeRawJsonItems(
	items: RawJsonMessage[],
	fallbackMeta: { groupId: string; groupName: string; role: GroupRole },
): ParsedEvidenceCandidate[] {
	const out: ParsedEvidenceCandidate[] = [];
	for (const raw of items) {
		if (!raw || typeof raw !== "object") continue;
		const rawText =
			typeof raw.text === "string"
				? raw.text
				: typeof raw.content === "string"
					? raw.content
					: raw.content &&
							typeof raw.content === "object" &&
							typeof (raw.content as { text?: unknown }).text === "string"
						? (raw.content as { text: string }).text
						: "";
		const text = rawText.trim();
		if (!text) continue;
		const groupId = toNonEmptyIdString(raw.groupId) || fallbackMeta.groupId;
		const groupName =
			typeof raw.groupName === "string" && raw.groupName.trim()
				? raw.groupName.trim()
				: fallbackMeta.groupName;
		const senderObj =
			raw.sender && typeof raw.sender === "object" ? (raw.sender as Record<string, unknown>) : null;
		const senderRaw =
			(typeof raw.sender === "string" && raw.sender) ||
			(typeof raw.senderName === "string" && raw.senderName) ||
			(typeof raw.nickname === "string" && raw.nickname) ||
			(senderObj && typeof senderObj.card === "string" && senderObj.card.trim()) ||
			(senderObj && typeof senderObj.name === "string" && senderObj.name.trim()) ||
			(senderObj && typeof senderObj.nickname === "string" && senderObj.nickname.trim()) ||
			(senderObj && typeof senderObj.nick === "string" && senderObj.nick.trim()) ||
			"未知发言人";
		const cleaned = cleanSender(senderRaw);
		const senderId =
			toNonEmptyIdString(raw.senderId) ||
			toNonEmptyIdString(raw.uid) ||
			toNonEmptyIdString(raw.uin) ||
			(senderObj ? toNonEmptyIdString(senderObj.uin) || toNonEmptyIdString(senderObj.uid) : "") ||
			cleaned.senderId;
		const rawTimestamp =
			(typeof raw.timestamp === "string" && raw.timestamp.trim()) ||
			(typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined) ||
			(typeof raw.time === "string" && raw.time.trim()) ||
			(typeof raw.time === "number" && Number.isFinite(raw.time) ? raw.time : undefined) ||
			(typeof raw.msgTime === "string" && raw.msgTime.trim()) ||
			(typeof raw.msgTime === "number" && Number.isFinite(raw.msgTime) ? raw.msgTime : undefined) ||
			"";
		const timestamp = normalizeEvidenceTimestamp(rawTimestamp);
		const fp = computeEvidenceFingerprint({ groupId, sender: cleaned.sender, timestamp, text });
		const explicitId =
			toNonEmptyIdString(raw.sourceId) || toNonEmptyIdString(raw.id) || toNonEmptyIdString(raw.messageId);
		out.push({
			hasExplicitSourceId: explicitId.length > 0,
			record: {
				sourceId: explicitId || `${groupId}-${fp.slice(0, 8)}`,
				groupId,
				groupName,
				sender: cleaned.sender,
				...(senderId ? { senderId } : {}),
				timestamp,
				text,
				fingerprint: fp,
			},
		});
	}
	return out;
}

/** 文件预览与正式入库共用解析；去重、排序和写入仅在正式入库时执行。 */
export function parseChatExport(
	content: string,
	ext: string,
	meta: ReturnType<typeof inferGroupMeta>,
): ParsedEvidenceCandidate[] {
	let parsed: ParsedEvidenceCandidate[] = [];

	if (ext === ".txt") {
		parsed = parsePlainTextMessages(content, meta);
	} else if (ext === ".json") {
		try {
			const doc = JSON.parse(content) as
				| RawJsonMessage[]
				| {
						groupId?: unknown;
						groupName?: unknown;
						chatInfo?: { name?: unknown; uin?: unknown };
						messages?: RawJsonMessage[];
						records?: RawJsonMessage[];
				  };
			const effectiveMeta = { ...meta };
			if (!Array.isArray(doc) && doc && typeof doc === "object") {
				const topGroupId = toNonEmptyIdString(doc.groupId) || toNonEmptyIdString(doc.chatInfo?.uin);
				if (topGroupId) effectiveMeta.groupId = topGroupId;
				if (typeof doc.groupName === "string" && doc.groupName.trim()) {
					effectiveMeta.groupName = doc.groupName.trim();
				} else if (typeof doc.chatInfo?.name === "string" && doc.chatInfo.name.trim()) {
					effectiveMeta.groupName = doc.chatInfo.name.trim();
				}
			}
			const items = Array.isArray(doc)
				? doc
				: Array.isArray(doc?.messages)
					? doc.messages
					: Array.isArray(doc?.records)
						? doc.records
						: [];
			parsed = normalizeRawJsonItems(items, effectiveMeta);
		} catch {
			parsed = [];
		}
	} else if (ext === ".jsonl") {
		const items: RawJsonMessage[] = [];
		for (const line of content.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				items.push(JSON.parse(trimmed) as RawJsonMessage);
			} catch {
				// skip bad line
			}
		}
		parsed = normalizeRawJsonItems(items, meta);
	}
	return parsed;
}
