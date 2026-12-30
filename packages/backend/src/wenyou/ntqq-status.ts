import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NtqqLocalConfig, NtqqProbeStatus, NtqqStatusSnapshot } from "@percho/shared";
import {
	autoDetectNtqqDbDir,
	detectLegacyQqDb,
	detectNtqqAccounts,
	formatLegacyQqGuidance,
	getNtqqRootCandidates,
	resolveCustomDbDirCandidate,
} from "./ntqq-discovery";
import { loadKeyMapEntries, readNtqqDbSaltHex } from "./ntqq-storage";

const REQUIRED_BRIDGE_FILES = [
	"ntqq_vfs.py",
	"wenyou_vfs_sync.py",
	"wenyou_read.py",
	"wenyou_ntqq_bridge.py",
] as const;

interface StatusContext {
	platform: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	assetsDir: string | null;
	hasCommandOverride: boolean;
	resolveKeyMapCandidate(config: NtqqLocalConfig): { path: string | null; exists: boolean };
	resolvePython(
		config: NtqqLocalConfig,
		assetsDir: string | null,
	): Promise<{ path: string; version: string; bundled: boolean } | null>;
}

export async function probeNtqqStatus(
	config: NtqqLocalConfig,
	context: StatusContext,
): Promise<NtqqStatusSnapshot> {
	const { platform, assetsDir } = context;

	const platformSupported = platform === "win32";

	const assetsReady = Boolean(
		assetsDir && REQUIRED_BRIDGE_FILES.every((name) => existsSync(join(assetsDir, name))),
	);
	const dumpExe = assetsDir ? join(assetsDir, "qq_dump_db.exe") : null;
	const canExtractKey = Boolean(
		platformSupported && (context.hasCommandOverride || (dumpExe && existsSync(dumpExe))),
	);

	let resolvedDbDir: string | null = null;
	let dbDirAutoDetected = false;
	if (config.dbDir) {
		resolvedDbDir = resolveCustomDbDirCandidate(config.dbDir, config.qqUin);
	} else if (config.qqUin) {
		resolvedDbDir = await autoDetectNtqqDbDir(config.qqUin, {
			platform,
			homeDir: context.homeDir,
			env: context.env,
		});
		dbDirAutoDetected = true;
	}

	const msgDbPath = resolvedDbDir ? join(resolvedDbDir, "nt_msg.db") : null;
	const groupDbPath = resolvedDbDir ? join(resolvedDbDir, "group_info.db") : null;
	const msgDbExists = Boolean(msgDbPath && existsSync(msgDbPath));
	const groupDbExists = Boolean(groupDbPath && existsSync(groupDbPath));

	let legacyDbPath: string | null = null;
	if (!msgDbExists) {
		const allowSystemProbe = platform === "win32" && context.homeDir === undefined;
		const bases = await getNtqqRootCandidates(
			platform,
			context.homeDir ?? homedir(),
			context.env ?? process.env,
			allowSystemProbe,
		);
		legacyDbPath = await detectLegacyQqDb({
			configDbDir: config.dbDir,
			resolvedDbDir,
			qqUin: config.qqUin,
			bases,
		});
	}
	const legacyQqDetected = Boolean(legacyDbPath);

	let walSizeBytes = 0;
	if (msgDbPath && existsSync(`${msgDbPath}-wal`)) {
		try {
			const st = await stat(`${msgDbPath}-wal`);
			walSizeBytes = st.size;
		} catch {
			walSizeBytes = 0;
		}
	}

	const keyMapInfo = context.resolveKeyMapCandidate(config);
	const keyMapEntries = keyMapInfo.exists && keyMapInfo.path ? await loadKeyMapEntries(keyMapInfo.path) : {};
	const [msgSalt, groupSalt] = await Promise.all([
		msgDbPath && msgDbExists ? readNtqqDbSaltHex(msgDbPath) : Promise.resolve(null),
		groupDbPath && groupDbExists ? readNtqqDbSaltHex(groupDbPath) : Promise.resolve(null),
	]);
	const requiredSalts = [msgSalt, groupSalt].filter((s): s is string => Boolean(s));
	const hasValidKeyMap = Object.keys(keyMapEntries).length > 0;
	let keyMatchedForCurrentDb: boolean | undefined;
	if (!keyMapInfo.exists) {
		keyMatchedForCurrentDb = false;
	} else if (!msgDbExists && !groupDbExists && hasValidKeyMap) {
		// 本地尚未定位到当前 QQ 的数据库文件，但存在有效 key_map.json，不误标为密钥不匹配
		keyMatchedForCurrentDb = undefined;
	} else {
		keyMatchedForCurrentDb =
			requiredSalts.length > 0 && requiredSalts.every((salt) => Boolean(keyMapEntries[salt]));
	}

	const detectedAccounts = await detectNtqqAccounts({
		platform,
		homeDir: context.homeDir,
		env: context.env,
		keyMapEntries,
	});
	const pythonInfo = await context.resolvePython(config, assetsReady ? assetsDir : null);

	const missingReasons: string[] = [];
	if (legacyQqDetected && legacyDbPath) {
		missingReasons.push(formatLegacyQqGuidance(legacyDbPath));
	}
	if (!config.qqUin && !config.dbDir) {
		missingReasons.push("尚未填写本人 QQ 号");
	}
	if (!msgDbExists && !legacyQqDetected) {
		missingReasons.push(
			"未找到本机 nt_msg.db（若你的 QQ 聊天记录存放在 D 盘等自定义位置，请点击「选择目录」选定你的 QQ 文件夹，或确认 QQ 号）",
		);
	}
	if (!groupDbExists) {
		missingReasons.push("未找到本机 group_info.db");
	}
	if (!keyMapInfo.exists) {
		missingReasons.push(
			canExtractKey
				? "尚未准备解密密钥 key_map.json（可点「一键提取本机密钥」或手动导入）"
				: "尚未导入解密密钥 key_map.json（一键提取仅支持 Windows；macOS/Linux 可将导出的 .txt/.json 放入 00-群聊收集/，或手动导入 key_map.json）",
		);
	} else if (keyMatchedForCurrentDb === false) {
		if (requiredSalts.length > 0) {
			missingReasons.push(
				canExtractKey
					? "当前 key_map.json 未包含此 QQ 账号消息库的解密密钥（多账号同时登录或切换账号后，请点击「一键提取密钥」补充）"
					: "当前 key_map.json 未包含此 QQ 账号消息库的解密密钥（多账号或切换账号后，请重新导入包含当前账号的 key_map.json）",
			);
		} else if (!hasValidKeyMap) {
			missingReasons.push(
				canExtractKey
					? "当前 key_map.json 内容为空或格式无效（请点击「一键提取密钥」或重新导入）"
					: "当前 key_map.json 内容为空或格式无效（请重新导入有效的 key_map.json）",
			);
		} else if (msgDbExists || groupDbExists) {
			missingReasons.push(
				"未能读取当前 QQ 数据库头部盐值（文件可能尚未初始化或已损坏），无法校验密钥匹配状态",
			);
		}
	}
	if (!pythonInfo) {
		missingReasons.push(
			platformSupported
				? "未找到可用的 Python 3 运行时（SQLite VFS 不兼容或运行时缺失，请检查内置 Python 或重新安装）"
				: "未找到可用的 Python 3 运行时（SQLite VFS 不兼容或运行时缺失，可尝试更换 Python 3，或使用 00-群聊收集/ 离线导入）",
		);
	}
	if (!assetsReady) {
		missingReasons.push("随包 NTQQ VFS 解库脚本缺失");
	}

	const status: NtqqProbeStatus = {
		platformSupported,
		qqUin: config.qqUin,
		resolvedDbDir,
		dbDirAutoDetected,
		msgDbExists,
		groupDbExists,
		legacyQqDetected,
		legacyDbPath,
		walSizeBytes,
		resolvedKeyMapPath: keyMapInfo.exists ? keyMapInfo.path : null,
		keyMapExists: keyMapInfo.exists,
		...(keyMatchedForCurrentDb !== undefined ? { keyMatchedForCurrentDb } : {}),
		detectedAccounts,
		canExtractKey,
		pythonPath: pythonInfo?.path ?? null,
		pythonVersion: pythonInfo?.version ?? null,
		pythonBundled: Boolean(pythonInfo?.bundled),
		assetsDir,
		assetsReady,
		ready: missingReasons.length === 0,
		missingReasons,
	};
	return { config, status };
}
