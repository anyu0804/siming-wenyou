export interface CampaignNtqqSyncWatermark {
	lastTs: number;
	lastRowid: string;
	lastSyncedAt: string;
	backfillCursor?: string;
	historySinceTs?: number;
}

export type CampaignNtqqSyncState = Record<string, CampaignNtqqSyncWatermark>;

export interface BridgeExportedMessage {
	sourceId: string;
	groupId: string;
	groupName: string;
	sender: string;
	senderId?: string | null;
	timestamp: string;
	ts: number;
	rowid: string | number;
	text: string;
}

export interface NtqqSyncServiceOptions {
	dataDir?: string;
	assetsDir?: string;
	platform?: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	darwinPythonPaths?: readonly string[];
	/** 覆盖本机 QQ.exe 进程 PID 列表枚举（用于单元测试或自定义探测） */
	listQqPids?: () => Promise<number[]>;
	/** 覆盖密钥提取可执行命令（默认使用 assetsDir/qq_dump_db.exe） */
	keyDumpCommand?: { bin: string; prefixArgs?: string[] };
	/** 单次 PID 密钥提取尝试超时毫秒数（默认 12_000） */
	keyExtractAttemptTimeoutMs?: number;
	/** 临时 key_map 轮询间隔毫秒数（默认 150） */
	keyExtractPollIntervalMs?: number;
}

export interface AutoDetectNtqqDbDirOptions {
	platform?: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}

export interface DetectPythonOptions extends AutoDetectNtqqDbDirOptions {
	/** macOS GUI 优先探测的完整 Python 路径（默认探测 Homebrew 与 Python.org Framework） */
	darwinPythonPaths?: readonly string[];
}

export interface KeyDumpAttemptResult {
	pid: number | null;
	entries: Record<string, string>;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	timedOut: boolean;
	abortedReason: string | null;
}
