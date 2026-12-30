import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { NtqqLocalConfig } from "@percho/shared";
import {
	extractQqUinFromDbDir,
	normalizeQqUin,
	QQ_UIN_RE,
	resolveCustomDbDirCandidate,
} from "./ntqq-discovery";
import { parseJsonWithBom } from "./ntqq-storage";

function pathContainsDirSegment(dirPath: string, segment: string): boolean {
	const parts = dirPath.split(/[\\/]+/).filter(Boolean);
	return parts.includes(segment);
}

export function dbDirBelongsToDifferentQq(
	dbDir: string,
	targetQqUin: string,
	previousQqUin?: string | null,
): boolean {
	const parts = dbDir.split(/[\\/]+/).filter(Boolean);
	if (previousQqUin && previousQqUin !== targetQqUin && parts.includes(previousQqUin)) {
		return true;
	}
	for (let i = 0; i < parts.length - 1; i += 1) {
		const seg = parts[i];
		const next = parts[i + 1];
		if (seg && next && QQ_UIN_RE.test(seg) && next.toLowerCase() === "nt_qq" && seg !== targetQqUin) {
			return true;
		}
	}
	return false;
}

export function defaultNtqqDataDir(): string {
	const envDir = process.env.WENYOU_NTQQ_DATA_DIR?.trim();
	if (envDir) return resolve(envDir);
	try {
		const agentDir = getAgentDir();
		if (agentDir) return join(dirname(agentDir), "ntqq");
	} catch {
		// fall back to homedir
	}
	return join(homedir(), ".wenyou-pro", "ntqq");
}

export function defaultNtqqAssetsDir(): string | null {
	const envDir = process.env.WENYOU_NTQQ_ASSETS_DIR?.trim();
	if (envDir && existsSync(envDir)) return resolve(envDir);
	const candidates = [
		resolve(process.cwd(), "resources/ntqq-vfs"),
		resolve(process.cwd(), "packages/desktop/resources/ntqq-vfs"),
	];
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "wenyou_ntqq_bridge.py"))) return candidate;
	}
	return null;
}

function normalizeOptionalPath(raw: string | null | undefined): string | null {
	if (raw == null) return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export async function loadNtqqConfig(configPath: string): Promise<NtqqLocalConfig> {
	if (!existsSync(configPath)) {
		return { qqUin: null, dbDir: null, keyMapPath: null, pythonPath: null };
	}
	try {
		const raw = parseJsonWithBom<Partial<NtqqLocalConfig>>(await readFile(configPath, "utf8"));
		return {
			qqUin: typeof raw.qqUin === "string" && QQ_UIN_RE.test(raw.qqUin.trim()) ? raw.qqUin.trim() : null,
			dbDir: normalizeOptionalPath(raw.dbDir),
			keyMapPath: normalizeOptionalPath(raw.keyMapPath),
			pythonPath: normalizeOptionalPath(raw.pythonPath),
		};
	} catch {
		return { qqUin: null, dbDir: null, keyMapPath: null, pythonPath: null };
	}
}

export function mergeNtqqConfig(current: NtqqLocalConfig, patch: Partial<NtqqLocalConfig>): NtqqLocalConfig {
	let nextQqUin = patch.qqUin !== undefined ? normalizeQqUin(patch.qqUin) : current.qqUin;
	let nextDbDir: string | null;
	if (patch.dbDir !== undefined) {
		nextDbDir = patch.dbDir ? resolveCustomDbDirCandidate(patch.dbDir, nextQqUin) : null;
		if (!nextQqUin && nextDbDir) {
			const inferredUin = extractQqUinFromDbDir(nextDbDir);
			if (inferredUin) {
				nextQqUin = inferredUin;
			}
		}
	} else if (
		patch.qqUin !== undefined &&
		current.dbDir &&
		(nextQqUin
			? dbDirBelongsToDifferentQq(current.dbDir, nextQqUin, current.qqUin)
			: Boolean(current.qqUin && pathContainsDirSegment(current.dbDir, current.qqUin)))
	) {
		// 切换或清空 QQ 号且未显式传入 dbDir 时，自动解绑旧 QQ 号专属目录以便重新定位新账号 nt_db
		nextDbDir = null;
	} else {
		nextDbDir = current.dbDir;
	}
	return {
		qqUin: nextQqUin,
		dbDir: nextDbDir,
		keyMapPath: patch.keyMapPath !== undefined ? normalizeOptionalPath(patch.keyMapPath) : current.keyMapPath,
		pythonPath: patch.pythonPath !== undefined ? normalizeOptionalPath(patch.pythonPath) : current.pythonPath,
	};
}
