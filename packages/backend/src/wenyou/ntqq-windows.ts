import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { killProcessTree, pathDedupKey } from "./ntqq-platform";

const REG_QUERY_TIMEOUT_MS = 1_500;

const WINDOWS_DRIVE_LETTERS = [
	"D",
	"E",
	"F",
	"G",
	"H",
	"I",
	"J",
	"K",
	"L",
	"M",
	"N",
	"O",
	"P",
	"Q",
	"R",
	"S",
	"T",
	"U",
	"V",
	"W",
	"X",
	"Y",
	"Z",
] as const;
const WINDOWS_DRIVE_TEMPLATE_SUBPATHS = [
	["Tencent Files"],
	["Documents", "Tencent Files"],
	["我的文档", "Tencent Files"],
	["My Documents", "Tencent Files"],
	["QQ", "Tencent Files"],
	["NTQQ", "Tencent Files"],
	["QQNT", "Tencent Files"],
	["QQData", "Tencent Files"],
] as const;

/** 解码 Windows QQ UserDataInfo.ini（支持 UTF-16LE BOM、UTF-8 BOM、UTF-8 与 GB18030） */
export function decodeIniBuffer(buf: Buffer): string {
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
		return new TextDecoder("utf-16le").decode(buf.subarray(2));
	}
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		return buf.subarray(3).toString("utf8");
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return new TextDecoder("gb18030").decode(buf);
	}
}

/** 展开 Windows 路径中的 %USERPROFILE% / %PUBLIC% 等环境变量 */
export function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv, home: string): string {
	const lookup = (name: string): string | undefined => {
		const upper = name.toUpperCase();
		for (const [k, v] of Object.entries(env)) {
			if (k.toUpperCase() === upper && typeof v === "string" && v.trim()) {
				return v;
			}
		}
		if (upper === "USERPROFILE") return home;
		if (upper === "PUBLIC") return "C:\\Users\\Public";
		if (upper === "PROGRAMDATA") return "C:\\ProgramData";
		return undefined;
	};
	return raw.replace(/%([^%]+)%/g, (full, varName: string) => {
		const val = lookup(varName);
		return val !== undefined ? val : full;
	});
}

/** 解析 Windows `reg query` 输出中指定键值（仅提取 REG_SZ / REG_EXPAND_SZ） */
export function parseWindowsRegQueryOutput(
	stdout: string,
	wantedNames: readonly string[],
): Record<string, string> {
	const wanted = new Set(wantedNames.map((n) => n.toLowerCase()));
	const result: Record<string, string> = {};
	for (const rawLine of stdout.split(/\r?\n/)) {
		const match = rawLine.match(/^\s*(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
		if (!match?.[1] || !match[2]) continue;
		const key = match[1].trim().toLowerCase();
		if (wanted.has(key)) {
			result[key] = match[2].trim();
		}
	}
	return result;
}

function runRegQueryRaw(args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
	return new Promise((resolvePromise) => {
		let settled = false;
		const chunks: Buffer[] = [];
		const child = spawn("reg", ["query", ...args], {
			env,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			void killProcessTree(child).finally(() => resolvePromise(null));
		}, REG_QUERY_TIMEOUT_MS);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise(null);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code !== 0) {
				resolvePromise(null);
				return;
			}
			try {
				resolvePromise(decodeIniBuffer(Buffer.concat(chunks)));
			} catch {
				resolvePromise(null);
			}
		});
	});
}

interface WindowsShellFoldersInfo {
	personalDirs: string[];
	commonDocsDir: string | null;
}

let cachedWinShellFoldersPromise: Promise<WindowsShellFoldersInfo> | null = null;

