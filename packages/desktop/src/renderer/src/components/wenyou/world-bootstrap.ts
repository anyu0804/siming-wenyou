import type { WenyouScenarioScope } from "@percho/shared";
import {
	type CampaignNtqqGroupBinding,
	type GroupRole,
	LOCAL_ENVIRONMENT,
	type NtqqSyncCampaignResult,
	type WenyouPullQqResult,
} from "@percho/shared";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushExtensionToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { sameDirectoryPath } from "./wenyou-helpers";

export const WENYOU_GROUP_ROLE_LABELS: Record<GroupRole, string> = {
	main: "主群",
	dice: "骰子群",
	cabinet: "内阁密群",
	diplomacy: "外交群",
	other: "其他",
};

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
	mode: WenyouWeightMode;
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

export type WenyouExtendedExecApi = {
	wenyouPullQq?: (args: {
		cwd: string;
		groupId?: string;
		since?: string;
		until?: string;
		skipNtqq?: boolean;
	}) => Promise<WenyouPullQqResult>;
	wenyouGetLocalStats?: (args: {
		cwd: string;
		since?: string;
		until?: string;
	}) => Promise<WenyouLocalWorldStats>;
	wenyouPreviewDigest?: (args: {
		cwd: string;
		mode?: WenyouWeightMode;
		since?: string;
		until?: string;
		maxChars?: number;
	}) => Promise<WenyouDigestPreview>;
	wenyouBuildBootstrapDigest?: (args: {
		cwd: string;
		mode?: WenyouWeightMode;
		since?: string;
		until?: string;
		maxChars?: number;
	}) => Promise<WenyouBootstrapDigestResult>;
	wenyouGlobalSearch?: (args: {
		cwd: string;
		query: string;
		scope?: WenyouSearchScope;
		since?: string;
		until?: string;
		excludeNoise?: boolean;
		limit?: number;
	}) => Promise<WenyouGlobalSearchResult>;
};

export type DateFilterPreset = "all" | "today" | "3d" | "7d" | "custom";

export const DATE_FILTER_OPTIONS: ReadonlyArray<{ value: DateFilterPreset; label: string }> = [
	{ value: "all", label: "不限日期" },
	{ value: "today", label: "今天" },
	{ value: "3d", label: "近 3 天" },
	{ value: "7d", label: "近 7 天" },
	{ value: "custom", label: "自选开局日" },
];

export const WENYOU_SYNC_LIMIT_OPTIONS = [
	{ value: 500, label: "500 条（快扫）" },
	{ value: 2000, label: "2,000 条（常规）" },
	{ value: 5000, label: "5,000 条（长程）" },
	{ value: 20000, label: "20,000 条（全量）" },
] as const;

export function formatLocalDateYmd(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function resolveDateFilterSince(
	preset: DateFilterPreset,
	customDate: string,
	now: Date = new Date(),
): string | undefined {
	if (preset === "all") return undefined;
	if (preset === "custom") {
		const trimmed = customDate.trim();
		return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : undefined;
	}
	const target = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	if (preset === "3d") target.setDate(target.getDate() - 2);
	else if (preset === "7d") target.setDate(target.getDate() - 6);
	return formatLocalDateYmd(target);
}

export function formatTokenEstimate(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 10_000) return `${(tokens / 10_000).toFixed(1)}万`;
	return tokens.toLocaleString("en-US");
}

export interface BuildWorldBootstrapPromptInput {
	worldTitle: string;
	bindings: readonly CampaignNtqqGroupBinding[];
	syncResult?: NtqqSyncCampaignResult | null;
	syncWarning?: string | null;
	since?: string;
	bootstrapMode?: WenyouBootstrapMode;
	digest?: WenyouBootstrapDigestResult | null;
}

