import type { GroupRole } from "./evidence-types";

/** 本机 NTQQ 配置（仅保存在本机，绝不写入任何可分享战役目录） */
export interface NtqqLocalConfig {
	qqUin: string | null;
	dbDir: string | null;
	keyMapPath: string | null;
	pythonPath: string | null;
}

/** 本机探测到的单个 NTQQ 账号数据库目录摘要 */
export interface NtqqDetectedAccount {
	qqUin: string;
	dbDir: string;
	msgDbExists: boolean;
	groupDbExists: boolean;
	keyReady: boolean;
	mtimeMs: number;
}

/** 本机 NTQQ 只读解库环境探测快照 */
export interface NtqqProbeStatus {
	platformSupported: boolean;
	qqUin: string | null;
	resolvedDbDir: string | null;
	dbDirAutoDetected: boolean;
	msgDbExists: boolean;
	groupDbExists: boolean;
	/** 是否检测到旧版架构 PC QQ / TIM（存在 Msg3.0.db / Msg2.0.db 而无新版 NTQQ nt_msg.db） */
	legacyQqDetected?: boolean;
	/** 检出的旧版 QQ 数据库路径（Msg3.0.db 或 Msg2.0.db） */
	legacyDbPath?: string | null;
	walSizeBytes: number;
	resolvedKeyMapPath: string | null;
	keyMapExists: boolean;
	/** 当前 resolvedDbDir 下已存在的 nt_msg.db / group_info.db 头部盐值是否均已在 key_map.json 中找到对应密钥 */
	keyMatchedForCurrentDb?: boolean;
	/** 本机探测到的所有含 nt_msg.db 或 group_info.db 的 QQ 账号目录（按 mtimeMs 降序排列） */
	detectedAccounts?: NtqqDetectedAccount[];
	canExtractKey: boolean;
	pythonPath: string | null;
	pythonVersion: string | null;
	/** 是否命中随包内置的绿色嵌入式 Python 运行时（免用户自行安装 Python） */
	pythonBundled?: boolean;
	assetsDir: string | null;
	assetsReady: boolean;
	ready: boolean;
	missingReasons: string[];
}

export interface NtqqStatusSnapshot {
	config: NtqqLocalConfig;
	status: NtqqProbeStatus;
}

export interface NtqqGroupSummary {
	groupId: string;
	groupName: string;
}

/** User-confirmed scope for a world sharing a QQ group with other campaigns. */
export interface WenyouScenarioScope {
	label: string;
	openingSourceId: string;
	closingSourceId?: string;
	assignedSourceIds?: string[];
}

export interface CampaignNtqqGroupBinding {
	groupId: string;
	groupName?: string;
	role: GroupRole;
}

export interface NtqqSyncGroupDetail {
	groupId: string;
	groupName: string;
	fetchedRows: number;
	exportedMessages: number;
	newlyIngested: number;
	skippedDuplicates: number;
	lastTs: number;
	lastRowid: string;
	truncated: boolean;
}

export interface NtqqSyncCampaignResult {
	cwd: string;
	newlyIngested: number;
	skippedDuplicates: number;
	totalEvidenceCount: number;
	unreportedCount: number;
	elapsedMs: number;
	backend: string;
	pagesDecrypted: number;
	pagesFromWal: number;
	groups: NtqqSyncGroupDetail[];
}
