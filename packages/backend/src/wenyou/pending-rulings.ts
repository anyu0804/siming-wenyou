import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	PendingRulingItem,
	PendingRulingStatus,
	RollingLedgerEntry,
	SituationBriefing,
} from "@percho/shared";
import { atomicWriteArtifact } from "./artifact-write";
import type { WenyouService } from "./service";

/** 待裁定信箱持久化文件（02-局势简报与台账/pending-rulings.json）；自动聚合项不入盘，只落人工裁定覆盖 */
interface PendingRulingManualItem {
	id: string;
	title: string;
	detail: string;
	faction?: string;
	turnLabel?: string;
	sourceRefs: string[];
	createdAt: string;
	status: PendingRulingStatus;
	resolutionNote?: string;
	resolvedAt?: string;
}

interface PendingRulingsStoreFile {
	version: 1;
	manualItems: PendingRulingManualItem[];
	resolutions: Record<string, { status: PendingRulingStatus; note?: string; resolvedAt?: string }>;
}

/** 自动聚合待裁定条目（确定性稳定 ID）；人工裁定结果通过 resolutions 覆盖，绝不改写原始局势书与台账 */
export function aggregatePendingRulingItems(
	store: PendingRulingsStoreFile,
	briefings: readonly SituationBriefing[],
	rollingLedger: readonly RollingLedgerEntry[],
): PendingRulingItem[] {
	const items: PendingRulingItem[] = [];
	for (const briefing of briefings) {
		for (const [idx, item] of briefing.progressItems.entries()) {
			if (item.status !== "pending_roll" && item.status !== "blocked") continue;
			items.push({
				id: `briefing-progress:${briefing.id}:${idx}`,
				origin: "briefing_progress",
				originLabel: item.status === "pending_roll" ? "待掷骰" : "受阻",
				title: item.title,
				detail: item.detail,
				turnLabel: briefing.turnLabel,
				sourceRefs: [...item.sourceRefs],
				createdAt: briefing.createdAt,
				status: "pending",
			});
		}
		for (const [idx, check] of briefing.intelChecks.entries()) {
			if (check.reliability !== "unconfirmed_draft") continue;
			items.push({
				id: `briefing-intel:${briefing.id}:${idx}`,
				origin: "briefing_intel",
				originLabel: "未定案草案",
				title: check.claim,
				detail: check.verdict,
				turnLabel: briefing.turnLabel,
				sourceRefs: [...check.sourceRefs],
				createdAt: briefing.createdAt,
				status: "pending",
			});
		}
	}
	for (const entry of rollingLedger) {
		if (entry.category !== "unconfirmed_draft" && !entry.tag.includes("未定案草案")) continue;
		items.push({
			id: `ledger:${entry.id}`,
			origin: "ledger_draft",
			originLabel: "台账草案",
			title: entry.summary.replace(/^\[未定案草案\]\s*/, ""),
			detail: entry.summary,
			...(entry.faction ? { faction: entry.faction } : {}),
			sourceRefs: [...entry.sourceRefs],
			createdAt: entry.updatedAt,
			status: "pending",
		});
	}
	for (const manual of store.manualItems) {
		items.push({
			id: manual.id,
			origin: "manual",
			originLabel: "手动登记",
			title: manual.title,
			detail: manual.detail,
			...(manual.faction ? { faction: manual.faction } : {}),
			...(manual.turnLabel ? { turnLabel: manual.turnLabel } : {}),
			sourceRefs: [...manual.sourceRefs],
			createdAt: manual.createdAt,
			status: manual.status,
			...(manual.status === "pending" ? {} : { resolutionNote: manual.resolutionNote }),
			...(manual.status === "pending" || !manual.resolvedAt ? {} : { resolvedAt: manual.resolvedAt }),
		});
	}
	const withResolution = items.map((item) => {
		if (item.origin === "manual") return item;
		const resolution = store.resolutions[item.id];
		if (!resolution) return item;
		return {
			...item,
			status: resolution.status,
			...(resolution.status === "pending" || !resolution.note ? {} : { resolutionNote: resolution.note }),
			...(resolution.status === "pending" || !resolution.resolvedAt
				? {}
				: { resolvedAt: resolution.resolvedAt }),
		};
	});
	const rank = (status: PendingRulingStatus) => (status === "pending" ? 0 : 1);
	return withResolution.sort(
		(a, b) =>
			rank(a.status) - rank(b.status) ||
			(b.createdAt || "").localeCompare(a.createdAt || "") ||
			a.id.localeCompare(b.id),
	);
}

function pendingRulingsPath(cwd: string): string {
	return join(cwd, "02-局势简报与台账", "pending-rulings.json");
}