/** 构造全新空白世界的首轮抓群建档指令（支持内联预提纯史料包 1～2 轮快启，严格不编造模板） */
export function buildWorldBootstrapPrompt(input: BuildWorldBootstrapPromptInput): string {
	const title = input.worldTitle.trim() || "新建文游世界";
	const groupLines = input.bindings.map((b) => {
		const role = WENYOU_GROUP_ROLE_LABELS[b.role] ?? b.role;
		const name = b.groupName?.trim() || b.groupId;
		return `${role}「${name}」（群号 ${b.groupId}）`;
	});

	if (groupLines.length === 0 && !(input.digest?.digestId && input.digest.digestText.trim())) {
		return [
			`我刚刚创建了空白文游世界「${title}」，尚未绑定 QQ 群。`,
			"请你保持世界档案空白，不要编造任何预设剧情或架空模板。",
			"请先简洁告知我需要补充哪些信息（例如：点击右侧「绑定 QQ 群」勾选主群，或把历史群聊导出文本放入 00-群聊收集/），等我提供群聊记录后再为我抓取建档并生成首份局势书。",
		].join("\n");
	}

	const sinceNote = input.since ? `抽取起始日期：${input.since}。` : "";
	const groupScopeLine =
		groupLines.length > 0
			? `我刚刚创建了空白文游世界「${title}」，已绑定以下主要群聊：${groupLines.join("、")}。`
			: `我刚刚创建了空白文游世界「${title}」，已收集本地群聊记录。`;

	if (input.digest?.digestId && input.digest.digestText.trim()) {
		const modeLabel = input.digest.mode === "heavy" ? "重量全开" : "轻量省流";
		const syncStats = input.syncResult
			? `本次同步 ${input.syncResult.newlyIngested} 条消息（累计 ${input.syncResult.totalEvidenceCount} 条），`
			: "";
		return [
			groupScopeLine,
			`${sinceNote}${syncStats}系统已在本地完成确定性预提纯（${modeLabel}：原始 ${input.digest.rawMessageCount} 条 → 提纯 ${input.digest.keptUnitCount} 条，过滤水群 ${input.digest.noiseFilteredCount} 条，约 ${formatTokenEstimate(input.digest.estimatedTokensDs)} DS Tokens）。`,
			`以下已完整内联本次预提纯史料包（digestId: "${input.digest.digestId}"），无需再重复调用 wenyou_pull_qq 循环拉取。`,
			"请你严格以群聊原文为准（绝不编造群里没有出现的国家、数字或设定），在 1～2 轮内干净收工：",
			`1. 直接基于下方史料包调用 wenyou_publish_briefing({ digestId: "${input.digest.digestId}", ... }) 发布本世界首份局势书并推进各群游标（含【进度】【外交局势】【情报核查】与战略判断，每条关键论断附可点击 [sourceId]，严格区分 GM 裁定事实、单方宣传口径、内阁 [未定案草案] 与玩家 OOC）；`,
			"2. 同时将史料中已明确的世界设定、各国实册与已定案大事整理写入 01-设定与国力实册/ 与 04-编年史与条约/（附 [sourceId] 溯源），并将当前纪年、历法、公开时钟与各国/领袖硬数值沉淀进 wenyou_world_state（world-state.json），落盘后顺手调 wenyou_lint_world 体检一致性；",
			"3. 仅当某条被截断的长文确需核对细节时，再按 [sourceId] 定向调用 wenyou_lookup_source，切勿循环重拉全群。",
			"",
			`--- 本地预提纯史料包 (digestId: ${input.digest.digestId}) ---`,
			input.digest.digestText.trim(),
		].join("\n");
	}

	const syncNote = input.syncResult
		? `系统已尝试直读本机 NTQQ，本次新入库 ${input.syncResult.newlyIngested} 条消息（待汇报 ${input.syncResult.unreportedCount} 条）。`
		: input.syncWarning
			? `刚才自动拉取本机 QQ 消息时遇到提示：${input.syncWarning}。请仍先调用 wenyou_pull_qq 检查 00-群聊收集/ 或已入库证据。`
			: "请先调用 wenyou_pull_qq 拉取已绑定群聊的最新增量消息。";

	return [
		groupScopeLine,
		`${sinceNote}${syncNote}`,
		"请你基于真实群聊记录完成首轮抓取建档（严格以群聊原文为准，绝不编造群里没有出现的国家、数字或设定）：",
		"1. 先调用 wenyou_pull_qq 确认各绑定群最新增量，并结合 wenyou_read_memory / wenyou_lookup_source 梳理出本世界的背景设定、当前纪年/回合、核心国家与阵营、关键人物与已定案事件；",
		"2. 调用 wenyou_publish_briefing 发布本世界首份局势书（含【进度】【外交局势】【情报核查】与战略判断），每条关键论断均附可点击的 [sourceId]，严格区分 GM 裁定事实、单方宣传口径、小群未定案草案与玩家 OOC；",
		"3. 对群聊中已明确的世界设定、各国实册与已定案大事，直接整理写入 01-设定与国力实册/ 与 04-编年史与条约/（附 [sourceId] 溯源），同时调用 wenyou_world_state 将当前纪年、公开时钟与各国/领袖硬数值沉淀至 world-state.json，落盘后调 wenyou_lint_world 检查一致性；若目前抓取到的消息量较少或缺少某项关键设定，直接列出缺口提醒我补充对应群聊或文档。",
	].join("\n");
}

