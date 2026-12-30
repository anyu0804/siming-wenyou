import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { DetectPythonOptions } from "./ntqq-types";

const BRIDGE_PREFIX = "__NTQQ_BRIDGE__";

export const VFS_RUN_TIMEOUT_MS = 90_000;

export const MISSING_VCPP_EXIT_CODES = new Set([-1073741515, 3221225781, -1073741701, 3221225595]);
export const ACCESS_DENIED_RE = /Cannot open PID|Failed to open|Access is denied|拒绝访问/i;

/** 解析 Windows `tasklist /FI "IMAGENAME eq QQ.exe" /FO CSV /NH` 输出并按内存占用降序返回进程 PID */
export function parseWindowsTasklistCsv(stdout: string): Array<{ pid: number; memKb: number }> {
	const results: Array<{ pid: number; memKb: number }> = [];
	const seen = new Set<number>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith('"')) continue;
		const fields: string[] = [];
		const fieldRe = /"((?:[^"]|"")*)"/g;
		let match: RegExpExecArray | null = fieldRe.exec(line);
		while (match !== null) {
			fields.push((match[1] ?? "").replace(/""/g, '"'));
			match = fieldRe.exec(line);
		}
		if (fields.length < 2) continue;
		const pidStr = fields[1]?.trim() ?? "";
		if (!/^\d+$/.test(pidStr)) continue;
		const pid = Number.parseInt(pidStr, 10);
		if (!Number.isFinite(pid) || pid <= 0 || seen.has(pid)) continue;
		seen.add(pid);
		const memDigits = (fields[4] ?? "").replace(/[^\d]/g, "");
		const memKb = memDigits ? Number.parseInt(memDigits, 10) : 0;
		results.push({ pid, memKb: Number.isFinite(memKb) ? memKb : 0 });
	}
	results.sort((a, b) => b.memKb - a.memKb || a.pid - b.pid);
	return results;
}

export async function killProcessTree(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const pid = child.pid;
	const closePromise = new Promise<void>((res) => {
		const done = () => res();
		child.once("close", done);
		child.once("exit", done);
		setTimeout(done, 1500).unref?.();
	});
	try {
		if (process.platform === "win32" && pid) {
			await new Promise<void>((res) => {
				const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
					windowsHide: true,
					stdio: "ignore",
				});
				killer.once("error", () => {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
					res();
				});
				killer.once("close", () => res());
			});
		} else {
			child.kill("SIGKILL");
		}
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore
		}
	}
	await closePromise;
}

const DEFAULT_DARWIN_PYTHON_PATHS = [
	"/opt/homebrew/bin/python3",
	"/usr/local/bin/python3",
	"/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
] as const;

export function pathDedupKey(value: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? value.toLowerCase() : value;
}

/** 为 qq_dump_db.exe 构造子进程环境变量：若内置 python 目录存在则前置进 PATH 以复用 vcruntime140.dll */
export function buildKeyDumpEnv(
	baseEnv: NodeJS.ProcessEnv,
	assetsDir: string | null,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const bundledPyDir = assetsDir ? join(assetsDir, "python") : null;
	if (!bundledPyDir || !existsSync(bundledPyDir)) {
		return baseEnv;
	}
	const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
	const sep = platform === "win32" ? ";" : delimiter;
	const existingKey = Object.keys(nextEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const prevPath = nextEnv[existingKey] ?? "";
	nextEnv[existingKey] = prevPath ? `${bundledPyDir}${sep}${prevPath}` : bundledPyDir;
	return nextEnv;
}

/** 将 Windows 密钥提取常见底层报错翻译为小白可读指引 */
export function translateKeyDumpFailure(info: {
	exitCode?: number | null;
	stdout?: string;
	stderr?: string;
	abortedReason?: string | null;
	spawnErrorCode?: string | null;
}): string | null {
	if (info.spawnErrorCode === "EACCES" || info.spawnErrorCode === "EPERM") {
		return "无法启动密钥提取组件 qq_dump_db.exe（可能被 Windows 安全中心 / 360 / 电脑管家误隔离或拦截，请将司命目录加入信任区并恢复文件，或直接用 00-群聊收集/ 导入 .txt 聊天记录）";
	}
	if (info.exitCode !== undefined && info.exitCode !== null && MISSING_VCPP_EXIT_CODES.has(info.exitCode)) {
		return "系统缺少微软 Visual C++ 2015-2022 运行库（msvcp140.dll，0xC0000135），请安装微软官方免费 VC++ x64 运行库，或直接导出群聊 .txt 放入 00-群聊收集/";
	}
	const combined = `${info.stdout ?? ""}\n${info.stderr ?? ""}\n${info.abortedReason ?? ""}`;
	if (ACCESS_DENIED_RE.test(combined)) {
		return "权限不足无法读取 QQ 进程：你的 QQ 可能正以「管理员身份」运行，请右键「司命」选择「以管理员身份运行」提取一次密钥（保存后永久生效），或使用 .txt 离线导入";
	}
	return null;
}

export function runCommandWithTimeout(
	command: string,
	args: string[],
	options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: { ...(options.env ?? process.env), PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				if (process.platform === "win32" && child.pid) {
					const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
						windowsHide: true,
						stdio: "ignore",
					});
					killer.on("error", () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// ignore
						}
					});
				} else {
					child.kill("SIGKILL");
				}
			} catch {
				// ignore
			}
			rejectPromise(new Error(`执行超时（${Math.round(options.timeoutMs / 1000)}s）：${command}`));
		}, options.timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectPromise(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				exitCode: code ?? 1,
			});
		});
	});
}

