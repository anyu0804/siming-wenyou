export type GroupRole = "main" | "dice" | "cabinet" | "diplomacy" | "other";

export interface GroupCursorRecord {
	groupId: string;
	groupName: string;
	role: GroupRole;
	totalIngested: number;
	/** 总入库最新游标 */
	lastIngestedSourceId: string | null;
	lastIngestedTimestamp: string | null;
	/** 上次局势简报已汇报游标（防重报） */
	lastReportedSourceId: string | null;
	lastReportedAt: string | null;
	/** 尚未进入最新简报的消息条数 */
	unreportedCount: number;
	sourceFiles: string[];
}

export interface EvidenceMessageRecord {
	sourceId: string;
	groupId: string;
	groupName: string;
	sender: string;
	senderId?: string;
	timestamp: string;
	text: string;
	fingerprint: string;
	lineIndex: number;
}

export interface SourceContextWindow {
	targetSourceId: string;
	groupId: string;
	groupName: string;
	targetIndex: number;
	messages: EvidenceMessageRecord[];
	/** 本次实际生效的单侧上下文窗口条数（前后各 windowSize 条） */
	windowSize?: number;
	/** 该群已入库的消息总数 */
	totalGroupMessages?: number;
	/** 当前切片之前尚未展示的同群消息条数 */
	beforeRemaining?: number;
	/** 当前切片之后尚未展示的同群消息条数 */
	afterRemaining?: number;
}

export interface WenyouPullQqResult {
	cwd: string;
	newlyIngested: number;
	skippedDuplicates: number;
	totalEvidenceCount: number;
	/** 默认返回未报原文。includeMessages 为 false 时返回空数组，各群未报数仍由 cursors 提供。 */
	unreportedMessages: EvidenceMessageRecord[];
	cursors: GroupCursorRecord[];
	/** 本次经本机 NTQQ VFS 直读新同步进 L0 的条数（未启用或无绑定群时为 0/undefined） */
	ntqqSyncedCount?: number;
	/** 本机 NTQQ 直读出现非致命提示/告警时的说明（不影响 00-群聊收集/ 文件采集） */
	ntqqWarning?: string;
}

export type WenyouWeightMode = "light" | "heavy";
export type WenyouBootstrapMode = "zero_token" | "light" | "heavy";

export interface WenyouLocalGroupStat {
	groupId: string;
	groupName: string;
	role: GroupRole;
	totalCount: number;
	meaningfulCount: number;
	earliestTimestamp: string | null;
	latestTimestamp: string | null;
}

export interface WenyouSpeakerStat {
	sender: string;
	senderId?: string;
	messageCount: number;
	totalChars: number;
	longPostCount: number;
	roleHint?: "gm_candidate" | "dice_candidate";
}

export interface WenyouBulletinAnchor {
	sourceId: string;
	groupId: string;
	groupName: string;
	sender: string;
	timestamp: string;
	charCount: number;
	preview: string;
}

export interface WenyouLocalWorldStats {
	cwd: string;
	totalEvidenceCount: number;
	meaningfulEvidenceCount: number;
	groups: WenyouLocalGroupStat[];
	topSpeakers: WenyouSpeakerStat[];
	topBulletins: WenyouBulletinAnchor[];
	updatedAt: string;
}

export interface WenyouDigestGroupWatermark {
	groupId: string;
	groupName: string;
	role: GroupRole;
	fromSourceId: string | null;
	toSourceId: string;
	rawCount: number;
	keptCount: number;
}

export interface WenyouDigestPreview {
	mode: "light" | "heavy";
	since?: string;
	until?: string;
	rawMessageCount: number;
	keptUnitCount: number;
	noiseFilteredCount: number;
	digestChars: number;
	estimatedTokensDs: number;
	estimatedTokensOai: number;
	groupWatermarks: WenyouDigestGroupWatermark[];
}

export interface WenyouBootstrapDigestResult extends WenyouDigestPreview {
	digestId: string | null;
	digestText: string;
	emptyReason?: string;
}