/** 读取待裁定信箱存档；文件不存在或损坏时安全回退为空结构，绝不影响原始局势书与台账 */
async function loadPendingRulingsStore(cwd: string): Promise<PendingRulingsStoreFile> {
	const file = pendingRulingsPath(cwd);
	if (!existsSync(file)) return { version: 1, manualItems: [], resolutions: {} };
	try {
		const raw = JSON.parse(
			(await readFile(file, "utf8")).replace(/^\uFEFF/, ""),
		) as Partial<PendingRulingsStoreFile> | null;
		const manualItems = Array.isArray(raw?.manualItems)
			? raw.manualItems.filter((item): item is PendingRulingManualItem =>
					Boolean(
						item && typeof item === "object" && typeof item.id === "string" && typeof item.title === "string",
					),
				)
			: [];
		const resolutions: PendingRulingsStoreFile["resolutions"] = {};
		if (raw?.resolutions && typeof raw.resolutions === "object" && !Array.isArray(raw.resolutions)) {
			for (const [id, resolution] of Object.entries(raw.resolutions)) {
				if (
					resolution &&
					typeof resolution === "object" &&
					(resolution.status === "pending" ||
						resolution.status === "resolved" ||
						resolution.status === "dismissed")
				) {
					resolutions[id] = {
						status: resolution.status,
						...(typeof resolution.note === "string" && resolution.note ? { note: resolution.note } : {}),
						...(typeof resolution.resolvedAt === "string" && resolution.resolvedAt
							? { resolvedAt: resolution.resolvedAt }
							: {}),
					};
				}
			}
		}
		return { version: 1, manualItems, resolutions };
	} catch {
		return { version: 1, manualItems: [], resolutions: {} };
	}
}

async function savePendingRulingsStore(cwd: string, store: PendingRulingsStoreFile): Promise<void> {
	await atomicWriteArtifact(
		pendingRulingsPath(cwd),
		`${JSON.stringify({ version: 1, manualItems: store.manualItems, resolutions: store.resolutions }, null, 2)}\n`,
	);
}

/** 聚合局势书待掷骰/受阻、未定案情报、台账草案与手动登记为统一待裁定列表 */
export async function buildPendingRulings(
	cwd: string,
	briefings: readonly SituationBriefing[],
	rollingLedger: readonly RollingLedgerEntry[],
): Promise<PendingRulingItem[]> {
	const store = await loadPendingRulingsStore(cwd);
	return aggregatePendingRulingItems(store, briefings, rollingLedger);
}

export function preparePendingRuling(input: Parameters<WenyouService["addPendingRuling"]>[1]) {
	const title = input.title.trim();
	if (!title) throw new Error("待裁定事项标题不能为空");
	const sourceRefs = [
		...new Set((input.sourceRefs ?? []).map((ref) => ref.trim().replace(/^\[|\]$/g, "")).filter(Boolean)),
	];
	const detail = input.detail?.trim() ?? "";
	const faction = input.faction?.trim() ?? "";
	const turnLabel = input.turnLabel?.trim() ?? "";

	return { title, detail, sourceRefs, faction, turnLabel };
}

export async function appendPendingRuling(
	cwd: string,
	{ title, detail, sourceRefs, faction, turnLabel }: ReturnType<typeof preparePendingRuling>,
): Promise<PendingRulingItem> {
	const store = await loadPendingRulingsStore(cwd);
	const createdAt = new Date().toISOString();
	const id = `manual:${randomUUID().slice(0, 12)}`;
	const manual: PendingRulingManualItem = {
		id,
		title,
		detail,
		...(faction ? { faction } : {}),
		...(turnLabel ? { turnLabel } : {}),
		sourceRefs,
		createdAt,
		status: "pending",
	};
	store.manualItems.push(manual);
	await savePendingRulingsStore(cwd, store);

	return {
		id,
		origin: "manual",
		originLabel: "手动登记",
		title,
		detail,
		...(faction ? { faction } : {}),
		...(turnLabel ? { turnLabel } : {}),
		sourceRefs,
		createdAt,
		status: "pending",
	};
}

export async function storePendingResolution(
	cwd: string,
	id: string,
	status: PendingRulingStatus,
	note: string,
): Promise<void> {
	const store = await loadPendingRulingsStore(cwd);
	const now = new Date().toISOString();
	const manual = store.manualItems.find((item) => item.id === id);
	if (manual) {
		manual.status = status;
		if (status === "pending") {
			delete manual.resolutionNote;
			delete manual.resolvedAt;
		} else {
			if (note) manual.resolutionNote = note;
			else delete manual.resolutionNote;
			manual.resolvedAt = now;
		}
	} else if (status === "pending") {
		delete store.resolutions[id];
	} else {
		store.resolutions[id] = {
			status,
			...(note ? { note } : {}),
			resolvedAt: now,
		};
	}
	await savePendingRulingsStore(cwd, store);
}
