import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RollingLedgerCategory, RollingLedgerEntry, RollingLedgerNumericChange } from "@percho/shared";
import { atomicWriteArtifact } from "./artifact-write";
import { assertRealTargetInsideWorkspace } from "./vault-paths";
import { isMissingWorldFile } from "./world-state-transaction";

export function serializeRollingLedger(entries: readonly RollingLedgerEntry[]): string {
	const normalized = entries.map((entry) => ({
		...entry,
		tag: entry.category === "unconfirmed_draft" ? "[未定案草案]" : entry.tag || `[${entry.category}]`,
	}));
	return `${JSON.stringify({ version: 1, entries: normalized }, null, 2)}\n`;
}

export async function loadRollingLedger(
	cwd: string,
	options?: { strict?: boolean },
): Promise<RollingLedgerEntry[]> {
	const file = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
	try {
		if (options?.strict) await assertRealTargetInsideWorkspace(cwd, file);
		const text = await readFile(file, "utf8");
		const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as { entries?: unknown[] } | unknown[];
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : null;
		if (!list) {
			if (options?.strict) throw new Error("台账条目列表格式无效");
			return [];
		}
		const out: RollingLedgerEntry[] = [];
		for (const rawEntry of list) {
			if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
				if (options?.strict) throw new Error("台账含有格式无效的条目");
				continue;
			}
			const entry = rawEntry as Partial<RollingLedgerEntry>;
			const category = typeof entry.category === "string" && entry.category ? entry.category : "fact";
			const tag =
				category === "unconfirmed_draft"
					? "[未定案草案]"
					: typeof entry.tag === "string" && entry.tag
						? entry.tag
						: `[${category}]`;
			out.push({
				id: typeof entry.id === "string" && entry.id ? entry.id : `ledger-${out.length + 1}`,
				category: category as RollingLedgerCategory,
				tag,
				...(typeof entry.faction === "string" && entry.faction ? { faction: entry.faction } : {}),
				summary: typeof entry.summary === "string" ? entry.summary : "",
				updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
				sourceRefs: Array.isArray(entry.sourceRefs)
					? entry.sourceRefs.filter((r): r is string => typeof r === "string")
					: [],
				...(Array.isArray(entry.numericChanges) && entry.numericChanges.length > 0
					? {
							numericChanges: entry.numericChanges.filter((c): c is RollingLedgerNumericChange =>
								Boolean(
									c &&
										typeof c === "object" &&
										typeof c.targetId === "string" &&
										typeof c.metric === "string" &&
										Number.isFinite(Number(c.before)) &&
										Number.isFinite(Number(c.after)),
								),
							),
						}
					: {}),
			});
		}
		return out;
	} catch (error) {
		if (options?.strict && !isMissingWorldFile(error)) {
			throw new Error("rolling-ledger.json 无法读取或解析，已保留原文件", { cause: error });
		}
		return [];
	}
}

export async function saveRollingLedger(cwd: string, entries: RollingLedgerEntry[]): Promise<void> {
	const file = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
	await atomicWriteArtifact(file, serializeRollingLedger(entries));
}
