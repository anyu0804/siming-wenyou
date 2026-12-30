import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { WENYOU_STANDARD_DIRS } from "@percho/shared";
import { readArtifactJson } from "./artifact-store";
import { atomicWriteArtifact, slugSafe } from "./artifact-write";
import { loadCursors } from "./qq-ingest";
import { normalizeScenarioScope } from "./scenario-scope";
import type { WenyouService } from "./service";

export interface ParsedCampaignManifest {
	worldId: string;
	title: string;
	currentEra?: string;
}

export async function initializeCampaignFiles(
	cwd: string,
	options?: Parameters<WenyouService["initCampaign"]>[1],
): Promise<void> {
	for (const dir of WENYOU_STANDARD_DIRS) {
		await mkdir(join(cwd, dir), { recursive: true });
	}
	await mkdir(join(cwd, "02-局势简报与台账", "briefings"), { recursive: true });

	const manifestPath = join(cwd, "manifest.json");
	const worldTitle = options?.worldTitle?.trim() || basename(cwd) || "新建推演战役";
	const currentEra = options?.currentEra?.trim() || "第一回合";
	const scenarioScope = options?.scenarioScope && normalizeScenarioScope(options.scenarioScope);
	if (scenarioScope && existsSync(manifestPath)) {
		throw new Error("请在新世界启用分本整理，旧世界档案不会被覆盖");
	}
	if (!existsSync(manifestPath)) {
		const manifest = {
			schemaVersion: 1,
			worldId: slugSafe(worldTitle).toLowerCase(),
			title: worldTitle,
			currentEra,
			updatedAt: new Date().toISOString(),
			branches: [{ id: "main", title: "主线", currentEra }],
			bindings: [],
		};
		await atomicWriteArtifact(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	}

	if (scenarioScope) {
		await atomicWriteArtifact(
			join(cwd, ".wenyou", "scenario-scope.json"),
			`${JSON.stringify(scenarioScope)}\n`,
		);
	}

	const ledgerPath = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
	if (!existsSync(ledgerPath)) {
		await atomicWriteArtifact(ledgerPath, `${JSON.stringify({ version: 1, entries: [] }, null, 2)}\n`);
	}

	const cursorsFile = join(cwd, ".wenyou", "cursors.json");
	if (!existsSync(cursorsFile)) {
		await atomicWriteArtifact(cursorsFile, `${JSON.stringify({ version: 1, groups: {} }, null, 2)}\n`);
	}
}

export async function readManifest(cwd: string): Promise<ParsedCampaignManifest | null> {
	const file = join(cwd, "manifest.json");
	if (!existsSync(file)) return null;
	try {
		const raw = (await readArtifactJson(file)) as {
			worldId?: string;
			title?: string;
			currentEra?: string;
			branches?: Array<{
				currentEra?: string;
			}>;
		};
		const firstBranch = raw.branches?.[0];
		return {
			worldId: raw.worldId || slugSafe(basename(cwd)),
			title: raw.title || basename(cwd),
			currentEra: raw.currentEra ?? firstBranch?.currentEra,
		};
	} catch {
		return null;
	}
}

export async function isCampaignWorkspace(cwd: string): Promise<boolean> {
	return (
		existsSync(join(cwd, "manifest.json")) ||
		existsSync(join(cwd, ".wenyou")) ||
		existsSync(join(cwd, "00-群聊收集")) ||
		existsSync(join(cwd, "02-局势简报与台账"))
	);
}

/**
 * 轻量读取工作区极简单行态势头（<= 80 字）：
 * 仅读 manifest.json + .wenyou/cursors.json + 简报目录文件名，绝不扫描 evidence.jsonl。
 */
export async function readLightweightStatusLine(cwd: string): Promise<string | null> {
	if (!(await isCampaignWorkspace(cwd))) return null;
	const [manifest, cursors] = await Promise.all([readManifest(cwd), loadCursors(cwd)]);
	let totalIngested = 0;
	let unreportedCount = 0;
	for (const cur of Object.values(cursors)) {
		totalIngested += Math.max(0, Number(cur.totalIngested) || 0);
		unreportedCount += Math.max(0, Number(cur.unreportedCount) || 0);
	}
	let latestBriefingId: string | null = null;
	const briefingsDir = join(cwd, "02-局势简报与台账", "briefings");
	if (existsSync(briefingsDir)) {
		try {
			const entries = await readdir(briefingsDir, { withFileTypes: true });
			let bestNum = -1;
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				const m = entry.name.match(/^(briefing-(\d+))/);
				if (m?.[1] && m[2]) {
					const n = Number.parseInt(m[2], 10);
					if (Number.isFinite(n) && n > bestNum) {
						bestNum = n;
						latestBriefingId = m[1];
					}
				}
			}
		} catch {
			// ignore unreadable briefings dir
		}
	}
	const title = (manifest?.title || basename(cwd) || "文游战役").replace(/\s+/g, " ").trim().slice(0, 16);
	const era = (manifest?.currentEra || "未定").replace(/\s+/g, " ").trim().slice(0, 12);
	const line = `[司命态] ${title}｜${era}｜消息${totalIngested}(未报${unreportedCount})｜简报${latestBriefingId ?? "无"}`;
	return line.length <= 80 ? line : line.slice(0, 80);
}
