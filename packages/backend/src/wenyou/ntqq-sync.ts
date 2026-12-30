import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
	CampaignNtqqGroupBinding,
	NtqqGroupSummary,
	NtqqLocalConfig,
	NtqqStatusSnapshot,
	NtqqSyncCampaignResult,
} from "@percho/shared";
import { getCampaignBindings, saveCampaignBindings } from "./ntqq-bindings";
import { syncCampaignMessages } from "./ntqq-campaign";
import {
	dbDirBelongsToDifferentQq,
	defaultNtqqAssetsDir,
	defaultNtqqDataDir,
	loadNtqqConfig,
	mergeNtqqConfig,
} from "./ntqq-config";
import {
	autoDetectNtqqDbDir,
	detectLegacyQqDb,
	formatLegacyQqGuidance,
	getNtqqRootCandidates,
	normalizeQqUin,
	resolveCustomDbDirCandidate,
} from "./ntqq-discovery";
import {
	ACCESS_DENIED_RE,
	buildKeyDumpEnv,
	detectPythonExecutable,
	killProcessTree,
	listWindowsQqProcessPids,
	MISSING_VCPP_EXIT_CODES,
	parseBridgePayload,
	runCommandWithTimeout,
	translateKeyDumpFailure,
	VFS_RUN_TIMEOUT_MS,
} from "./ntqq-platform";
import { probeNtqqStatus } from "./ntqq-status";
import { atomicWriteJson, HEX_SALT_RE, loadKeyMapEntries, readNtqqDbSaltHex } from "./ntqq-storage";
import type { KeyDumpAttemptResult, NtqqSyncServiceOptions } from "./ntqq-types";

export { parseSinceTimestampSeconds } from "./ntqq-campaign";
export {
	autoDetectNtqqDbDir,
	detectNtqqAccounts,
	extractQqUinFromDbDir,
	normalizeQqUin,
	resolveCustomDbDirCandidate,
} from "./ntqq-discovery";
export {
	buildKeyDumpEnv,
	buildPythonCandidates,
	listWindowsQqProcessPids,
	NTQQ_PYTHON_PROBE,
	parseWindowsTasklistCsv,
	translateKeyDumpFailure,
} from "./ntqq-platform";
export { loadKeyMapEntries, parseKeyMapEntries, readNtqqDbSaltHex } from "./ntqq-storage";
export type {
	AutoDetectNtqqDbDirOptions,
	DetectPythonOptions,
	KeyDumpAttemptResult,
	NtqqSyncServiceOptions,
} from "./ntqq-types";
export {
	decodeIniBuffer,
	expandWindowsEnvVars,
	parseWindowsRegQueryOutput,
	probeWindowsDriveTemplates,
} from "./ntqq-windows";

const KEY_EXTRACT_ATTEMPT_TIMEOUT_MS = 12_000;
const KEY_EXTRACT_POLL_INTERVAL_MS = 150;
const FATAL_KEY_DUMP_PATTERNS: readonly RegExp[] = [
	/ERROR:\s*No keys recovered/i,
	/ERROR:\s*No QQ\.exe found/i,
	/Cannot open PID/i,
	/Failed to open/i,
	/Access is denied/i,
	/拒绝访问/i,
	/ERROR:\s*DB dir not found/i,
];
const KEY_DUMP_WAITING_RE = /Waiting for QQ to exit|press Enter to proceed/i;
const KEY_DUMP_SAVED_RE = /Key map saved to/i;
const KEY_DUMP_ZERO_SALTS_RE = /\b0 salts matched\b/i;

/**
 * 司命 (Siming) 本机 NTQQ 零依赖只读 VFS 解库与按群增量同步服务。
 * - 永远只读访问 QQ 源加密库（nt_msg.db / group_info.db + -wal），绝不写入或锁死源库
 * - QQ 号与 key_map.json 仅存于本机用户目录（~/.wenyou-pro/ntqq/），绝不进入任何战役目录
 * - 进程内串行队列防止并发读写专属明文库
 */
export class NtqqSyncService {
	private readonly dataDir: string;
	private readonly assetsDirOverride?: string;
	private readonly platformOverride?: NodeJS.Platform;
	private readonly homeDirOverride?: string;
	private readonly envOverride?: NodeJS.ProcessEnv;
	private readonly darwinPythonPathsOverride?: readonly string[];
	private readonly listQqPidsOverride?: () => Promise<number[]>;
	private readonly keyDumpCommandOverride?: { bin: string; prefixArgs?: string[] };
	private readonly keyExtractAttemptTimeoutMs: number;
	private readonly keyExtractPollIntervalMs: number;
	private queue: Promise<unknown> = Promise.resolve();
	private cachedPython: { path: string; version: string; bundled: boolean } | null | undefined;

