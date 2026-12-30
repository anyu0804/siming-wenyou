import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CampaignNtqqGroupBinding, GroupRole } from "@percho/shared";
import { atomicWriteJson, parseJsonWithBom } from "./ntqq-storage";
import type { CampaignNtqqSyncState, CampaignNtqqSyncWatermark } from "./ntqq-types";

const GROUP_ID_RE = /^\d{5,15}$/;

/** 将历史 number 或十进制字符串 rowid 无损规范化为十进制数字字符串，非法值回退 "0" */
export function normalizeDecimalRowid(raw: unknown): string {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (/^\d+$/.test(trimmed)) {
			return BigInt(trimmed).toString(10);
		}
		return "0";
	}
	if (typeof raw === "number") {
		if (Number.isFinite(raw) && Number.isInteger(raw) && raw >= 0) {
			return BigInt(raw).toString(10);
		}
		return "0";
	}
	if (typeof raw === "bigint" && raw >= 0n) {
		return raw.toString(10);
	}
	return "0";
}

function parseRole(raw: unknown): GroupRole {
	if (raw === "main" || raw === "dice" || raw === "cabinet" || raw === "diplomacy" || raw === "other") {
		return raw;
	}
	return "other";
}

function campaignBindingsPath(cwd: string): string {
	return join(cwd, ".wenyou", "ntqq-groups.json");
}

export function campaignSyncStatePath(cwd: string): string {
	return join(cwd, ".wenyou", "ntqq-sync-state.json");
}

export async function getCampaignBindings(cwd: string): Promise<CampaignNtqqGroupBinding[]> {
	const file = campaignBindingsPath(cwd);
	if (!existsSync(file)) return [];
	try {
		const raw = parseJsonWithBom<{ groups?: unknown[] } | CampaignNtqqGroupBinding[]>(
			await readFile(file, "utf8"),
		);
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.groups) ? raw.groups : [];
		const out: CampaignNtqqGroupBinding[] = [];
		const seen = new Set<string>();
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const gid = typeof rec.groupId === "string" ? rec.groupId.trim() : "";
			if (!GROUP_ID_RE.test(gid) || seen.has(gid)) continue;
			seen.add(gid);
			const role = parseRole(rec.role);
			out.push({
				groupId: gid,
				...(typeof rec.groupName === "string" && rec.groupName.trim()
					? { groupName: rec.groupName.trim() }
					: {}),
				role,
			});
		}
		return out;
	} catch {
		return [];
	}
}

export async function saveCampaignBindings(
	cwd: string,
	bindings: readonly CampaignNtqqGroupBinding[],
): Promise<CampaignNtqqGroupBinding[]> {
	const clean: CampaignNtqqGroupBinding[] = [];
	const seen = new Set<string>();
	for (const item of bindings) {
		const gid = String(item.groupId ?? "").trim();
		if (!GROUP_ID_RE.test(gid)) {
			throw new Error(`非法 QQ 群号：${gid || "空"}（应为 5～15 位数字）`);
		}
		if (seen.has(gid)) continue;
		seen.add(gid);
		const role = parseRole(item.role);
		clean.push({
			groupId: gid,
			...(item.groupName?.trim() ? { groupName: item.groupName.trim() } : {}),
			role,
		});
	}
	await atomicWriteJson(campaignBindingsPath(cwd), { version: 1, groups: clean });
	return clean;
}

export async function loadCampaignSyncState(cwd: string): Promise<CampaignNtqqSyncState> {
	const file = campaignSyncStatePath(cwd);
	if (!existsSync(file)) return {};
	try {
		const raw = parseJsonWithBom<Record<string, Partial<CampaignNtqqSyncWatermark>>>(
			await readFile(file, "utf8"),
		);
		const out: CampaignNtqqSyncState = {};
		for (const [gid, entry] of Object.entries(raw)) {
			if (!GROUP_ID_RE.test(gid) || !entry || typeof entry !== "object") continue;
			const parsedTs = Number(entry.lastTs);
			out[gid] = {
				lastTs: Number.isFinite(parsedTs) && parsedTs >= 0 ? Math.trunc(parsedTs) : 0,
				lastRowid: normalizeDecimalRowid(entry.lastRowid),
				lastSyncedAt: typeof entry.lastSyncedAt === "string" ? entry.lastSyncedAt : "",
				backfillCursor:
					typeof entry.backfillCursor === "string" && /^[A-F0-9]{16}-\d{1,16}$/.test(entry.backfillCursor)
						? entry.backfillCursor
						: undefined,
				historySinceTs:
					typeof entry.historySinceTs === "number" && Number.isSafeInteger(entry.historySinceTs)
						? entry.historySinceTs
						: 0,
			};
		}
		return out;
	} catch {
		return {};
	}
}
