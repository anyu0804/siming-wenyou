const FULL_DATE_TS_RE = /^\d{4}-\d{2}-\d{2}/;
const DATE_ONLY_TS_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_ONLY_TS_RE = /^\d{2}:\d{2}(?::\d{2})?$/;

export function pad2(val: string): string {
	return val.padStart(2, "0");
}

function formatEpochMsCst(ms: number): string {
	if (!Number.isFinite(ms)) return "";
	const d = new Date(Math.trunc(ms) + 8 * 3600 * 1000);
	if (Number.isNaN(d.getTime())) return "";
	const y = String(d.getUTCFullYear()).padStart(4, "0");
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	const ss = String(d.getUTCSeconds()).padStart(2, "0");
	return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

function formatUnixTimestampCst(unixValue: number): string {
	if (!Number.isFinite(unixValue) || unixValue <= 0) return "";
	// 10 位秒级 (< 1e11) 与 13 位毫秒级 (>= 1e11) 统一转 CST (UTC+8)
	const ms = unixValue >= 1e11 ? Math.trunc(unixValue) : Math.trunc(unixValue * 1000);
	return formatEpochMsCst(ms);
}

function formatIsoWithOffsetToCst(baseIsoDate: string, baseTime: string, tz: string | undefined): string {
	if (tz && !/^\+08:?00$/i.test(tz)) {
		const normTz = /^z$/i.test(tz) ? "Z" : tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
		const parsedMs = Date.parse(`${baseIsoDate}T${baseTime}${normTz}`);
		if (Number.isFinite(parsedMs)) {
			const formatted = formatEpochMsCst(parsedMs);
			if (formatted) return formatted;
		}
	}
	return `${baseIsoDate} ${baseTime}`;
}

export function normalizeEvidenceTimestamp(raw: string | number | null | undefined): string {
	if (typeof raw === "number") {
		return formatUnixTimestampCst(raw);
	}
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";

	if (/^\d{10}(?:\d{3})?$/.test(trimmed)) {
		return formatUnixTimestampCst(Number(trimmed));
	}

	const isoOrDateTime = trimmed.match(
		/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+([01]?\d|2[0-3]):([0-5]?\d)(?::([0-5]?\d))?(?:\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i,
	);
	if (
		isoOrDateTime &&
		isoOrDateTime[1] &&
		isoOrDateTime[2] &&
		isoOrDateTime[3] &&
		isoOrDateTime[4] &&
		isoOrDateTime[5]
	) {
		const baseIsoDate = `${isoOrDateTime[1]}-${pad2(isoOrDateTime[2])}-${pad2(isoOrDateTime[3])}`;
		const baseTime = `${pad2(isoOrDateTime[4])}:${pad2(isoOrDateTime[5])}:${pad2(isoOrDateTime[6] ?? "00")}`;
		return formatIsoWithOffsetToCst(baseIsoDate, baseTime, isoOrDateTime[7]);
	}

	const dateOnly = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
	if (dateOnly && dateOnly[1] && dateOnly[2] && dateOnly[3]) {
		return `${dateOnly[1]}-${pad2(dateOnly[2])}-${pad2(dateOnly[3])}`;
	}

	const timeWithSec = trimmed.match(/^([01]?\d|2[0-3]):([0-5]?\d):([0-5]?\d)$/);
	if (timeWithSec && timeWithSec[1] && timeWithSec[2] && timeWithSec[3]) {
		return `${pad2(timeWithSec[1])}:${pad2(timeWithSec[2])}:${pad2(timeWithSec[3])}`;
	}

	const timeNoSec = trimmed.match(/^([01]?\d|2[0-3]):([0-5]?\d)$/);
	if (timeNoSec && timeNoSec[1] && timeNoSec[2]) {
		return `${pad2(timeNoSec[1])}:${pad2(timeNoSec[2])}`;
	}

	return trimmed;
}

/**
 * 时间桶顺序（严格弱序）：
 * - 0: 无时间戳 `""` / 无法解析文本（保持原始写入顺序）
 * - 1: 纯时分秒 `HH:MM[:SS]`
 * - 2: 完整日期 `YYYY-MM-DD[ HH:MM:SS]`
 * 无日期记录排在完整日期记录之前，确保新到来的带日期消息永远落在队列尾部，
 * 绝不会被停留在无日期尾记录上的 `lastReportedSourceId` 吞掉。
 */
function timestampBucket(ts: string): number {
	if (FULL_DATE_TS_RE.test(ts)) return 2;
	if (TIME_ONLY_TS_RE.test(ts)) return 1;
	return 0;
}

function sortableTimestampKey(ts: string): string {
	if (DATE_ONLY_TS_RE.test(ts)) return `${ts} 00:00:00`;
	if (/^\d{2}:\d{2}$/.test(ts)) return `${ts}:00`;
	return ts;
}

export function compareEvidenceTimestamps(a: string, b: string): number {
	const bucketA = timestampBucket(a);
	const bucketB = timestampBucket(b);
	if (bucketA !== bucketB) return bucketA - bucketB;
	if (bucketA === 0) return 0;
	const keyA = sortableTimestampKey(a);
	const keyB = sortableTimestampKey(b);
	if (keyA === keyB) return 0;
	return keyA < keyB ? -1 : 1;
}

export function normalizeDateBound(raw: string | undefined, bound: "since" | "until"): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;

	const dateOnly = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
	if (dateOnly && dateOnly[1] && dateOnly[2] && dateOnly[3]) {
		const base = `${dateOnly[1]}-${pad2(dateOnly[2])}-${pad2(dateOnly[3])}`;
		return bound === "since" ? `${base} 00:00:00` : `${base} 23:59:59`;
	}

	const dateTimeNoSec = trimmed.match(
		/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+([01]?\d|2[0-3]):([0-5]?\d)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i,
	);
	if (
		dateTimeNoSec &&
		dateTimeNoSec[1] &&
		dateTimeNoSec[2] &&
		dateTimeNoSec[3] &&
		dateTimeNoSec[4] &&
		dateTimeNoSec[5]
	) {
		const baseIsoDate = `${dateTimeNoSec[1]}-${pad2(dateTimeNoSec[2])}-${pad2(dateTimeNoSec[3])}`;
		const baseTime = `${pad2(dateTimeNoSec[4])}:${pad2(dateTimeNoSec[5])}:${bound === "since" ? "00" : "59"}`;
		return formatIsoWithOffsetToCst(baseIsoDate, baseTime, dateTimeNoSec[6]);
	}

	const dateTimeWithSec = trimmed.match(
		/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+([01]?\d|2[0-3]):([0-5]?\d):([0-5]?\d)(?:\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i,
	);
	if (
		dateTimeWithSec &&
		dateTimeWithSec[1] &&
		dateTimeWithSec[2] &&
		dateTimeWithSec[3] &&
		dateTimeWithSec[4] &&
		dateTimeWithSec[5] &&
		dateTimeWithSec[6]
	) {
		const baseIsoDate = `${dateTimeWithSec[1]}-${pad2(dateTimeWithSec[2])}-${pad2(dateTimeWithSec[3])}`;
		const baseTime = `${pad2(dateTimeWithSec[4])}:${pad2(dateTimeWithSec[5])}:${pad2(dateTimeWithSec[6])}`;
		return formatIsoWithOffsetToCst(baseIsoDate, baseTime, dateTimeWithSec[7]);
	}

	const timeNoSec = trimmed.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
	if (timeNoSec && timeNoSec[1] && timeNoSec[2]) {
		const base = `${pad2(timeNoSec[1])}:${timeNoSec[2]}`;
		return bound === "since" ? `${base}:00` : `${base}:59`;
	}

	const timeWithSec = trimmed.match(/^([01]?\d|2[0-3]):([0-5]\d):([0-5]\d)$/);
	if (timeWithSec && timeWithSec[1] && timeWithSec[2] && timeWithSec[3]) {
		return `${pad2(timeWithSec[1])}:${timeWithSec[2]}:${timeWithSec[3]}`;
	}

	return trimmed.replace("T", " ");
}

export function matchesDateBound(timestamp: string, boundValue: string, kind: "since" | "until"): boolean {
	const normalized = normalizeEvidenceTimestamp(timestamp);
	if (!normalized) return false;
	if (FULL_DATE_TS_RE.test(boundValue)) {
		if (!FULL_DATE_TS_RE.test(normalized)) return false;
		const comparable = DATE_ONLY_TS_RE.test(normalized) ? `${normalized} 00:00:00` : normalized;
		return kind === "since" ? comparable >= boundValue : comparable <= boundValue;
	}
	if (TIME_ONLY_TS_RE.test(boundValue)) {
		let comparable = "";
		if (TIME_ONLY_TS_RE.test(normalized)) {
			comparable = normalized.length === 5 ? `${normalized}:00` : normalized;
		} else if (FULL_DATE_TS_RE.test(normalized) && !DATE_ONLY_TS_RE.test(normalized)) {
			comparable = normalized.slice(11);
		}
		if (!comparable) return false;
		return kind === "since" ? comparable >= boundValue : comparable <= boundValue;
	}
	return kind === "since" ? normalized >= boundValue : normalized <= boundValue;
}
