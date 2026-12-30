import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
	CampaignNtqqGroupBinding,
	NtqqStatusSnapshot,
	NtqqSyncCampaignResult,
	NtqqSyncGroupDetail,
} from "@percho/shared";
import { campaignSyncStatePath, loadCampaignSyncState, normalizeDecimalRowid } from "./ntqq-bindings";
import { parseBridgePayload, runCommandWithTimeout, VFS_RUN_TIMEOUT_MS } from "./ntqq-platform";
import { atomicWriteJson, parseJsonWithBom } from "./ntqq-storage";
import type { BridgeExportedMessage, CampaignNtqqSyncState } from "./ntqq-types";
import {
	computeUnreportedMessages,
	ingestExternalMessages,
	loadCursors,
	loadEvidenceRecords,
	matchesDateBound,
	normalizeDateBound,
} from "./qq-ingest";

/** 将 YYYY-MM-DD / YYYY-MM-DD HH:mm:ss / ISO / Unix 秒或毫秒解析为秒级时间戳（纯日期按东八区 UTC+8 00:00:00 解析） */
export function parseSinceTimestampSeconds(raw: string | undefined | null): number | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;

	if (/^\d{10}$/.test(trimmed)) {
		const sec = Number(trimmed);
		return Number.isFinite(sec) && sec > 0 ? Math.trunc(sec) : null;
	}
	if (/^\d{13}$/.test(trimmed)) {
		const sec = Math.floor(Number(trimmed) / 1000);
		return Number.isFinite(sec) && sec > 0 ? sec : null;
	}

	const dtMatch = trimmed.match(
		/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+([01]?\d|2[0-3]):([0-5]?\d)(?::([0-5]?\d))?(?:\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i,
	);
	if (!dtMatch?.[1] || !dtMatch[2] || !dtMatch[3]) return null;
	const year = Number.parseInt(dtMatch[1], 10);
	const month = Number.parseInt(dtMatch[2], 10);
	const day = Number.parseInt(dtMatch[3], 10);
	const hour = dtMatch[4] ? Number.parseInt(dtMatch[4], 10) : 0;
	const minute = dtMatch[5] ? Number.parseInt(dtMatch[5], 10) : 0;
	const second = dtMatch[6] ? Number.parseInt(dtMatch[6], 10) : 0;
	const tz = dtMatch[7];

	const check = new Date(Date.UTC(year, month - 1, day));
	if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
		return null;
	}

	if (tz) {
		const normTz = /^z$/i.test(tz) ? "Z" : tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
		const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}${normTz}`;
		const ms = Date.parse(iso);
		if (!Number.isFinite(ms) || ms <= 0) return null;
		return Math.floor(ms / 1000);
	}

	// 无显式时区时统一按东八区（CST / UTC+8）解析，与 NTQQ 桥接层保持一致
	const utcSec = Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000) - 8 * 3600;
	return utcSec > 0 ? utcSec : null;
}

interface CampaignContext {
	tmpDir: string;
	getStatus(): Promise<NtqqStatusSnapshot>;
	resolvePlainDbPath(kind: "msg" | "group", srcDbPath: string): Promise<string>;
}

export async function syncCampaignMessages(
	context: CampaignContext,
	bindings: readonly CampaignNtqqGroupBinding[],

	cwd: string,
	options?: { groupId?: string; limit?: number; force?: boolean; since?: string },
): Promise<NtqqSyncCampaignResult> {
	const targetBindings = options?.groupId
		? bindings.filter((b) => b.groupId === options.groupId?.trim())
		: bindings;
	if (targetBindings.length === 0) {
		throw new Error(
			options?.groupId
				? `当前战役未绑定 QQ 群 ${options.groupId}`
				: "当前战役尚未绑定任何本机 QQ 群，请先在「局势书与台账」点击「绑定 QQ 群」选择要同步的群",
		);
	}

	const { status } = await context.getStatus();
	if (
		!status.ready ||
		!status.resolvedDbDir ||
		!status.resolvedKeyMapPath ||
		!status.pythonPath ||
		!status.assetsDir
	) {
		throw new Error(`本机 NTQQ 只读环境未就绪：${status.missingReasons.join("；")}`);
	}

	const syncState = await loadCampaignSyncState(cwd);
	const floorSinceTs = parseSinceTimestampSeconds(options?.since);
	// 若显式传入的 floorSinceTs 晚于既有增量水位（跨过未拉区间制造空洞），则本次拉取严禁覆写该群水位，
	// 避免后续去掉日期筛选做常规增量同步时永久漏拉中间消息。
	const skippedGapGroups = new Set<string>();
	const specs = targetBindings.map((b) => {
		const existingWm = syncState[b.groupId];
		const wm = options?.force ? undefined : existingWm;
		if (floorSinceTs) {
			if (existingWm && floorSinceTs > existingWm.lastTs) {
				skippedGapGroups.add(b.groupId);
			}
			// 指定日期只读选定窗口。同秒续页保留 rowid，其余情况从起点重扫。
			return `${b.groupId}:${floorSinceTs}:${wm?.lastTs === floorSinceTs ? wm.lastRowid : "0"}`;
		}
		return [
			b.groupId,
			wm?.lastTs ?? 0,
			normalizeDecimalRowid(wm?.lastRowid),
			wm?.backfillCursor ?? "",
			wm?.historySinceTs ?? 0,
		].join(":");
	});

	await mkdir(context.tmpDir, { recursive: true });
	const outJsonPath = join(context.tmpDir, `pull-${randomUUID().slice(0, 8)}.json`);
	const bridgePy = join(status.assetsDir, "wenyou_ntqq_bridge.py");
	const srcMsg = join(status.resolvedDbDir, "nt_msg.db");
	const srcGroup = join(status.resolvedDbDir, "group_info.db");
	const [outMsg, outGroup] = await Promise.all([
		context.resolvePlainDbPath("msg", srcMsg),
		context.resolvePlainDbPath("group", srcGroup),
	]);
	const limit = Math.max(1, Math.min(options?.limit ?? 500, 20_000));

	const argv = [
		"-B",
		bridgePy,
		"pull-messages",
		"--src-msg",
		srcMsg,
		"--out-msg",
		outMsg,
		"--src-group",
		srcGroup,
		"--out-group",
		outGroup,
		"--key-map",
		status.resolvedKeyMapPath,
		"--groups",
		specs.join(","),
		"--out-json",
		outJsonPath,
		"--limit",
		String(limit),
	];
	if (options?.force) argv.push("--force");

	try {
		const run = await runCommandWithTimeout(status.pythonPath, argv, {
			cwd: status.assetsDir,
			timeoutMs: VFS_RUN_TIMEOUT_MS,
		});
		if (run.exitCode !== 0) {
			throw new Error(`NTQQ VFS 同步失败：${(run.stderr || run.stdout).trim() || `exit=${run.exitCode}`}`);
		}
		const parsed = parseBridgePayload<{
			ok: boolean;
			totalExported: number;
			perGroup: Array<{
				groupId: string;
				groupName: string;
				fetchedRows: number;
				exportedMessages: number;
				lastTs: number;
				lastRowid: string | number;
				backfillCursor: string;
				truncated: boolean;
			}>;
			sync: {
				msg?: { elapsedMs?: number; backend?: string; pagesDecrypted?: number; pagesFromWal?: number };
			};
		}>(run.stdout);
		if (!parsed.ok) {
			throw new Error("NTQQ VFS 同步未返回成功状态");
		}

		const payload = parseJsonWithBom<{ messages?: BridgeExportedMessage[] }>(
			await readFile(outJsonPath, "utf8"),
		);
		const exported = Array.isArray(payload.messages) ? payload.messages : [];
		const sinceBound = options?.since ? normalizeDateBound(options.since, "since") : undefined;
		const filteredExported =
			floorSinceTs || sinceBound
				? exported.filter((msg) => {
						const msgTs = Number(msg.ts);
						if (floorSinceTs && Number.isFinite(msgTs) && msgTs > 0) {
							return msgTs >= floorSinceTs;
						}
						if (sinceBound) {
							return matchesDateBound(msg.timestamp, sinceBound, "since");
						}
						return true;
					})
				: exported;
		const bindingByGid = new Map(targetBindings.map((b) => [b.groupId, b]));

		const ingestRes = await ingestExternalMessages(
			cwd,
			filteredExported.map((msg) => {
				const binding = bindingByGid.get(msg.groupId);
				return {
					sourceId: msg.sourceId,
					groupId: msg.groupId,
					groupName: binding?.groupName || msg.groupName || msg.groupId,
					role: binding?.role,
					sender: msg.sender,
					...(msg.senderId ? { senderId: msg.senderId } : {}),
					timestamp: msg.timestamp,
					text: msg.text,
					sourceTag: `ntqq://group/${msg.groupId}`,
				};
			}),
		);

		const nowIso = new Date().toISOString();
		const nextSyncState: CampaignNtqqSyncState = { ...syncState };
		const groupDetails: NtqqSyncGroupDetail[] = parsed.perGroup.map((g) => {
			const nextLastTs =
				Number.isFinite(Number(g.lastTs)) && Number(g.lastTs) > 0 ? Math.trunc(Number(g.lastTs)) : 0;
			const nextLastRowid = normalizeDecimalRowid(g.lastRowid);
			const prev = syncState[g.groupId];
			// 同群战役共用明文库，各自入库成功后才能推进补采游标。临时按日期查询和强制回看不消费它。
			const incremental = !options?.force && !floorSinceTs;
			if (prev && incremental && g.backfillCursor !== prev.backfillCursor) {
				nextSyncState[g.groupId] = { ...prev, backfillCursor: g.backfillCursor };
			}
			if (g.fetchedRows > 0 && nextLastTs > 0 && !skippedGapGroups.has(g.groupId)) {
				const prevRowid = prev ? normalizeDecimalRowid(prev.lastRowid) : "0";
				const shouldAdvance =
					!prev ||
					nextLastTs > prev.lastTs ||
					(nextLastTs === prev.lastTs && BigInt(nextLastRowid) >= BigInt(prevRowid));
				if (shouldAdvance) {
					nextSyncState[g.groupId] = {
						lastTs: nextLastTs,
						lastRowid: nextLastRowid,
						lastSyncedAt: nowIso,
						backfillCursor: !prev || incremental ? g.backfillCursor : prev.backfillCursor,
						historySinceTs: prev ? prev.historySinceTs : (floorSinceTs ?? 0),
					};
				}
			}
			const counts = ingestRes.perGroupCounts[g.groupId] ?? { newlyIngested: 0, skippedDuplicates: 0 };
			return {
				groupId: g.groupId,
				groupName: bindingByGid.get(g.groupId)?.groupName || g.groupName,
				fetchedRows: g.fetchedRows,
				exportedMessages: g.exportedMessages,
				newlyIngested: counts.newlyIngested,
				skippedDuplicates: counts.skippedDuplicates,
				lastTs: nextLastTs,
				lastRowid: nextLastRowid,
				truncated: g.truncated,
			};
		});
		await atomicWriteJson(campaignSyncStatePath(cwd), nextSyncState);

		const allEvidence = await loadEvidenceRecords(cwd);
		const cursors = await loadCursors(cwd);
		const unreported = computeUnreportedMessages(allEvidence, cursors);

		return {
			cwd,
			newlyIngested: ingestRes.newlyIngested,
			skippedDuplicates: ingestRes.skippedDuplicates,
			totalEvidenceCount: ingestRes.totalEvidenceCount,
			unreportedCount: unreported.length,
			elapsedMs: Number(parsed.sync?.msg?.elapsedMs ?? 0),
			backend: parsed.sync?.msg?.backend ?? "",
			pagesDecrypted: Number(parsed.sync?.msg?.pagesDecrypted ?? 0),
			pagesFromWal: Number(parsed.sync?.msg?.pagesFromWal ?? 0),
			groups: groupDetails,
		};
	} finally {
		await rm(outJsonPath, { force: true }).catch(() => undefined);
	}
}