export interface BootstrapCampaignWorldInput {
	/** 若已有目标目录（例如在未初始化目录中点击初始化）则复用；否则自动新建空白目录 */
	existingCwd?: string;
	/** 可选自定义父目录（仅新建时生效；留空则建在默认 ~/.wenyou-pro/worlds 下） */
	parentDir?: string;
	worldTitle?: string;
	currentEra?: string;
	bindings: CampaignNtqqGroupBinding[];
	ntqqReady?: boolean;
	chatExportId?: string;
	scenarioScope?: WenyouScenarioScope;
	/** 首次同步单群拉取历史条数上限（默认 500，最高 20,000） */
	syncLimit?: number;
	/** 群消息抽取起始日期（YYYY-MM-DD）；留空表示不限日期 */
	since?: string;
	/** 建档模式：zero_token（仅同步建库 0 Token）| light（轻量省流）| heavy（重量全开） */
	bootstrapMode?: WenyouBootstrapMode;
	/** 向后兼容旧参数：未传 bootstrapMode 时，false 等价于 "zero_token"，true 默认走 "light" */
	autoStartAgent?: boolean;
}

export interface BootstrapCampaignWorldResult {
	cwd: string;
	worldTitle: string;
	syncResult: NtqqSyncCampaignResult | null;
	syncWarning: string | null;
	agentTriggered: "sent" | "prefilled" | "skipped";
}

function hasConfiguredModel(): boolean {
	const sessions = useSessionsStore.getState();
	return sessions.models.some((m) => m.authed);
}

/** 等当前工作区概览加载完再显式展开，避免 setOpen 与 syncActiveCwd 同时请求档案。 */
async function openWorldBriefing(cwd: string): Promise<void> {
	const canvas = useWenyouCanvasStore.getState();
	canvas.setActiveTab("briefing");
	canvas.setBriefingSubView("briefing");
	await canvas.syncActiveCwd(cwd);
	const latest = useWenyouCanvasStore.getState();
	if (!latest.open && sameDirectoryPath(latest.cwd, cwd)) latest.setOpen(true);
}

let openingDemo = false;

function captureNavigation() {
	const { activeSessionId, newSessionDraft } = useSessionsStore.getState();
	const cwd = newSessionDraft?.cwd;
	const generation = newSessionDraft?.generation;
	return () => {
		const current = useSessionsStore.getState();
		return (
			current.activeSessionId === activeSessionId &&
			current.newSessionDraft?.cwd === cwd &&
			current.newSessionDraft?.generation === generation
		);
	};
}

/** 打开本机示例副本。只读现有局势与地图，不触发初始化、采群或模型。 */
export async function openDemoCampaign(): Promise<void> {
	if (openingDemo) return;
	openingDemo = true;
	try {
		const stillOnStartPage = captureNavigation();
		const cwd = await getPi().wenyouOpenDemoCampaign();
		if (!stillOnStartPage()) return;
		useProjectsStore.getState().addKnownProject(cwd);
		useSessionsStore.getState().activateNewSessionDraftForCwd(cwd, LOCAL_ENVIRONMENT);
		await openWorldBriefing(cwd);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		pushExtensionToast(
			"error",
			`打开示例世界失败，${message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "")}`,
			"司命",
		);
	} finally {
		openingDemo = false;
	}
}

/**
 * 统一执行：创建/初始化空白世界 → 注册项目并切换上下文 → 保存绑群与直读同步 →
 * 0 Token 本地建库搜索 OR 生成预提纯史料包触发 Agent 1～2 轮建档。
 */
