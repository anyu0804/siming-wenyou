export const INTEL_RELIABILITIES = ["gm_fact", "propaganda", "unconfirmed_draft", "player_ooc"] as const;
export type IntelReliability = (typeof INTEL_RELIABILITIES)[number];

export interface BriefingProgressItem {
	title: string;
	detail: string;
	status: "settled" | "in_progress" | "pending_roll" | "blocked";
	sourceRefs: string[];
}

export interface BriefingIntelCheck {
	claim: string;
	reliability: IntelReliability;
	verdict: string;
	sourceRefs: string[];
}

export interface SituationBriefing {
	id: string;
	title: string;
	turnLabel: string;
	createdAt: string;
	/** 核心结论 */
	headline: string;
	/** 【进度】 */
	progressItems: BriefingProgressItem[];
	/** 【外交局势】 */
	diplomacySummary: string;
	/** 【情报核查】 */
	intelChecks: BriefingIntelCheck[];
	/** 战略判断与下一步建议 */
	strategicJudgment: string;
	coveredSourceIds: string[];
	coveredRanges?: Array<{ groupId: string; fromSourceId: string | null; toSourceId: string; count: number }>;
	markdownPath: string;
	jsonPath: string;
}

export const POLICY_DOCX_FONTS = ["source-han-serif", "simsun"] as const;
export type PolicyDocxFont = (typeof POLICY_DOCX_FONTS)[number];

export interface PolicyArtifact {
	id: string;
	serialNo: string;
	title: string;
	actor?: string;
	turnLabel?: string;
	createdAt: string;
	markdownPath: string;
	docxPath?: string;
	excerpt: string;
	content: string;
}

export interface WenyouWritePolicyResult {
	ok: boolean;
	artifact?: PolicyArtifact;
	error?: string;
}

export type PendingRulingOrigin = "briefing_progress" | "briefing_intel" | "ledger_draft" | "manual";

export type PendingRulingStatus = "pending" | "resolved" | "dismissed";

/** 待裁定信箱条目：自动聚合局势书/台账待定项 + 手动登记，附人工裁定结果覆盖 */
export interface PendingRulingItem {
	/** 确定性稳定 ID（如 `briefing-progress:briefing-001:2` / `manual:1a2b3c4d5e6f`） */
	id: string;
	origin: PendingRulingOrigin;
	/** 来源徽标：待掷骰 / 受阻 / 未定案草案 / 台账草案 / 手动登记 */
	originLabel: string;
	title: string;
	detail: string;
	faction?: string;
	turnLabel?: string;
	sourceRefs: string[];
	createdAt: string;
	status: PendingRulingStatus;
	resolutionNote?: string;
	resolvedAt?: string;
}
