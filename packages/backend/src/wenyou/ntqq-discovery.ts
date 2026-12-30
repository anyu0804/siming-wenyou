import { type Dirent, existsSync, readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { NtqqDetectedAccount } from "@percho/shared";
import { pathDedupKey } from "./ntqq-platform";
import { readNtqqDbSaltHex } from "./ntqq-storage";
import type { AutoDetectNtqqDbDirOptions } from "./ntqq-types";
import {
	probeWindowsDriveTemplates,
	readQqUserDataRootsFromIni,
	readWindowsUserShellFoldersCached,
} from "./ntqq-windows";

export const QQ_UIN_RE = /^\d{5,12}$/;

function hasNtqqDbFiles(dir: string): boolean {
	return existsSync(join(dir, "nt_msg.db")) || existsSync(join(dir, "group_info.db"));
}

export function normalizeQqUin(raw: string | null | undefined): string | null {
	if (raw == null) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (!QQ_UIN_RE.test(trimmed)) {
		throw new Error("QQ 号应为 5～12 位纯数字");
	}
	return trimmed;
}

/** 从类似 .../<5-12位QQ号>/nt_qq/nt_db 的路径中反推 QQ 号 */
export function extractQqUinFromDbDir(dbDir: string): string | null {
	const parts = dbDir.split(/[\\/]+/).filter(Boolean);
	for (let i = 0; i <= parts.length - 3; i += 1) {
		const uin = parts[i];
		const ntQq = parts[i + 1];
		const ntDb = parts[i + 2];
		if (
			uin &&
			ntQq &&
			ntDb &&
			QQ_UIN_RE.test(uin) &&
			ntQq.toLowerCase() === "nt_qq" &&
			ntDb.toLowerCase() === "nt_db"
		) {
			return uin;
		}
	}
	return null;
}

function getNtqqDbDirMtimeMs(dir: string): { hasMsgDb: boolean; hasGroupDb: boolean; mtimeMs: number } {
	const msgDbPath = join(dir, "nt_msg.db");
	const groupDbPath = join(dir, "group_info.db");
	const hasMsgDb = existsSync(msgDbPath);
	const hasGroupDb = existsSync(groupDbPath);
	let mtimeMs = 0;
	for (const p of [msgDbPath, `${msgDbPath}-wal`, groupDbPath, `${groupDbPath}-wal`]) {
		if (!existsSync(p)) continue;
		try {
			const st = statSync(p);
			if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
		} catch {
			// ignore stat error
		}
	}
	return { hasMsgDb, hasGroupDb, mtimeMs };
}

function resolveUnderTencentFilesRoot(rootDir: string, qqUin?: string | null): string | null {
	const normalizedUin = qqUin?.trim();
	if (normalizedUin && QQ_UIN_RE.test(normalizedUin)) {
		const direct = join(rootDir, normalizedUin, "nt_qq", "nt_db");
		if (hasNtqqDbFiles(direct)) return direct;
	}
	try {
		const entries = readdirSync(rootDir, { withFileTypes: true });
		const matches: Array<{ dir: string; hasMsgDb: boolean; mtimeMs: number; name: string }> = [];
		for (const entry of entries) {
			if (!QQ_UIN_RE.test(entry.name)) continue;
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			const candidate = join(rootDir, entry.name, "nt_qq", "nt_db");
			const info = getNtqqDbDirMtimeMs(candidate);
			if (!info.hasMsgDb && !info.hasGroupDb) continue;
			matches.push({ dir: candidate, hasMsgDb: info.hasMsgDb, mtimeMs: info.mtimeMs, name: entry.name });
		}
		if (matches.length > 0) {
			matches.sort((a, b) => {
				if (a.hasMsgDb !== b.hasMsgDb) return a.hasMsgDb ? -1 : 1;
				if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
				return a.name.localeCompare(b.name);
			});
			return matches[0]?.dir ?? null;
		}
	} catch {
		// ignore unreadable rootDir
	}
	return null;
}

/** 规范化用户手选目录：允许选到外层根、Tencent Files、<QQ号>、nt_qq / nt_qq_<hash>、nt_data 或 nt_db 任意一层，自动智能定位到 nt_db */
export function resolveCustomDbDirCandidate(rawDir: string, qqUin?: string | null): string {
	const trimmed = rawDir.trim();
	if (!trimmed) return trimmed;
	if (hasNtqqDbFiles(trimmed)) {
		return trimmed;
	}
	const underNtDb = join(trimmed, "nt_db");
	if (hasNtqqDbFiles(underNtDb)) {
		return underNtDb;
	}
	const underNtQq = join(trimmed, "nt_qq", "nt_db");
	if (hasNtqqDbFiles(underNtQq)) {
		return underNtQq;
	}
	// 用户误选到与 nt_db 同级的 nt_data 时，自动检查同级 ../nt_db
	if (basename(trimmed).toLowerCase() === "nt_data") {
		const siblingNtDb = join(dirname(trimmed), "nt_db");
		if (hasNtqqDbFiles(siblingNtDb)) {
			return siblingNtDb;
		}
	}
	// macOS / Linux 版 NTQQ 哈希目录结构：<dir>/nt_qq_<hash>/nt_db
	try {
		const entries = readdirSync(trimmed, { withFileTypes: true });
		const matches: Array<{ dir: string; hasMsgDb: boolean; mtimeMs: number; name: string }> = [];
		for (const entry of entries) {
			if (!entry.name.startsWith("nt_qq")) continue;
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			const candidate = join(trimmed, entry.name, "nt_db");
			const msgDbPath = join(candidate, "nt_msg.db");
			const groupDbPath = join(candidate, "group_info.db");
			if (existsSync(msgDbPath)) {
				let mtimeMs = 0;
				try {
					mtimeMs = statSync(msgDbPath).mtimeMs;
				} catch {
					mtimeMs = 0;
				}
				matches.push({ dir: candidate, hasMsgDb: true, mtimeMs, name: entry.name });
			} else if (existsSync(groupDbPath)) {
				let mtimeMs = 0;
				try {
					mtimeMs = statSync(groupDbPath).mtimeMs;
				} catch {
					mtimeMs = 0;
				}
				matches.push({ dir: candidate, hasMsgDb: false, mtimeMs, name: entry.name });
			}
		}
		if (matches.length > 0) {
			matches.sort((a, b) => {
				if (a.hasMsgDb !== b.hasMsgDb) return a.hasMsgDb ? -1 : 1;
				if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
				return a.name.localeCompare(b.name);
			});
			if (matches[0]) return matches[0].dir;
		}
	} catch {
		// ignore unreadable dir and fall back to original path
	}
	// 用户选到 Tencent Files 目录本身：<dir>/<qqUin>/nt_qq/nt_db
	const underSelf = resolveUnderTencentFilesRoot(trimmed, qqUin);
	if (underSelf) return underSelf;
	// 用户选到外层根目录（如 D:\、D:\Documents、D:\QQData）：<dir>/Tencent Files/...
	const nestedTencentFiles = join(trimmed, "Tencent Files");
	if (existsSync(nestedTencentFiles)) {
		const underNested = resolveUnderTencentFilesRoot(nestedTencentFiles, qqUin);
		if (underNested) return underNested;
	}
	return trimmed;
}

export async function autoDetectNtqqDbDir(
	qqUin: string,
	options?: AutoDetectNtqqDbDirOptions,
): Promise<string | null> {
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const allowSystemProbe = platform === "win32" && options?.homeDir === undefined;
	const seen = new Set<string>();

	const probeCandidate = (candidate: string): string | null => {
		const key = pathDedupKey(candidate, platform);
		if (seen.has(key)) return null;
		seen.add(key);
		return hasNtqqDbFiles(candidate) ? candidate : null;
	};

	if (platform === "win32") {
		const bases = await getNtqqRootCandidates(platform, home, env, allowSystemProbe);
		for (const base of bases) {
			const hit = probeCandidate(join(base, qqUin, "nt_qq", "nt_db"));
			if (hit) return hit;
		}
		// 默认位置兜底（即使目录尚未存在也给出清晰预期路径，方便用户核对）
		return join(home, "Documents", "Tencent Files", qqUin, "nt_qq", "nt_db");
	}

	if (platform === "darwin") {
		const containerBase = join(
			home,
			"Library",
			"Containers",
			"com.tencent.qq",
			"Data",
			"Library",
			"Application Support",
			"QQ",
		);
		const appSupportBase = join(home, "Library", "Application Support", "QQ");
		for (const base of [containerBase, appSupportBase]) {
			const byUin = probeCandidate(join(base, qqUin, "nt_qq", "nt_db"));
			if (byUin) return byUin;
			const resolved = resolveCustomDbDirCandidate(base, qqUin);
			const byHash = probeCandidate(resolved);
			if (byHash) return byHash;
		}
		return containerBase;
	}

	const defaultLinuxBase = join(home, ".config", "QQ");
	const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
	const xdgBase = join(xdgConfigHome || join(home, ".config"), "QQ");
	for (const base of [xdgBase, defaultLinuxBase]) {
		const byUin = probeCandidate(join(base, qqUin, "nt_qq", "nt_db"));
		if (byUin) return byUin;
		const resolved = resolveCustomDbDirCandidate(base, qqUin);
		const byHash = probeCandidate(resolved);
		if (byHash) return byHash;
	}
	return defaultLinuxBase;
}

export async function getNtqqRootCandidates(
	platform: NodeJS.Platform,
	home: string,
	env: NodeJS.ProcessEnv,
	allowSystemProbe = false,
): Promise<string[]> {
	const rawBases: string[] = [];
	if (platform === "win32") {
		const extraIniPaths: string[] = [];
		const shellPersonalRoots: string[] = [];
		if (allowSystemProbe) {
			const shellFolders = await readWindowsUserShellFoldersCached(env, home);
			if (shellFolders.commonDocsDir) {
				extraIniPaths.push(join(shellFolders.commonDocsDir, "Tencent", "QQ", "UserDataInfo.ini"));
			}
			for (const personalDir of shellFolders.personalDirs) {
				shellPersonalRoots.push(join(personalDir, "Tencent Files"));
				extraIniPaths.push(join(personalDir, "Tencent", "QQ", "UserDataInfo.ini"));
			}
		}
		const iniRoots = await readQqUserDataRootsFromIni(platform, home, env, extraIniPaths);
		const driveRoots = allowSystemProbe ? probeWindowsDriveTemplates() : [];
		rawBases.push(
			...iniRoots,
			...shellPersonalRoots,
			join(home, "Documents", "Tencent Files"),
			join(home, "OneDrive", "Documents", "Tencent Files"),
			...driveRoots,
		);
	} else if (platform === "darwin") {
		rawBases.push(
			join(home, "Library", "Containers", "com.tencent.qq", "Data", "Library", "Application Support", "QQ"),
			join(home, "Library", "Application Support", "QQ"),
		);
	} else {
		const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
		rawBases.push(join(xdgConfigHome || join(home, ".config"), "QQ"), join(home, ".config", "QQ"));
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const base of rawBases) {
		const key = pathDedupKey(base, platform);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(base);
	}
	return out;
}

function findLegacyDbFileInDir(dir: string): string | null {
	for (const name of ["Msg3.0.db", "Msg2.0.db"]) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function formatLegacyQqGuidance(legacyDbPath: string): string {
	const dbName = basename(legacyDbPath) || "Msg3.0.db";
	return `检测到旧版架构 PC QQ / TIM（发现 ${dbName}，未生成新版 NTQQ 的 nt_msg.db）：一键直采仅支持新版 NT 架构电脑版 QQ（9.9+）；旧版 QQ 无需提取密钥，请直接在 QQ「消息管理器」右键目标群导出 .txt 文本放入世界目录 00-群聊收集/（自动识别编码，0 Token 入库），或升级登录新版电脑版 QQ`;
}

export async function detectLegacyQqDb(params: {
	configDbDir: string | null;
	resolvedDbDir: string | null;
	qqUin: string | null;
	bases: readonly string[];
}): Promise<string | null> {
	const checkedDirs = new Set<string>();
	const checkDir = (dir: string | null | undefined): string | null => {
		if (!dir) return null;
		const key = dir.toLowerCase();
		if (checkedDirs.has(key)) return null;
		checkedDirs.add(key);
		if (!existsSync(dir)) return null;
		// 若该目录或其子层已有新版 nt_msg.db，则不误判为旧版 QQ
		if (existsSync(join(dir, "nt_msg.db")) || existsSync(join(dir, "nt_qq", "nt_db", "nt_msg.db"))) {
			return null;
		}
		return findLegacyDbFileInDir(dir);
	};

	const scanUinSubdirs = async (rootDir: string): Promise<string | null> => {
		if (!existsSync(rootDir)) return null;
		try {
			const entries = await readdir(rootDir, { withFileTypes: true });
			for (const entry of entries) {
				if (!QQ_UIN_RE.test(entry.name)) continue;
				if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
				const hit = checkDir(join(rootDir, entry.name));
				if (hit) return hit;
			}
		} catch {
			// ignore unreadable dir
		}
		return null;
	};

	// 1. 优先检查用户手选目录及其父级/子级
	for (const raw of [params.configDbDir, params.resolvedDbDir]) {
		if (!raw) continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const directHit = checkDir(trimmed) || checkDir(dirname(trimmed)) || checkDir(dirname(dirname(trimmed)));
		if (directHit) return directHit;
		if (params.qqUin) {
			const uinHit =
				checkDir(join(trimmed, params.qqUin)) || checkDir(join(trimmed, "Tencent Files", params.qqUin));
			if (uinHit) return uinHit;
		} else {
			const subHit =
				(await scanUinSubdirs(trimmed)) || (await scanUinSubdirs(join(trimmed, "Tencent Files")));
			if (subHit) return subHit;
		}
	}

	// 2. 检查自动探测根目录
	for (const base of params.bases) {
		if (params.qqUin) {
			const hit = checkDir(join(base, params.qqUin));
			if (hit) return hit;
		} else {
			const subHit = await scanUinSubdirs(base);
			if (subHit) return subHit;
		}
	}
	return null;
}

/** 扫描本机所有 NTQQ 账号数据目录（返回含 nt_msg.db 或 group_info.db 的账号列表，按 mtimeMs 降序排列） */
export async function detectNtqqAccounts(
	options?: AutoDetectNtqqDbDirOptions & { keyMapEntries?: Record<string, string> },
): Promise<NtqqDetectedAccount[]> {
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const allowSystemProbe = platform === "win32" && options?.homeDir === undefined;
	const keyMapEntries = options?.keyMapEntries ?? {};
	const bases = await getNtqqRootCandidates(platform, home, env, allowSystemProbe);

	const seenDirs = new Set<string>();
	const byUin = new Map<string, NtqqDetectedAccount>();

	for (const base of bases) {
		if (!existsSync(base)) continue;
		let entries: Dirent[];
		try {
			entries = await readdir(base, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			if (!QQ_UIN_RE.test(entry.name)) continue;
			const qqUin = entry.name;
			const dbDir = join(base, qqUin, "nt_qq", "nt_db");
			const dirKey = pathDedupKey(dbDir, platform);
			if (seenDirs.has(dirKey)) continue;
			seenDirs.add(dirKey);

			const msgDbPath = join(dbDir, "nt_msg.db");
			const groupDbPath = join(dbDir, "group_info.db");
			const msgDbExists = existsSync(msgDbPath);
			const groupDbExists = existsSync(groupDbPath);
			if (!msgDbExists && !groupDbExists) continue;

			let mtimeMs = 0;
			for (const p of [msgDbPath, `${msgDbPath}-wal`, groupDbPath, `${groupDbPath}-wal`]) {
				if (!existsSync(p)) continue;
				try {
					const st = await stat(p);
					if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
				} catch {
					// ignore stat errors
				}
			}

			const salts: string[] = [];
			if (msgDbExists) {
				const s = await readNtqqDbSaltHex(msgDbPath);
				if (s) salts.push(s);
			}
			if (groupDbExists) {
				const s = await readNtqqDbSaltHex(groupDbPath);
				if (s) salts.push(s);
			}
			const keyReady = salts.length > 0 && salts.every((s) => Boolean(keyMapEntries[s]));

			const candidate: NtqqDetectedAccount = {
				qqUin,
				dbDir,
				msgDbExists,
				groupDbExists,
				keyReady,
				mtimeMs,
			};
			const existing = byUin.get(qqUin);
			if (!existing || candidate.mtimeMs > existing.mtimeMs) {
				byUin.set(qqUin, candidate);
			}
		}
	}

	return Array.from(byUin.values()).sort((a, b) => b.mtimeMs - a.mtimeMs || a.qqUin.localeCompare(b.qqUin));
}