export async function bootstrapCampaignWorld(
	input: BootstrapCampaignWorldInput,
): Promise<BootstrapCampaignWorldResult> {
	const pi = getPi();
	const stillOnStartPage = captureNavigation();
	const execApi = getExecutionApi(LOCAL_ENVIRONMENT);
	const extendedExec = execApi as unknown as WenyouExtendedExecApi;

	const bootstrapMode: WenyouBootstrapMode = input.chatExportId
		? "zero_token"
		: input.bootstrapMode ?? (input.autoStartAgent === false ? "zero_token" : "light");
	const since = input.scenarioScope ? undefined : input.since?.trim() || undefined;

	const mainGroup = input.bindings.find((b) => b.role === "main") ?? input.bindings[0];
	const inferredTitle = input.worldTitle?.trim() || mainGroup?.groupName?.trim() || "";

	let cwd = input.existingCwd?.trim() || "";
	let worldTitle = inferredTitle;

	if (!cwd) {
		const created = await pi.wenyouCreateWorldDir({
			...(inferredTitle ? { worldTitle: inferredTitle } : {}),
			...(input.parentDir?.trim() ? { parentDir: input.parentDir.trim() } : {}),
			...(input.chatExportId ? { chatExportId: input.chatExportId } : {}),
		});
		cwd = created.cwd;
		worldTitle = created.worldTitle;
	}

	const overview = await execApi.wenyouInitCampaign({
		cwd,
		...(worldTitle ? { worldTitle } : {}),
		currentEra: input.currentEra?.trim() || "起始建档",
		...(input.scenarioScope ? { scenarioScope: input.scenarioScope } : {}),
	});
	const finalTitle = overview.worldTitle || worldTitle || "新建文游世界";

	// 信任前置 + 加入左侧项目列表 + 切换到该世界的新会话草稿页
	void execApi.ensureProjectTrust({ cwd }).catch(() => {});
	useProjectsStore.getState().addKnownProject(cwd);
	const activate = stillOnStartPage();
	if (activate) useSessionsStore.getState().activateNewSessionDraftForCwd(cwd, LOCAL_ENVIRONMENT);
	const generation = useSessionsStore.getState().newSessionDraft?.generation;
	if (!input.existingCwd && !input.chatExportId && !input.bindings.length && bootstrapMode === "zero_token") {
		if (activate) await openWorldBriefing(cwd);
		else pushExtensionToast("info", `已在后台创建「${finalTitle}」`, "司命");
		return { cwd, worldTitle: finalTitle, syncResult: null, syncWarning: null, agentTriggered: "skipped" };
	}

	let syncResult: NtqqSyncCampaignResult | null = null;
	let syncWarning: string | null = null;
	let pullQqResult: WenyouPullQqResult | null = null;

	if (input.chatExportId) {
		try {
			await pi.wenyouStageChatExport({ cwd, id: input.chatExportId });
		} catch {
			syncWarning =
				"未能复制选中的群聊文件。请重新选择文件，或在已创建世界的「局势书与台账」里查看离线导入指引。";
		}
	}

	if (!input.chatExportId && input.bindings.length > 0) {
		await pi.wenyouNtqqSaveCampaignBindings({ cwd, bindings: input.bindings });
		if (input.ntqqReady) {
			try {
				const limit = Math.max(1, Math.min(20_000, Math.floor(input.syncLimit ?? 500)));
				const syncCampaign = pi.wenyouNtqqSyncCampaign as unknown as (args: {
					cwd: string;
					groupId?: string;
					limit?: number;
					force?: boolean;
					since?: string;
				}) => Promise<NtqqSyncCampaignResult>;
				syncResult = await syncCampaign({
					cwd,
					limit,
					...(since ? { since } : {}),
				});
			} catch (error) {
				syncWarning = error instanceof Error ? error.message : String(error);
			}
		} else {
			syncWarning = "本机 NTQQ 解密环境尚未就绪，暂未自动拉取本机 QQ 消息";
		}
	}

	// 这里只扫描离线文件。已有绑定时，直读由上一步按就绪状态和用户选择的上限处理。
	if (!(input.chatExportId && syncWarning) && typeof extendedExec.wenyouPullQq === "function") {
		try {
			pullQqResult = await extendedExec.wenyouPullQq({
				cwd,
				...(since ? { since } : {}),
				...(input.bindings.length || input.chatExportId ? { skipNtqq: true } : {}),
			});
		} catch {
			if (input.chatExportId)
				syncWarning = "文件已复制，但入库失败。请在「局势书与台账」点「扫描群聊增量」重试。";
		}
	}
	if (input.chatExportId && !syncWarning && !pullQqResult?.newlyIngested) {
		syncWarning = "没有从文件中导入可用消息。请检查是否选中了完整的 QQ 群聊导出文件。";
	}

	const reportFileResult = () => {
		if (!input.chatExportId) return false;
		if (syncWarning) {
			pushExtensionToast("warning", `世界已创建，但群聊未完整导入：${syncWarning}`, "司命");
		} else if (pullQqResult) {
			pushExtensionToast(
				"info",
				`已从文件导入 ${pullQqResult.newlyIngested} 条消息，可在本地搜索原文。`,
				"司命",
			);
		}
		return true;
	};
	const fileResultReported = reportFileResult();

	const isStillFocusedOnNewWorldDraft = (): boolean => {
		const sessions = useSessionsStore.getState();
		return (
			activate &&
			sessions.activeSessionId === null &&
			sessions.newSessionDraft?.generation === generation &&
			sameDirectoryPath(sessions.newSessionDraft?.cwd, cwd)
		);
	};
	// 新卷宗创建成功后草稿会被消费，此时只认这次创建的卷宗及其所属世界。
	const ownsTarget = (sessionId: string | null): boolean => {
		if (!sessionId) return isStillFocusedOnNewWorldDraft();
		const sessions = useSessionsStore.getState();
		return (
			sessions.activeSessionId === sessionId &&
			sameDirectoryPath(sessions.sessions.find((s) => s.sessionId === sessionId)?.cwd, cwd)
		);
	};
	const skipped = (): BootstrapCampaignWorldResult => ({
		cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped",
	});

	if (!isStillFocusedOnNewWorldDraft()) {
		if (!fileResultReported)
			pushExtensionToast(
				"info",
				`「${finalTitle}」已在后台建档，未切换当前会话${syncWarning ? `。群聊同步提示：${syncWarning}` : ""}`,
				"司命",
			);
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	// 打开右侧文游画布并同步新世界概览
	const canvas = useWenyouCanvasStore.getState();
	await canvas.syncActiveCwd(cwd);
	if (!isStillFocusedOnNewWorldDraft()) {
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	if (bootstrapMode === "zero_token") {
		let localStats: WenyouLocalWorldStats | null = null;
		if (typeof extendedExec.wenyouGetLocalStats === "function") {
			try {
				localStats = await extendedExec.wenyouGetLocalStats({
					cwd,
					...(since ? { since } : {}),
				});
			} catch {
				// 统计读取失败不阻断 0 Token 建库收尾
			}
		}
		if (!isStillFocusedOnNewWorldDraft()) return skipped();
		canvas.openSearch("");
		await canvas.refreshOverview(cwd, { silent: true });
		const syncedCount =
			localStats?.totalEvidenceCount ??
			syncResult?.totalEvidenceCount ??
			syncResult?.newlyIngested ??
			pullQqResult?.totalEvidenceCount ??
			0;
		if (fileResultReported) {
			return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
		}
		if (syncWarning || pullQqResult?.ntqqWarning) {
			pushExtensionToast(
				"warning",
				`世界已创建，但群聊未完整导入：${syncWarning ?? pullQqResult?.ntqqWarning}`,
				"司命",
			);
		} else if ((syncResult?.newlyIngested ?? 0) > 0) {
			pushExtensionToast("info", `已同步 ${syncResult?.newlyIngested} 条群聊，可在本地搜索原文。`, "司命");
		} else if (syncResult) {
			pushExtensionToast("info", "同步完成：选中的群聊在此日期范围内没有新消息。", "司命");
		} else if (syncedCount > 0) {
			pushExtensionToast("info", `已收录 ${syncedCount} 条消息，可在本地搜索原文。`, "司命");
		} else {
			pushExtensionToast("info", `已创建空白世界「${finalTitle}」，尚未导入群聊。`, "司命");
		}
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	canvas.setActiveTab("briefing");
	canvas.setOpen(true);
	await canvas.refreshOverview(cwd, { silent: true });

	if (!isStillFocusedOnNewWorldDraft()) {
		pushExtensionToast(
			"info",
			`空白世界「${finalTitle}」已创建完成（你已切换到其他会话，未自动新建会话）`,
			"司命",
		);
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	if (syncWarning && input.bindings.length > 0 && !syncResult && !pullQqResult?.totalEvidenceCount) {
		pushExtensionToast("warning", `世界已创建，未同步到群聊：${syncWarning}`, "司命");
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	// 轻量 / 重量建档：存在绑定群或本地群聊证据时先本地生成预提纯史料包
	let digest: WenyouBootstrapDigestResult | null = null;
	let digestError: string | null = null;
	const hasAnyGroupOrEvidence =
		input.bindings.length > 0 ||
		(syncResult?.totalEvidenceCount ?? 0) > 0 ||
		(pullQqResult?.totalEvidenceCount ?? 0) > 0;

	if (hasAnyGroupOrEvidence && typeof extendedExec.wenyouBuildBootstrapDigest === "function") {
		try {
			digest = await extendedExec.wenyouBuildBootstrapDigest({
				cwd,
				mode: bootstrapMode,
				...(since ? { since } : {}),
			});
		} catch (error) {
			digestError = `生成建档摘要失败，${error instanceof Error ? error.message : String(error)}`;
		}
	}

	if (!isStillFocusedOnNewWorldDraft()) return skipped();
	// 摘要失败或为空时，禁止退回会再次抓群的通用指令自动消耗模型额度。
	const missingDigest = !digest?.digestId || !digest.digestText.trim();
	const needsDigest =
		input.scenarioScope || (hasAnyGroupOrEvidence && (hasConfiguredModel() || !syncWarning || since));
	if (digestError || (needsDigest && missingDigest)) {
		canvas.openSearch("");
		const reason =
			digestError ||
			digest?.emptyReason ||
			(input.scenarioScope ? "找不到指定的开本消息，请核对出处编号" : "没有可用的建档摘要，请检查群聊同步结果");
		pushExtensionToast("warning", `${reason}，未启动模型`, "司命");
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "skipped" };
	}

	const prompt = buildWorldBootstrapPrompt({
		worldTitle: finalTitle,
		bindings: input.bindings,
		syncResult,
		syncWarning,
		since,
		bootstrapMode,
		digest,
	});

	if (!hasConfiguredModel()) {
		fillWenyouPrompt(prompt, "briefing");
		useUiPreferencesStore.getState().openOnboarding(1);
		pushExtensionToast("info", `「${finalTitle}」已创建。接入模型后，回到对话发送建档指令。`, "司命");
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "prefilled" };
	}

	let sessionId: string | null = null;
	let optimisticId: string | null = null;
	try {
		sessionId = await useSessionsStore.getState().createSession();
		if (!ownsTarget(sessionId)) return skipped();
		if (!sessionId) {
			fillWenyouPrompt(prompt, "briefing");
			pushExtensionToast(
				"warning",
				`已创建世界「${finalTitle}」，未能自动建会话；抓群建档指令已填入输入框，直接回车即可开始`,
				"司命",
			);
			return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "prefilled" };
		}
		useTranscriptStore.getState().markAgentActive(sessionId, true);
		optimisticId = useTranscriptStore.getState().appendOptimisticUser(sessionId, {
			text: prompt,
			images: [],
		});
		await getExecutionApi(sessionId).prompt({ sessionId, text: prompt });
		const modeLabel = bootstrapMode === "heavy" ? "全量建档" : "省流建档";
		pushExtensionToast(
			"info",
			syncResult
				? `已创建「${finalTitle}」（同步 ${syncResult.newlyIngested} 条消息），司命已开始${modeLabel}`
				: `已创建「${finalTitle}」，司命已开始${modeLabel}`,
			"司命",
		);
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "sent" };
	} catch (error) {
		if (sessionId) {
			if (optimisticId) useTranscriptStore.getState().removeOptimisticUser(sessionId, optimisticId);
			useTranscriptStore.getState().markAgentActive(sessionId, false);
		}
		if (!ownsTarget(sessionId)) return skipped();
		fillWenyouPrompt(prompt, "briefing");
		const message = error instanceof Error ? error.message : String(error);
		pushExtensionToast(
			"warning",
			`世界「${finalTitle}」已创建，自动发送建档指令失败（${message}）；已填入输入框，可随时重试发送`,
			"司命",
		);
		return { cwd, worldTitle: finalTitle, syncResult, syncWarning, agentTriggered: "prefilled" };
	}
}
