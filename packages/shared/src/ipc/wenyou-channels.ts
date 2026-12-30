import { input } from "../request-validation";
import type {
	CampaignNtqqGroupBinding,
	MapAssetItem,
	MapInspectResult,
	MapSnapshotDiffResult,
	MapSnapshotSummary,
	NtqqGroupSummary,
	NtqqStatusSnapshot,
	NtqqSyncCampaignResult,
	PendingRulingItem,
	PendingRulingStatus,
	PolicyArtifact,
	PolicyDocxFont,
	SandboxProbeResult,
	SituationBriefing,
	SourceContextWindow,
	WenyouBootstrapDigestResult,
	WenyouDigestPreview,
	WenyouGlobalSearchResult,
	WenyouLocalWorldStats,
	WenyouPullQqResult,
	WenyouScenarioScope,
	WenyouSearchScope,
	WenyouWorkspaceOverview,
	WenyouWritePolicyResult,
	WorldLintReport,
	WorldLintScope,
	WorldStateDocument,
} from "../wenyou";
import { ch } from "./channel";

/** 文游工作区执行域通道（environment 作用域，本机与远端同构） */
export const WENYOU_CHANNELS = {
	wenyouInitCampaign: ch(
		"wenyou:initCampaign",
		"environment",
		"mutation",
	)<
		{ cwd: string; worldTitle?: string; currentEra?: string; scenarioScope?: WenyouScenarioScope },
		WenyouWorkspaceOverview
	>({
		cwd: input.id,
		worldTitle: input.optional(input.text),
		currentEra: input.optional(input.text),
		scenarioScope: input.optional(
			input.object({
				label: input.text,
				openingSourceId: input.text,
				closingSourceId: input.optional(input.text),
				assignedSourceIds: input.optional(input.array(input.text)),
			}),
		),
	}),
	wenyouGetOverview: ch(
		"wenyou:getOverview",
		"environment",
		"read",
	)<{ cwd: string }, WenyouWorkspaceOverview>({
		cwd: input.id,
	}),
	wenyouPullQq: ch(
		"wenyou:pullQq",
		"environment",
		"mutation",
	)<
		{
			cwd: string;
			groupId?: string;
			since?: string;
			until?: string;
			skipNtqq?: boolean;
			includeMessages?: boolean;
		},
		WenyouPullQqResult
	>({
		cwd: input.id,
		groupId: input.optional(input.id),
		since: input.optional(input.text),
		until: input.optional(input.text),
		skipNtqq: input.optional(input.boolean),
		includeMessages: input.optional(input.boolean),
	}),
	wenyouGetLocalStats: ch(
		"wenyou:getLocalStats",
		"environment",
		"read",
	)<{ cwd: string; since?: string; until?: string }, WenyouLocalWorldStats>({
		cwd: input.id,
		since: input.optional(input.text),
		until: input.optional(input.text),
	}),
	wenyouPreviewDigest: ch(
		"wenyou:previewDigest",
		"environment",
		"read",
	)<
		{ cwd: string; mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number },
		WenyouDigestPreview
	>({
		cwd: input.id,
		mode: input.optional(input.oneOf("light", "heavy")),
		since: input.optional(input.text),
		until: input.optional(input.text),
		maxChars: input.optional(input.nonNegativeInt),
	}),
	wenyouBuildBootstrapDigest: ch(
		"wenyou:buildBootstrapDigest",
		"environment",
		"mutation",
	)<
		{ cwd: string; mode?: "light" | "heavy"; since?: string; until?: string; maxChars?: number },
		WenyouBootstrapDigestResult
	>({
		cwd: input.id,
		mode: input.optional(input.oneOf("light", "heavy")),
		since: input.optional(input.text),
		until: input.optional(input.text),
		maxChars: input.optional(input.nonNegativeInt),
	}),
	wenyouGlobalSearch: ch(
		"wenyou:globalSearch",
		"environment",
		"read",
	)<
		{
			cwd: string;
			query: string;
			scope?: WenyouSearchScope;
			since?: string;
			until?: string;
			excludeNoise?: boolean;
			limit?: number;
		},
		WenyouGlobalSearchResult
	>({
		cwd: input.id,
		query: input.text,
		scope: input.optional(input.oneOf("all", "evidence", "briefing_ledger", "canon_policy", "sessions")),
		since: input.optional(input.text),
		until: input.optional(input.text),
		excludeNoise: input.optional(input.boolean),
		limit: input.optional(input.nonNegativeInt),
	}),
	wenyouLookupSource: ch(
		"wenyou:lookupSource",
		"environment",
		"read",
	)<{ cwd: string; sourceId: string; window?: number }, SourceContextWindow | null>({
		cwd: input.id,
		sourceId: input.id,
		window: input.optional(input.nonNegativeInt),
	}),
	wenyouListBriefings: ch(
		"wenyou:listBriefings",
		"environment",
		"read",
	)<{ cwd: string }, SituationBriefing[]>({
		cwd: input.id,
	}),
	wenyouListPolicies: ch(
		"wenyou:listPolicies",
		"environment",
		"read",
	)<{ cwd: string }, PolicyArtifact[]>({
		cwd: input.id,
	}),
	wenyouWritePolicyDocx: ch(
		"wenyou:writePolicyDocx",
		"environment",
		"mutation",
	)<
		{
			cwd: string;
			title: string;
			content: string;
			actor?: string;
			turnLabel?: string;
			serialNo?: string;
			author?: string;
		},
		WenyouWritePolicyResult
	>({
		cwd: input.id,
		title: input.id,
		content: input.text,
		actor: input.optional(input.text),
		turnLabel: input.optional(input.text),
		serialNo: input.optional(input.text),
		author: input.optional(input.text),
	}),
	wenyouListMaps: ch(
		"wenyou:listMaps",
		"environment",
		"read",
	)<{ cwd: string }, MapAssetItem[]>({
		cwd: input.id,
	}),
	wenyouListMapSnapshots: ch(
		"wenyou:listMapSnapshots",
		"environment",
		"read",
	)<{ cwd: string }, MapSnapshotSummary[]>({
		cwd: input.id,
	}),
	wenyouInspectMap: ch(
		"wenyou:inspectMap",
		"environment",
		"read",
	)<
		{
			cwd: string;
			relPath: string;
			theaterId?: string;
			factionQuery?: string;
			maxBurgs?: number;
		},
		MapInspectResult
	>({
		cwd: input.id,
		relPath: input.id,
		theaterId: input.optional(input.text),
		factionQuery: input.optional(input.text),
		maxBurgs: input.optional(input.nonNegativeInt),
	}),
	wenyouDiffMaps: ch(
		"wenyou:diffMaps",
		"environment",
		"read",
	)<{ cwd: string; fromRelPath: string; toRelPath: string; theaterId?: string }, MapSnapshotDiffResult>({
		cwd: input.id,
		fromRelPath: input.id,
		toRelPath: input.id,
		theaterId: input.optional(input.text),
	}),
	wenyouReadMapSnapshotRaw: ch(
		"wenyou:readMapSnapshotRaw",
		"environment",
		"read",
	)<{ cwd: string; relPath: string }, { relPath: string; fileName: string; content: string }>({
		cwd: input.id,
		relPath: input.id,
	}),
	wenyouSaveMapSnapshot: ch(
		"wenyou:saveMapSnapshot",
		"environment",
		"mutation",
	)<{ cwd: string; fileName: string; content: string }, MapSnapshotSummary>({
		cwd: input.id,
		fileName: input.id,
		content: input.text,
	}),
	wenyouReadCanonDoc: ch(
		"wenyou:readCanonDoc",
		"environment",
		"read",
	)<{ cwd: string; relPath: string }, { relPath: string; content: string }>({
		cwd: input.id,
		relPath: input.id,
	}),
	wenyouGetWorldState: ch(
		"wenyou:getWorldState",
		"environment",
		"read",
	)<{ cwd: string }, WorldStateDocument | null>({
		cwd: input.id,
	}),
	wenyouCorrectWorldValue: ch(
		"wenyou:correctWorldValue",
		"environment",
		"mutation",
	)<
		{
			cwd: string;
			version: string;
			kind: "era" | "turn" | "clock" | "metric";
			value: string;
			id?: string;
			metric?: string;
		},
		WorldStateDocument
	>({
		cwd: input.id,
		version: input.id,
		kind: input.oneOf("era", "turn", "clock", "metric"),
		value: input.text,
		id: input.optional(input.id),
		metric: input.optional(input.id),
	}),
	wenyouLintWorld: ch(
		"wenyou:lintWorld",
		"environment",
		"read",
	)<{ cwd: string; scope?: WorldLintScope }, WorldLintReport>({
		cwd: input.id,
		scope: input.optional(input.oneOf("all", "settings", "chronicles", "briefings", "policies")),
	}),
	/** 手动登记一条待裁定事项（写入 02-局势简报与台账/pending-rulings.json） */
	wenyouAddPendingRuling: ch(
		"wenyou:addPendingRuling",
		"environment",
		"mutation",
	)<
		{
			cwd: string;
			title: string;
			detail?: string;
			faction?: string;
			turnLabel?: string;
			sourceRefs?: string[];
		},
		PendingRulingItem
	>({
		cwd: input.id,
		title: input.id,
		detail: input.optional(input.text),
		faction: input.optional(input.text),
		turnLabel: input.optional(input.text),
		sourceRefs: input.optional(input.array(input.text)),
	}),
	/** 更新待裁定事项状态（已裁定/忽略/恢复待裁定），返回最新完整聚合列表 */
	wenyouUpdatePendingRuling: ch(
		"wenyou:updatePendingRuling",
		"environment",
		"mutation",
	)<{ cwd: string; id: string; status: PendingRulingStatus; note?: string }, PendingRulingItem[]>({
		cwd: input.id,
		id: input.id,
		status: input.oneOf("pending", "resolved", "dismissed"),
		note: input.optional(input.text),
	}),
} as const;