export async function readWindowsUserShellFoldersCached(
	env: NodeJS.ProcessEnv,
	home: string,
): Promise<WindowsShellFoldersInfo> {
	if (!cachedWinShellFoldersPromise) {
		cachedWinShellFoldersPromise = (async () => {
			try {
				const [hkcuOut, hklmOut] = await Promise.all([
					runRegQueryRaw(
						["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders"],
						env,
					),
					runRegQueryRaw(
						[
							"HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
							"/v",
							"Common Documents",
						],
						env,
					),
				]);
				const personalDirs: string[] = [];
				const seen = new Set<string>();
				if (hkcuOut) {
					const parsed = parseWindowsRegQueryOutput(hkcuOut, [
						"Personal",
						"{F42EE2D3-909F-4907-8871-4C22FC0BF756}",
					]);
					for (const val of Object.values(parsed)) {
						const expanded = expandWindowsEnvVars(val, env, home).trim();
						if (!expanded) continue;
						const key = expanded.toLowerCase();
						if (!seen.has(key)) {
							seen.add(key);
							personalDirs.push(expanded);
						}
					}
				}
				let commonDocsDir: string | null = null;
				if (hklmOut) {
					const parsed = parseWindowsRegQueryOutput(hklmOut, ["Common Documents"]);
					const rawCommon = parsed["common documents"];
					if (rawCommon) {
						const expanded = expandWindowsEnvVars(rawCommon, env, home).trim();
						if (expanded) commonDocsDir = expanded;
					}
				}
				return { personalDirs, commonDocsDir };
			} catch {
				return { personalDirs: [], commonDocsDir: null };
			}
		})();
	}
	return cachedWinShellFoldersPromise;
}

/** O(1) 无递归探测非系统盘常见固定顶层 Tencent Files 模板目录（严禁全盘递归扫描） */
export function probeWindowsDriveTemplates(driveRoots?: readonly string[]): string[] {
	const roots = driveRoots ?? WINDOWS_DRIVE_LETTERS.map((letter) => `${letter}:\\`);
	const found: string[] = [];
	const seen = new Set<string>();
	for (const driveRoot of roots) {
		if (!driveRoot || !existsSync(driveRoot)) continue;
		for (const segments of WINDOWS_DRIVE_TEMPLATE_SUBPATHS) {
			const candidate = join(driveRoot, ...segments);
			const key = candidate.toLowerCase();
			if (seen.has(key)) continue;
			if (existsSync(candidate)) {
				seen.add(key);
				found.push(candidate);
			}
		}
	}
	return found;
}

function stripSurroundingQuotes(raw: string): string {
	const trimmed = raw.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

/** 只读解析 Windows QQ UserDataInfo.ini 中的自定义 Tencent Files 根目录（兼容双引号/单引号、UserDataSavePath 与 OldVerDataPath） */
export async function readQqUserDataRootsFromIni(
	platform: NodeJS.Platform,
	home: string,
	env: NodeJS.ProcessEnv,
	extraIniPaths?: readonly string[],
): Promise<string[]> {
	if (platform !== "win32") return [];
	const programData = env.PROGRAMDATA || env.ProgramData || "C:\\ProgramData";
	const rawIniCandidates = [
		...(extraIniPaths ?? []),
		join(env.PUBLIC || "C:\\Users\\Public", "Documents", "Tencent", "QQ", "UserDataInfo.ini"),
		join(programData, "Tencent", "QQ", "UserDataInfo.ini"),
		join(home, "Documents", "Tencent", "QQ", "UserDataInfo.ini"),
	];
	const seenIni = new Set<string>();
	const roots: string[] = [];
	for (const iniPath of rawIniCandidates) {
		const iniKey = pathDedupKey(iniPath, platform);
		if (seenIni.has(iniKey)) continue;
		seenIni.add(iniKey);
		if (!existsSync(iniPath)) continue;
		try {
			const raw = decodeIniBuffer(await readFile(iniPath));
			for (const line of raw.split(/\r?\n/)) {
				const match = line.match(/^\s*(?:UserDataSavePath|OldVerDataPath)\s*=\s*(.+?)\s*$/i);
				const rawVal = match?.[1];
				if (!rawVal) continue;
				const unquoted = stripSurroundingQuotes(rawVal);
				const val = expandWindowsEnvVars(unquoted, env, home).trim();
				if (val && existsSync(val)) {
					roots.push(join(val, "Tencent Files"));
					roots.push(val);
				}
			}
		} catch {
			// ignore unreadable ini
		}
	}
	return roots;
}