export async function listWindowsQqProcessPids(env?: NodeJS.ProcessEnv): Promise<number[]> {
	try {
		const res = await runCommandWithTimeout("tasklist", ["/FI", "IMAGENAME eq QQ.exe", "/FO", "CSV", "/NH"], {
			timeoutMs: 5000,
			env,
		});
		if (res.exitCode !== 0) return [];
		return parseWindowsTasklistCsv(res.stdout).map((item) => item.pid);
	} catch {
		return [];
	}
}

function resolveBundledPythonPath(
	assetsDir?: string | null,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!assetsDir) return null;
	const candidate =
		platform === "win32"
			? join(assetsDir, "python", "python.exe")
			: join(assetsDir, "python", "bin", "python3");
	return existsSync(candidate) ? candidate : null;
}

export function buildPythonCandidates(
	preferred?: string | null,
	assetsDir?: string | null,
	options?: DetectPythonOptions,
): Array<{ bin: string; prefixArgs: string[]; bundled: boolean }> {
	const platform = options?.platform ?? process.platform;
	const home = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const candidates: Array<{ bin: string; prefixArgs: string[]; bundled: boolean }> = [];
	if (preferred?.trim()) candidates.push({ bin: preferred.trim(), prefixArgs: [], bundled: false });
	const envPy = env.WENYOU_PYTHON?.trim();
	if (envPy) candidates.push({ bin: envPy, prefixArgs: [], bundled: false });
	const bundledPy = resolveBundledPythonPath(assetsDir, platform);
	if (bundledPy) candidates.push({ bin: bundledPy, prefixArgs: [], bundled: true });
	if (platform === "win32") {
		candidates.push({ bin: "python", prefixArgs: [], bundled: false });
		candidates.push({ bin: "python3", prefixArgs: [], bundled: false });
		const localPrograms = join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "Python");
		for (const ver of ["Python314", "Python313", "Python312", "Python311", "Python310"]) {
			const exe = join(localPrograms, ver, "python.exe");
			if (existsSync(exe)) candidates.push({ bin: exe, prefixArgs: [], bundled: false });
		}
	} else if (platform === "darwin") {
		// macOS GUI 进程默认 PATH 不含 Homebrew/Framework，且裸 python3 可能命中 /usr/bin/python3 Xcode CLT stub
		for (const exe of options?.darwinPythonPaths ?? DEFAULT_DARWIN_PYTHON_PATHS) {
			if (exe && existsSync(exe)) {
				candidates.push({ bin: exe, prefixArgs: [], bundled: false });
			}
		}
		candidates.push({ bin: "python3", prefixArgs: [], bundled: false });
		candidates.push({ bin: "python", prefixArgs: [], bundled: false });
	} else {
		candidates.push({ bin: "python3", prefixArgs: [], bundled: false });
		candidates.push({ bin: "python", prefixArgs: [], bundled: false });
		// A virtualenv or standalone Python can shadow both names with an incompatible SQLite build.
		if (platform === "linux" && env.PATH !== "" && existsSync("/usr/bin/python3")) {
			candidates.push({ bin: "/usr/bin/python3", prefixArgs: [], bundled: false });
		}
	}
	return candidates;
}

/** Check a named VFS through Python's SQLite connection, not merely the import or registration. */
export const NTQQ_PYTHON_PROBE = [
	"import sys, sqlite3",
	"from contextlib import closing",
	"if len(sys.argv) > 1:",
	"    sys.path.insert(0, sys.argv[1])",
	"    from ntqq_vfs import NtqqReadonlyVfs",
	"    with closing(NtqqReadonlyVfs({})) as vfs:",
	"        with closing(sqlite3.connect('file::memory:?vfs=' + vfs.vfs_name_str, uri=True)) as db:",
	"            db.execute('SELECT 1').fetchone()",
	"hasattr(sys.stdout, 'reconfigure') and sys.stdout.reconfigure(encoding='utf-8')",
	"print(sys.executable)",
	"print(f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}')",
].join("\n");

export async function detectPythonExecutable(
	preferred?: string | null,
	assetsDir?: string | null,
	options?: DetectPythonOptions,
): Promise<{ path: string; version: string; bundled: boolean } | null> {
	const platform = options?.platform ?? process.platform;
	const env = options?.env ?? process.env;
	const candidates = buildPythonCandidates(preferred, assetsDir, options);
	const vfsAssets = assetsDir && existsSync(join(assetsDir, "ntqq_vfs.py")) ? [assetsDir] : [];

	const tried = new Set<string>();
	for (const candidate of candidates) {
		const key = pathDedupKey(candidate.bin, platform);
		if (tried.has(key)) continue;
		tried.add(key);
		try {
			const res = await runCommandWithTimeout(
				candidate.bin,
				[...candidate.prefixArgs, "-I", "-B", "-c", NTQQ_PYTHON_PROBE, ...vfsAssets],
				{ timeoutMs: 5000, env },
			);
			if (res.exitCode === 0) {
				const lines = res.stdout
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean);
				if (lines.length >= 2 && lines[0] && lines[1]) {
					return { path: lines[0], version: lines[1], bundled: candidate.bundled };
				}
			}
		} catch {
			// try next candidate
		}
	}
	return null;
}

export function parseBridgePayload<T>(stdout: string): T {
	const lines = stdout.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i]?.trim();
		if (!line?.startsWith(BRIDGE_PREFIX)) continue;
		return JSON.parse(line.slice(BRIDGE_PREFIX.length)) as T;
	}
	throw new Error("NTQQ VFS 桥接脚本未返回预期元数据");
}