/** 文游桌面本机原生通道（desktop 作用域：导出另存为对话框 / 系统资源管理器定位 / 本机 NTQQ 只读解库） */
export const WENYOU_DESKTOP_CHANNELS = {
	wenyouExportDocxDialog: ch("wenyou:exportDocxDialog", "desktop", "mutation")<
		{ cwd: string; relPath: string; defaultName?: string; font?: PolicyDocxFont },
		string | null
	>(),
	wenyouRevealFile: ch("wenyou:revealFile", "desktop", "mutation")<{ cwd: string; relPath: string }, void>(),
	wenyouGetDefaultWorldsDir: ch("wenyou:getDefaultWorldsDir", "desktop", "read")<void, string>(),
	wenyouOpenDemoCampaign: ch("wenyou:openDemoCampaign", "desktop", "mutation")<void, string>(),
	wenyouCreateWorldDir: ch("wenyou:createWorldDir", "desktop", "mutation")<
		{ worldTitle?: string; parentDir?: string; chatExportId?: string },
		{ cwd: string; worldTitle: string }
	>(),
	// 拖放时传入原生 File，只有 preload 能将它们转换成主进程使用的本地路径。
	wenyouPickChatExport: ch("wenyou:pickChatExport", "desktop", "read")<
		// biome-ignore lint/suspicious/noConfusingVoidType: 既有调用签名允许省略参数，改为 undefined 会要求显式传参。
		void | { files: unknown[] },
		{
			id: string;
			name: string;
			preview: string;
			totalCount?: number;
			messages?: Array<{ sender: string; timestamp: string; text: string }>;
		} | null
	>(),
	wenyouStageChatExport: ch("wenyou:stageChatExport", "desktop", "mutation")<
		{ cwd: string; id: string },
		void
	>(),
	wenyouNtqqGetStatus: ch("wenyou:ntqqGetStatus", "desktop", "read")<void, NtqqStatusSnapshot>(),
	wenyouNtqqSaveConfig: ch("wenyou:ntqqSaveConfig", "desktop", "mutation")<
		{ qqUin?: string | null; dbDir?: string | null; keyMapPath?: string | null; pythonPath?: string | null },
		NtqqStatusSnapshot
	>(),
	wenyouNtqqPickDbDir: ch("wenyou:ntqqPickDbDir", "desktop", "read")<void, string | null>(),
	wenyouNtqqPickKeyMap: ch("wenyou:ntqqPickKeyMap", "desktop", "read")<void, string | null>(),
	wenyouNtqqExtractKey: ch("wenyou:ntqqExtractKey", "desktop", "mutation")<
		{ qqUin?: string } | undefined,
		NtqqStatusSnapshot & { message: string }
	>(),
	wenyouNtqqListGroups: ch("wenyou:ntqqListGroups", "desktop", "read")<
		{ force?: boolean } | undefined,
		{ groups: NtqqGroupSummary[]; elapsedMs: number }
	>(),
	wenyouNtqqPreviewPrivate: ch("wenyou:ntqqPreviewPrivate", "desktop", "read")<
		{ peer: string; start: number; end: number },
		{ messages: Array<{ ts: number; sender: "peer" | "self"; text: string }>; truncated: boolean } | null
	>(),
	wenyouNtqqGetCampaignBindings: ch("wenyou:ntqqGetCampaignBindings", "desktop", "read")<
		{ cwd: string },
		CampaignNtqqGroupBinding[]
	>(),
	wenyouNtqqSaveCampaignBindings: ch("wenyou:ntqqSaveCampaignBindings", "desktop", "mutation")<
		{ cwd: string; bindings: CampaignNtqqGroupBinding[] },
		CampaignNtqqGroupBinding[]
	>(),
	wenyouNtqqSyncCampaign: ch("wenyou:ntqqSyncCampaign", "desktop", "mutation")<
		{ cwd: string; groupId?: string; limit?: number; force?: boolean; since?: string },
		NtqqSyncCampaignResult
	>(),
	wenyouProbeSandbox: ch("wenyou:probeSandbox", "desktop", "read")<
		{ url: string; timeoutMs?: number },
		SandboxProbeResult
	>(),
	wenyouImportMapFileDialog: ch("wenyou:importMapFileDialog", "desktop", "mutation")<
		{ cwd: string },
		{ relPath: string; name: string } | null
	>(),
	wenyouTrashMapAssetDialog: ch("wenyou:trashMapAssetDialog", "desktop", "mutation")<
		{ cwd: string; relPath: string; silent?: boolean },
		{ trashed: boolean; relPath: string }
	>(),
} as const;