	constructor(options?: NtqqSyncServiceOptions) {
		this.dataDir = options?.dataDir ? resolve(options.dataDir) : defaultNtqqDataDir();
		this.assetsDirOverride = options?.assetsDir ? resolve(options.assetsDir) : undefined;
		this.platformOverride = options?.platform;
		this.homeDirOverride = options?.homeDir;
		this.envOverride = options?.env;
		this.darwinPythonPathsOverride = options?.darwinPythonPaths;
		this.listQqPidsOverride = options?.listQqPids;
		this.keyDumpCommandOverride = options?.keyDumpCommand;
		this.keyExtractAttemptTimeoutMs = options?.keyExtractAttemptTimeoutMs ?? KEY_EXTRACT_ATTEMPT_TIMEOUT_MS;
		this.keyExtractPollIntervalMs = options?.keyExtractPollIntervalMs ?? KEY_EXTRACT_POLL_INTERVAL_MS;
	}

	private get currentPlatform(): NodeJS.Platform {
		return this.platformOverride ?? process.platform;
	}

	private get currentEnv(): NodeJS.ProcessEnv {
		return this.envOverride ?? process.env;
	}

	private get configPath(): string {
		return join(this.dataDir, "config.json");
	}

	private get defaultKeyMapPath(): string {
		return join(this.dataDir, "key_map.json");
	}

	private get plainMsgDbPath(): string {
		return join(this.dataDir, "plain", "wenyou_msg_plain.db");
	}

	private get plainGroupDbPath(): string {
		return join(this.dataDir, "plain", "wenyou_group_plain.db");
	}

	private get tmpDir(): string {
		return join(this.dataDir, "tmp");
	}

	private async resolvePlainDbPath(kind: "msg" | "group", srcDbPath: string): Promise<string> {
		const saltHex = await readNtqqDbSaltHex(srcDbPath);
		if (saltHex && HEX_SALT_RE.test(saltHex)) {
			const prefix = kind === "msg" ? "wenyou_msg" : "wenyou_group";
			return join(this.dataDir, "plain", `${prefix}_${saltHex.slice(0, 12)}.db`);
		}
		return kind === "msg" ? this.plainMsgDbPath : this.plainGroupDbPath;
	}

	private resolveAssetsDir(): string | null {
		if (this.assetsDirOverride && existsSync(this.assetsDirOverride)) return this.assetsDirOverride;
		return defaultNtqqAssetsDir();
	}

	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const next = this.queue.then(task, task);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async loadConfig(): Promise<NtqqLocalConfig> {
		return loadNtqqConfig(this.configPath);
	}

	async saveConfig(patch: {
		qqUin?: string | null;
		dbDir?: string | null;
		keyMapPath?: string | null;
		pythonPath?: string | null;
	}): Promise<NtqqStatusSnapshot> {
		return this.enqueue(async () => {
			const current = await this.loadConfig();
			const next = mergeNtqqConfig(current, patch);
			if (patch.pythonPath !== undefined) {
				this.cachedPython = undefined;
			}
			await atomicWriteJson(this.configPath, next);
			return this.getStatus();
		});
	}

	private resolveKeyMapCandidate(config: NtqqLocalConfig): { path: string | null; exists: boolean } {
		const candidates = [
			config.keyMapPath,
			this.currentEnv.WENYOU_KEY_MAP?.trim() || null,
			this.defaultKeyMapPath,
		].filter((p): p is string => Boolean(p));

		for (const candidate of candidates) {
			if (existsSync(candidate)) {
				return { path: candidate, exists: true };
			}
		}
		return { path: candidates[0] ?? this.defaultKeyMapPath, exists: false };
	}

	private async resolvePython(
		config: NtqqLocalConfig,
		assetsDir: string | null,
	): Promise<{ path: string; version: string; bundled: boolean } | null> {
		if (!config.pythonPath && assetsDir && this.cachedPython !== undefined) return this.cachedPython;
		const found = await detectPythonExecutable(config.pythonPath, assetsDir, {
			platform: this.currentPlatform,
			homeDir: this.homeDirOverride,
			env: this.envOverride,
			darwinPythonPaths: this.darwinPythonPathsOverride,
		});
		if (!config.pythonPath && assetsDir) this.cachedPython = found;
		return found;
	}

