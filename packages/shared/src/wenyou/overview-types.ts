import type { PendingRulingItem, PolicyArtifact, SituationBriefing } from "./briefing-types";
import type { GroupCursorRecord } from "./evidence-types";
import type { MapAssetItem } from "./map-types";
import type { RollingLedgerEntry, WorldStateDocument } from "./world-types";

export interface WenyouCanonDocSummary {
	relPath: string;
	title: string;
	kind: "setting" | "chronicle";
	turn?: number;
	era?: string;
	charCount?: number;
	excerpt?: string;
}

export type WenyouSearchScope = "all" | "evidence" | "briefing_ledger" | "canon_policy" | "sessions";

export interface WenyouSearchHit {
	id: string;
	category: "evidence" | "briefing" | "ledger" | "canon" | "policy" | "session";
	title: string;
	subtitle?: string;
	snippet: string;
	timestamp?: string;
	sourceId?: string;
	relPath?: string;
	artifactId?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface WenyouGlobalSearchResult {
	query: string;
	scope: WenyouSearchScope;
	totalMatched: number;
	hits: WenyouSearchHit[];
}

export interface WenyouWorkspaceOverview {
	cwd: string;
	initialized: boolean;
	worldTitle: string;
	worldId: string;
	currentEra?: string;
	cursors: GroupCursorRecord[];
	totalEvidenceCount: number;
	unreportedCount: number;
	briefings: SituationBriefing[];
	rollingLedger: RollingLedgerEntry[];
	/** 待裁定信箱聚合列表（后端 getOverview 总是返回真实数组；可选仅为兼容旧测试 fixture） */
	pendingRulings?: PendingRulingItem[];
	policies: PolicyArtifact[];
	maps: MapAssetItem[];
	canonDocs: WenyouCanonDocSummary[];
	/** 结构化世界真相源（存在 world-state.json 时返回） */
	worldState?: WorldStateDocument;
}

export type WenyouCanvasTab = "briefing" | "policy-desk" | "atlas-compare" | "archive-export";

export type WenyouCanvasEvent =
	| { kind: "open_tab"; cwd: string; tab: WenyouCanvasTab; sessionId?: string }
	| { kind: "briefing_published"; cwd: string; briefing: SituationBriefing; sessionId?: string }
	| { kind: "policy_written"; cwd: string; policy: PolicyArtifact; sessionId?: string }
	| {
			kind: "focus_source";
			cwd: string;
			sourceId: string;
			highlightQuote?: string;
			window?: number;
			sessionId?: string;
	  }
	| {
			kind: "open_maps";
			cwd: string;
			mode: "single" | "side-by-side" | "slider" | "pixi-sandbox";
			leftMapPath?: string;
			rightMapPath?: string;
			pixiUrl?: string;
			sessionId?: string;
	  }
	| { kind: "open_search"; cwd: string; initialQuery?: string; sessionId?: string }
	| { kind: "workspace_changed"; cwd: string; reason: string; sessionId?: string };