	async getStatus(): Promise<NtqqStatusSnapshot> {
		const config = await this.loadConfig();
		return probeNtqqStatus(config, {
			platform: this.currentPlatform,
			homeDir: this.homeDirOverride,
			env: this.envOverride,
			assetsDir: this.resolveAssetsDir(),
			hasCommandOverride: Boolean(this.keyDumpCommandOverride),
			resolveKeyMapCandidate: (value) => this.resolveKeyMapCandidate(value),
			resolvePython: (value, assets) => this.resolvePython(value, assets),
		});
	}

	private runKeyDumpForPid(params: {
		command: string;
		prefixArgs: string[];
		qqUin: string;
		resolvedDbDir: string | null;
		pid: number | null;
		targetSalts: readonly string[];
		tmpKeyMapPath: string;
		timeoutMs: number;
		pollIntervalMs: number;
	}): Promise<KeyDumpAttemptResult> {
		const args = [
			...params.prefixArgs,
			"--qq",
			params.qqUin,
			...(params.resolvedDbDir && existsSync(params.resolvedDbDir) ? ["--db-dir", params.resolvedDbDir] : []),
			...(params.pid !== null ? ["--pid", String(params.pid)] : []),
			"--output",
			params.tmpKeyMapPath,
		];

		return new Promise<KeyDumpAttemptResult>((resolvePromise, rejectPromise) => {
			// 关键：保持 stdin 为打开的 pipe（严禁 "ignore"/EOF，也严禁写入回车），
			// 防止 qq_dump_db.exe 写出 key_map.json 后误以为收到回车而启动数 GB 全量原地解密！
			const child = spawn(params.command, args, {
				cwd: this.dataDir,
				env: buildKeyDumpEnv(this.currentEnv, this.resolveAssetsDir(), this.currentPlatform),
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			});
			child.stdin?.on("error", () => undefined);

			let stdout = "";
			let stderr = "";
			let settled = false;
			let inspecting = false;

			const finish = (result: KeyDumpAttemptResult) => {
				if (settled) return;
				settled = true;
				clearInterval(pollTimer);
				clearTimeout(timeoutTimer);
				void killProcessTree(child).finally(() => {
					resolvePromise(result);
				});
			};

			const tryReadTmpEntries = async (): Promise<Record<string, string>> => {
				if (!existsSync(params.tmpKeyMapPath)) return {};
				try {
					const st = await stat(params.tmpKeyMapPath);
					if (st.size <= 0) return {};
					return await loadKeyMapEntries(params.tmpKeyMapPath);
				} catch {
					return {};
				}
			};

			const inspectProgress = async () => {
				if (settled || inspecting) return;
				inspecting = true;
				try {
					const entries = await tryReadTmpEntries();
					if (settled) return;
					const combined = `${stdout}\n${stderr}`;
					// 防止分批落盘时只读到部分盐值就提前强杀：仅在覆盖全部 targetSalts 或进程已宣布写完/进入等待时早停
					const canEarlyStop =
						Object.keys(entries).length > 0 &&
						((params.targetSalts.length > 0 ? params.targetSalts.every((s) => Boolean(entries[s])) : false) ||
							KEY_DUMP_SAVED_RE.test(combined) ||
							KEY_DUMP_WAITING_RE.test(combined));
					if (canEarlyStop) {
						finish({
							pid: params.pid,
							entries,
							stdout,
							stderr,
							exitCode: child.exitCode,
							timedOut: false,
							abortedReason: null,
						});
						return;
					}

					for (const re of FATAL_KEY_DUMP_PATTERNS) {
						const match = combined.match(re);
						if (match) {
							finish({
								pid: params.pid,
								entries: {},
								stdout,
								stderr,
								exitCode: child.exitCode,
								timedOut: false,
								abortedReason: match[0],
							});
							return;
						}
					}

					if (KEY_DUMP_WAITING_RE.test(combined)) {
						let finalEntries = await tryReadTmpEntries();
						if (Object.keys(finalEntries).length === 0 && KEY_DUMP_SAVED_RE.test(combined)) {
							await new Promise((res) => setTimeout(res, 50));
							finalEntries = await tryReadTmpEntries();
						}
						if (settled) return;
						finish({
							pid: params.pid,
							entries: finalEntries,
							stdout,
							stderr,
							exitCode: child.exitCode,
							timedOut: false,
							abortedReason:
								Object.keys(finalEntries).length > 0
									? null
									: KEY_DUMP_ZERO_SALTS_RE.test(combined)
										? "0 salts matched"
										: "未提取到有效密钥",
						});
					}
				} finally {
					inspecting = false;
				}
			};

			const pollTimer = setInterval(
				() => {
					void inspectProgress();
				},
				Math.max(20, params.pollIntervalMs),
			);

			const timeoutTimer = setTimeout(() => {
				if (settled) return;
				void (async () => {
					const entries = await tryReadTmpEntries();
					finish({
						pid: params.pid,
						entries,
						stdout,
						stderr,
						exitCode: child.exitCode,
						timedOut: Object.keys(entries).length === 0,
						abortedReason:
							Object.keys(entries).length > 0
								? null
								: `单次进程扫描超时（${Math.round(params.timeoutMs / 1000)}s）`,
					});
				})();
			}, params.timeoutMs);

			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
				if (
					KEY_DUMP_SAVED_RE.test(stdout) ||
					KEY_DUMP_WAITING_RE.test(stdout) ||
					FATAL_KEY_DUMP_PATTERNS.some((re) => re.test(stdout))
				) {
					void inspectProgress();
				}
			});

			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
				if (KEY_DUMP_WAITING_RE.test(stderr) || FATAL_KEY_DUMP_PATTERNS.some((re) => re.test(stderr))) {
					void inspectProgress();
				}
			});

			child.on("error", (err) => {
				if (settled) return;
				settled = true;
				clearInterval(pollTimer);
				clearTimeout(timeoutTimer);
				rejectPromise(err);
			});

			child.on("close", (code) => {
				if (settled) return;
				void (async () => {
					const entries = await tryReadTmpEntries();
					finish({
						pid: params.pid,
						entries,
						stdout,
						stderr,
						exitCode: code ?? 1,
						timedOut: false,
						abortedReason:
							Object.keys(entries).length > 0
								? null
								: (stderr || stdout).trim().split(/\r?\n/).pop() || `exit=${code ?? 1}`,
					});
				})();
			});
		});
	}

	async extractKey(qqUinOverride?: string): Promise<NtqqStatusSnapshot & { message: string }> {
		return this.enqueue(async () => {
			if (this.currentPlatform !== "win32") {
				throw new Error("自动提取 NTQQ 密钥目前仅支持 Windows 电脑版 QQ");
			}
			const current = await this.loadConfig();
			const qqUin = qqUinOverride !== undefined ? normalizeQqUin(qqUinOverride) : current.qqUin;
			if (!qqUin) {
				throw new Error("请先填写你的 QQ 号，再点击提取本机密钥");
			}

			const dbDirPointsToOtherQq = Boolean(
				current.dbDir && dbDirBelongsToDifferentQq(current.dbDir, qqUin, current.qqUin),
			);
			const effectiveConfig: NtqqLocalConfig = {
				...current,
				qqUin,
				dbDir: dbDirPointsToOtherQq ? null : current.dbDir,
			};
			if (qqUin !== current.qqUin || dbDirPointsToOtherQq) {
				await atomicWriteJson(this.configPath, effectiveConfig);
			}

			const resolvedDbDir = effectiveConfig.dbDir
				? resolveCustomDbDirCandidate(effectiveConfig.dbDir, qqUin)
				: await autoDetectNtqqDbDir(qqUin, {
						platform: this.currentPlatform,
						homeDir: this.homeDirOverride,
						env: this.envOverride,
					});

			const msgDbExists = Boolean(resolvedDbDir && existsSync(join(resolvedDbDir, "nt_msg.db")));
			if (!msgDbExists) {
				const allowSystemProbe = this.currentPlatform === "win32" && this.homeDirOverride === undefined;
				const bases = await getNtqqRootCandidates(
					this.currentPlatform,
					this.homeDirOverride ?? homedir(),
					this.currentEnv,
					allowSystemProbe,
				);
				const legacyDbPath = await detectLegacyQqDb({
					configDbDir: effectiveConfig.dbDir,
					resolvedDbDir,
					qqUin,
					bases,
				});
				if (legacyDbPath) {
					throw new Error(formatLegacyQqGuidance(legacyDbPath));
				}
				throw new Error(
					`未在默认位置找到 QQ ${qqUin} 的消息库 nt_msg.db（若你的 QQ 聊天记录存放在 D 盘等自定义位置，请先点击上方「选择目录」选定你的 QQ 文件夹，再点一键提取密钥）`,
				);
			}

			let dumpCommand: { bin: string; prefixArgs: string[] };
			if (this.keyDumpCommandOverride) {
				dumpCommand = {
					bin: this.keyDumpCommandOverride.bin,
					prefixArgs: [...(this.keyDumpCommandOverride.prefixArgs ?? [])],
				};
			} else {
				const assetsDir = this.resolveAssetsDir();
				const dumpExe = assetsDir ? join(assetsDir, "qq_dump_db.exe") : null;
				if (!dumpExe || !existsSync(dumpExe)) {
					throw new Error(
						"未检测到密钥提取组件 qq_dump_db.exe（可能被 Windows 安全中心 / 360 / 电脑管家误隔离，请将司命目录加入信任区并恢复文件），或直接将群聊导出 .txt 放入世界目录 00-群聊收集/ 导入",
					);
				}
				dumpCommand = { bin: dumpExe, prefixArgs: [] };
			}

			const targetSalts: string[] = [];
			if (resolvedDbDir && existsSync(resolvedDbDir)) {
				const [msgSalt, groupSalt] = await Promise.all([
					readNtqqDbSaltHex(join(resolvedDbDir, "nt_msg.db")),
					readNtqqDbSaltHex(join(resolvedDbDir, "group_info.db")),
				]);
				if (msgSalt) targetSalts.push(msgSalt);
				if (groupSalt && !targetSalts.includes(groupSalt)) targetSalts.push(groupSalt);
			}

			await mkdir(this.dataDir, { recursive: true });
			await mkdir(this.tmpDir, { recursive: true });

			const targetKeyMapPath = this.resolveKeyMapCandidate(effectiveConfig).path ?? this.defaultKeyMapPath;
			const existingEntries = await loadKeyMapEntries(targetKeyMapPath);

			const detectedPids = this.listQqPidsOverride
				? await this.listQqPidsOverride()
				: await listWindowsQqProcessPids(this.currentEnv);
			const uniquePids: number[] = [];
			const seenPid = new Set<number>();
			for (const pid of detectedPids) {
				if (Number.isInteger(pid) && pid > 0 && !seenPid.has(pid)) {
					seenPid.add(pid);
					uniquePids.push(pid);
				}
			}
			const candidatePids: Array<number | null> = [...uniquePids, null];

			const accumulatedRecovered: Record<string, string> = {};
			let scannedPidCount = 0;
			let lastDetail = "";
			let hadAccessDenied = false;
			let matched = false;

			for (const pid of candidatePids) {
				if (pid !== null) scannedPidCount += 1;
				const tmpKeyMapPath = join(this.tmpDir, `key-dump-${randomUUID().slice(0, 8)}.json`);
				try {
					let attempt: KeyDumpAttemptResult;
					try {
						attempt = await this.runKeyDumpForPid({
							command: dumpCommand.bin,
							prefixArgs: dumpCommand.prefixArgs,
							qqUin,
							resolvedDbDir,
							pid,
							targetSalts,
							tmpKeyMapPath,
							timeoutMs: this.keyExtractAttemptTimeoutMs,
							pollIntervalMs: this.keyExtractPollIntervalMs,
						});
					} catch (spawnErr) {
						const errCode = (spawnErr as NodeJS.ErrnoException)?.code ?? null;
						const friendly = translateKeyDumpFailure({ spawnErrorCode: errCode });
						if (friendly) {
							throw new Error(friendly);
						}
						throw spawnErr;
					}
					if (
						attempt.exitCode !== null &&
						MISSING_VCPP_EXIT_CODES.has(attempt.exitCode) &&
						Object.keys(attempt.entries).length === 0
					) {
						throw new Error(
							translateKeyDumpFailure({ exitCode: attempt.exitCode }) ??
								`密钥提取组件异常退出（exit=${attempt.exitCode}）`,
						);
					}
					if (
						Object.keys(attempt.entries).length === 0 &&
						ACCESS_DENIED_RE.test(`${attempt.stdout}\n${attempt.stderr}\n${attempt.abortedReason ?? ""}`)
					) {
						hadAccessDenied = true;
					}
					Object.assign(accumulatedRecovered, attempt.entries);
					if (attempt.abortedReason) {
						lastDetail = attempt.abortedReason;
					} else if (attempt.stderr.trim() || attempt.stdout.trim()) {
						lastDetail = (attempt.stderr || attempt.stdout).trim().split(/\r?\n/).pop() ?? lastDetail;
					}

					if (targetSalts.length > 0) {
						if (targetSalts.every((salt) => Boolean(accumulatedRecovered[salt]))) {
							matched = true;
							break;
						}
					} else if (Object.keys(accumulatedRecovered).length > 0) {
						matched = true;
						break;
					}
				} finally {
					await rm(tmpKeyMapPath, { force: true }).catch(() => undefined);
				}
			}

			if (
				!matched &&
				targetSalts.length > 0 &&
				targetSalts.some((salt) => Boolean(accumulatedRecovered[salt])) &&
				targetSalts.every((salt) => Boolean(existingEntries[salt] || accumulatedRecovered[salt]))
			) {
				matched = true;
			}

			if (!matched) {
				if (hadAccessDenied) {
					throw new Error(
						translateKeyDumpFailure({ stderr: "Access is denied" }) ??
							"权限不足无法读取 QQ 进程，请尝试以管理员身份运行司命",
					);
				}
				if (targetSalts.length > 0) {
					const scannedHint =
						scannedPidCount > 0
							? `已扫描 ${scannedPidCount} 个 QQ.exe 进程，均未匹配到 QQ ${qqUin} 的数据库解密密钥`
							: `未检测到运行中的 QQ.exe 进程，且默认提取未匹配到 QQ ${qqUin} 的数据库解密密钥`;
					throw new Error(
						`${scannedHint}（请确认该账号已在电脑版 NTQQ 登录完成${lastDetail ? `；详情：${lastDetail}` : ""}）`,
					);
				}
				throw new Error(
					`提取 NTQQ 密钥失败（已扫描 ${scannedPidCount} 个 QQ.exe 进程，请确认电脑版 NTQQ 已打开并登录 QQ ${qqUin}）：${lastDetail || "未提取到有效密钥"}`,
				);
			}

			const mergedKeyMap: Record<string, string> = {
				...existingEntries,
				...accumulatedRecovered,
			};
			await atomicWriteJson(targetKeyMapPath, { key_map: mergedKeyMap });

			const snapshot = await this.getStatus();
			return {
				...snapshot,
				message:
					Object.keys(existingEntries).length > 0
						? `已成功提取 QQ ${qqUin} 的解密密钥并合并保存（当前共保留 ${Object.keys(mergedKeyMap).length} 组库密钥）`
						: "已成功提取并保存本机 NTQQ 解密密钥",
			};
		});
	}

	async listGroups(options?: {
		force?: boolean;
	}): Promise<{ groups: NtqqGroupSummary[]; elapsedMs: number }> {
		return this.enqueue(async () => {
			const { status } = await this.getStatus();
			if (!status.groupDbExists || !status.resolvedDbDir) {
				throw new Error("未找到本机 QQ 群资料库 group_info.db，请先确认 QQ 号或指定 nt_db 目录");
			}
			if (!status.keyMapExists || !status.resolvedKeyMapPath) {
				throw new Error(
					status.canExtractKey
						? "尚未准备 key_map.json，请先一键提取本机密钥或导入密钥文件"
						: "尚未导入解密密钥 key_map.json（一键提取仅支持 Windows；可手动导入 key_map.json，或将聊天记录放入 00-群聊收集/ 离线导入）",
				);
			}
			if (!status.pythonPath || !status.assetsDir || !status.assetsReady) {
				throw new Error(status.missingReasons.join("；") || "NTQQ VFS 运行环境未就绪");
			}

			const bridgePy = join(status.assetsDir, "wenyou_ntqq_bridge.py");
			const srcGroup = join(status.resolvedDbDir, "group_info.db");
			const groupSalt = await readNtqqDbSaltHex(srcGroup);
			if (groupSalt) {
				const keyMapEntries = await loadKeyMapEntries(status.resolvedKeyMapPath);
				if (!keyMapEntries[groupSalt]) {
					throw new Error(
						status.canExtractKey
							? "当前 key_map.json 未包含此 QQ 账号群资料库（group_info.db）的解密密钥（多账号同时登录或切换账号后，请点击「一键提取密钥」补充）"
							: "当前 key_map.json 未包含此 QQ 账号群资料库（group_info.db）的解密密钥（请重新导入包含当前账号的 key_map.json）",
					);
				}
			}
			const outGroup = await this.resolvePlainDbPath("group", srcGroup);
			const argv = [
				"-B",
				bridgePy,
				"list-groups",
				"--src-group",
				srcGroup,
				"--out-group",
				outGroup,
				"--key-map",
				status.resolvedKeyMapPath,
			];
			if (options?.force) argv.push("--force");

			const t0 = Date.now();
			const run = await runCommandWithTimeout(status.pythonPath, argv, {
				cwd: status.assetsDir,
				timeoutMs: VFS_RUN_TIMEOUT_MS,
			});
			if (run.exitCode !== 0) {
				throw new Error(
					`读取本机 QQ 群列表失败：${(run.stderr || run.stdout).trim() || `exit=${run.exitCode}`}`,
				);
			}
			const parsed = parseBridgePayload<{
				ok: boolean;
				groups?: NtqqGroupSummary[];
				sync?: { elapsedMs?: number };
			}>(run.stdout);
			if (!parsed.ok || !Array.isArray(parsed.groups)) {
				throw new Error("读取本机 QQ 群列表返回结构异常");
			}
			return {
				groups: parsed.groups,
				elapsedMs: Number(parsed.sync?.elapsedMs ?? Date.now() - t0),
			};
		});
	}

	async previewPrivate({ peer, start, end }: { peer: string; start: number; end: number }): Promise<{
		messages: Array<{ ts: number; sender: "peer" | "self"; text: string }>;
		truncated: boolean;
	}> {
		if (
			!/^[1-9][0-9]{4,10}$/.test(peer) ||
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start <= 0 ||
			end <= start ||
			end - start > 604800
		) {
			throw new Error("请选择一个联系人及不超过七天的查询范围");
		}
		return this.enqueue(async () => {
			const { status } = await this.getStatus();
			if (
				!status.msgDbExists ||
				!status.resolvedDbDir ||
				!status.keyMapExists ||
				!status.resolvedKeyMapPath ||
				!status.pythonPath ||
				!status.assetsDir ||
				!status.assetsReady ||
				status.keyMatchedForCurrentDb === false
			) {
				throw new Error("请先在 QQ 设置里确认本机账号和已配置的可用密钥");
			}
			const run = await runCommandWithTimeout(
				status.pythonPath,
				[
					"-I",
					"-B",
					join(status.assetsDir, "wenyou_ntqq_bridge.py"),
					"preview-private",
					"--src-msg",
					join(status.resolvedDbDir, "nt_msg.db"),
					"--key-map",
					status.resolvedKeyMapPath,
					"--peer",
					peer,
					"--start",
					String(start),
					"--end",
					String(end),
				],
				{ cwd: status.assetsDir, timeoutMs: 25000 },
			);
			if (run.exitCode !== 0) throw new Error("读不到这段私聊，请确认账号和密钥，或缩短时间范围");
			const result = parseBridgePayload<{
				ok: boolean;
				messages: Array<{ ts: number; sender: "peer" | "self"; text: string }>;
				truncated: boolean;
			}>(run.stdout);
			if (!result.ok || !Array.isArray(result.messages) || result.messages.length > 60) {
				throw new Error("私聊预览返回了意外的数据");
			}
			return { messages: result.messages, truncated: result.truncated === true };
		});
	}

	async getCampaignBindings(cwd: string): Promise<CampaignNtqqGroupBinding[]> {
		return getCampaignBindings(cwd);
	}

	async saveCampaignBindings(
		cwd: string,
		bindings: readonly CampaignNtqqGroupBinding[],
	): Promise<CampaignNtqqGroupBinding[]> {
		return saveCampaignBindings(cwd, bindings);
	}

	async syncCampaign(
		cwd: string,
		options?: { groupId?: string; limit?: number; force?: boolean; since?: string },
	): Promise<NtqqSyncCampaignResult> {
		return this.enqueue(async () => {
			const bindings = await this.getCampaignBindings(cwd);
			return syncCampaignMessages(
				{
					tmpDir: this.tmpDir,
					getStatus: () => this.getStatus(),
					resolvePlainDbPath: (kind, path) => this.resolvePlainDbPath(kind, path),
				},
				bindings,
				cwd,
				options,
			);
		});
	}
}
