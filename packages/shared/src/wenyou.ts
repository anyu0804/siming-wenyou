/**
 * 司命 (Siming) 跨进程领域契约（共享纯类型与轻量解析工具；零 Electron/React/Node 依赖）。
 */

export const WENYOU_STANDARD_DIRS = [
	"00-群聊收集",
	"01-设定与国力实册",
	"02-局势简报与台账",
	"03-国策与文书",
	"04-编年史与条约",
	"05-沙盘与图集",
	"private",
	".wenyou",
] as const;

export const WENYOU_ASSET_PROTOCOL = "wenyou-asset";

export function buildWenyouAssetUrl(cwd: string, relPath: string, versionTag?: number | string): string {
	const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const params = new URLSearchParams({ cwd, path: normalized });
	if (versionTag !== undefined && versionTag !== "") {
		params.set("v", String(versionTag));
	}
	return `${WENYOU_ASSET_PROTOCOL}://vault?${params.toString()}`;
}

export const WENYOU_MAP_BRIDGE_PROTOCOL = "wenyou-map-bridge/v1";
export const WENYOU_ACTIVE_SANDBOX_FILE = "active-sandbox.json";
export const WENYOU_ACTIVE_SANDBOX_PATH = `05-沙盘与图集/${WENYOU_ACTIVE_SANDBOX_FILE}`;
export const WENYOU_EMPTY_SANDBOX_CONTENT = '{"format":"wenyou-sandbox-empty","version":1}';
export const WENYOU_SANDBOX_PROTOCOL = "wenyou-sandbox";
export const BUILTIN_PIXI_SANDBOX_URL = `${WENYOU_SANDBOX_PROTOCOL}://app/index.html`;
export const DEFAULT_PIXI_SANDBOX_URL = BUILTIN_PIXI_SANDBOX_URL;
export const PIXI_SANDBOX_PRESET_URLS = [
	BUILTIN_PIXI_SANDBOX_URL,
	"http://127.0.0.1:5173",
	"http://127.0.0.1:5174",
] as const;

export function buildBuiltinSandboxUrl(workspaceKey?: string | null): string {
	const trimmed = workspaceKey?.trim();
	if (!trimmed) return BUILTIN_PIXI_SANDBOX_URL;
	const params = new URLSearchParams({ workspace: trimmed });
	return `${BUILTIN_PIXI_SANDBOX_URL}?${params.toString()}`;
}

/**
 * 校验 http(s) 主机名是否为本机回环（localhost / 127.0.0.0/8 / ::1）或私有局域网主机
 * （RFC1918 10.x / 172.16-31.x / 192.168.x、链路本地 169.254.x、mDNS *.local），明确拒绝公网域名与公网 IP。
 */
export function isLoopbackOrPrivateLanHostname(rawHostname: string): boolean {
	const trimmed = rawHostname.trim().toLowerCase();
	if (!trimmed) return false;
	const host = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	if (!host) return false;
	if (host === "localhost" || host === "::1") return true;

	const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4Match) {
		const a = Number(ipv4Match[1]);
		const b = Number(ipv4Match[2]);
		const c = Number(ipv4Match[3]);
		const d = Number(ipv4Match[4]);
		if (a > 255 || b > 255 || c > 255 || d > 255) return false;
		if (a === 127) return true;
		if (a === 10) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 169 && b === 254) return true;
		return false;
	}

	return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.local$/.test(host);
}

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

export type RollingLedgerCategory =
	| "fact"
	| "treaty"
	| "military"
	| "economy"
	| "settlement"
	| "unconfirmed_draft";

export interface RollingLedgerNumericChange {
	/** 实体 ID 或时钟 ID（如 "north-zhou"、"leader-zhang"、"clock-war"） */
	targetId: string;
	/** 目标展示名（如 "北周"、"张督军"） */
	targetName: string;
	/** 目标类型 */
	targetKind: "entity" | "clock";
	/** 指标键（时钟固定为 "current"） */
	metric: string;
	/** 指标展示名 */
	label?: string;
	/** 单位 */
	unit?: string;
	/** 结算运算类型 */
	op: WorldSettleOp;
	/** 原始表达式或运算说明 */
	expression?: string;
	/** 结算前值 */
	before: number;
	/** 实际净变动（after - before） */
	delta: number;
	/** 结算后值 */
	after: number;
	/** 是否触发 min/max 裁剪 */
	clamped?: boolean;
	/** 变动原因 */
	reason?: string;
}

export interface RollingLedgerEntry {
	id: string;
	category: RollingLedgerCategory;
	/** category === "unconfirmed_draft" 时强制标为 "[未定案草案]" */
	tag: string;
	faction?: string;
	summary: string;
	updatedAt: string;
	sourceRefs: string[];
	/** 确定性结算引擎写回的结构化数值变动明细（向后兼容纯文本台账） */
	numericChanges?: RollingLedgerNumericChange[];
}

export interface WorldEraSystem {
	/** 历法唯一标识，如 "ad" / "roc" / "jingping" */
	id: string;
	/** 历法前缀名（匹配正文 "<name><年份>年"），如 "公元" / "民国" / "景平" */
	name: string;
	/** 换算偏移：systemYear + offsetToBase = baseYear（如公元 0、民国 1911） */
	offsetToBase: number;
	/** 可选别名（如 ["中华民国"]） */
	aliases?: string[];
}

export interface WorldCalendarState {
	/** 当前回合号 */
	currentTurn: number;
	/** 当前纪年展示串，如 "景平六年春" / "民国25年秋" */
	currentEra: string;
	/** 可选基准年份数值（如 1936 或 6），用于年龄核验与多历法换算 */
	baseYear?: number;
	/** 可选多历法换算体系表 */
	eraSystems?: WorldEraSystem[];
}

export interface WorldClockState {
	id: string;
	title: string;
	current: number;
	max: number;
	visibility?: "public" | "secret";
	note?: string;
	sourceRefs?: string[];
}

export interface WorldMetricState {
	value: number;
	label?: string;
	unit?: string;
	min?: number;
	max?: number;
}

export type WorldEntityKind = "faction" | "character" | "organization" | "region" | "other";
export type WorldEntityStatus = "active" | "eliminated" | "deceased" | "archived";

export interface WorldEntityState {
	id: string;
	kind: WorldEntityKind;
	name: string;
	aliases?: string[];
	status?: WorldEntityStatus;
	/** 可选出生基准年份（与 calendar.baseYear 联合校验 age 指标） */
	birthYear?: number;
	/** 规则中立硬数值指标字典（键值自由定义） */
	metrics: Record<string, WorldMetricState>;
	tags?: string[];
	notes?: string;
	sourceRefs?: string[];
}

export interface WorldForbiddenTermRule {
	term: string;
	reason: string;
	/** 可选例外正则或子串（命中上下文时放行） */
	allowPattern?: string;
	severity?: "error" | "warning";
}

export interface WorldConstraintRules {
	/** 禁用概念 / 已取消实体残留词表 */
	forbiddenTerms?: WorldForbiddenTermRule[];
	/** 跨文件数值比对允许误差百分比（默认 0，严格一致） */
	numericTolerancePct?: number;
	/** 出生年与年龄允许偏差（默认 0；东亚虚岁可设 1） */
	ageTolerance?: number;
}

export interface WorldFormulaDef {
	label?: string;
	/** 安全四则与白名单函数表达式（零 eval） */
	expression: string;
	description?: string;
}

export interface WorldStateDocument {
	schemaVersion: 1;
	updatedAt: string;
	calendar: WorldCalendarState;
	clocks: WorldClockState[];
	entities: Record<string, WorldEntityState>;
	constraints?: WorldConstraintRules;
	formulas?: Record<string, WorldFormulaDef>;
}

export type WorldSettleOp = "add" | "sub" | "set" | "mul" | "formula";

export interface WorldSettleOperation {
	targetKind?: "entity" | "clock";
	targetId: string;
	metric?: string;
	op: WorldSettleOp;
	amount?: number;
	expression?: string;
	vars?: Record<string, number>;
	label?: string;
	unit?: string;
	min?: number;
	max?: number;
	reason?: string;
}

export type WorldLintScope = "all" | "settings" | "chronicles" | "briefings" | "policies";
export type WorldLintSeverity = "error" | "warning" | "info";
export type WorldLintRuleId =
	| "forbidden_term"
	| "calendar_mismatch"
	| "era_drift"
	| "age_mismatch"
	| "metric_out_of_bounds"
	| "clock_out_of_bounds"
	| "cross_file_numeric_drift"
	| "eliminated_entity_reference"
	| "manifest_state_drift"
	| "state_file_invalid";

export interface WorldLintIssue {
	ruleId: WorldLintRuleId;
	severity: WorldLintSeverity;
	relPath: string;
	line?: number;
	column?: number;
	message: string;
	snippet?: string;
	expected?: string;
	actual?: string;
	suggestion?: string;
}

export interface WorldLintSummary {
	ok: boolean;
	errorCount: number;
	warningCount: number;
	infoCount: number;
	scannedFiles: number;
}

export interface WorldLintReport extends WorldLintSummary {
	checkedAt: string;
	hasWorldState: boolean;
	issues: WorldLintIssue[];
}

export interface WorldSettleResult {
	dryRun: boolean;
	updatedAt: string;
	turnLabel?: string;
	changes: RollingLedgerNumericChange[];
	ledgerEntry?: RollingLedgerEntry;
	state: WorldStateDocument;
	lintSummary?: WorldLintSummary;
}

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

export interface MapAssetItem {
	id: string;
	name: string;
	relPath: string;
	assetUrl: string;
	ext: string;
	yearLabel?: string;
	theater?: string;
	sizeBytes: number;
	modifiedAt: number;
}

export type CardinalSector = "中枢" | "正北" | "东北" | "正东" | "东南" | "正南" | "西南" | "正西" | "西北";

export type MapSnapshotFormat = "wenyou-project" | "fmg-map";

export interface MapTheaterBrief {
	mapId: string;
	name: string;
	stateCount: number;
	burgCount: number;
	unitCount: number;
}

export interface MapSnapshotSummary {
	id: string;
	name: string;
	relPath: string;
	format: MapSnapshotFormat;
	intentionallyEmpty?: true;
	version?: number;
	yearLabel?: string;
	theaters: MapTheaterBrief[];
	sizeBytes: number;
	modifiedAt: number;
}

export interface MapStateSummary {
	stateId: number;
	name: string;
	color?: string;
	cellCount: number;
	burgCount: number;
	capitalName?: string;
	totalPopulation: number;
	totalPersonnel: number;
	unitCount: number;
	sector?: CardinalSector;
	neighborStateNames: string[];
}

export interface MapBurgSummary {
	burgId: number;
	name: string;
	stateId: number;
	stateName: string;
	isCapital: boolean;
	isPort: boolean;
	population: number;
	x: number;
	y: number;
	normX: number;
	normY: number;
	sector: CardinalSector;
}

export interface MapUnitSummary {
	unitId: string;
	name: string;
	side?: string;
	branch?: string;
	echelon?: string;
	personnel: number;
	status?: string;
	x?: number;
	y?: number;
	sector?: CardinalSector;
	nearestBurgName?: string;
	nearestBurgDistanceKm?: number;
}

export interface MapDistancePairKm {
	from: string;
	to: string;
	distanceKm: number;
}

export interface MapInspectResult {
	relPath: string;
	format: MapSnapshotFormat;
	baseKind?: "fmg" | "image";
	imageAssetPath?: string;
	kmPerPixel?: number;
	mapWidthKm?: number;
	theaterId: string;
	theaterName: string;
	availableTheaters: Array<{ mapId: string; name: string }>;
	width: number;
	height: number;
	totalLandCells: number;
	states: MapStateSummary[];
	burgs: MapBurgSummary[];
	units: MapUnitSummary[];
	keyDistancesKm?: MapDistancePairKm[];
	frontlineCount: number;
	arrowCount: number;
	fieldBattleCount: number;
}

export interface MapStateDeltaItem {
	stateId: number;
	stateName: string;
	beforeCells: number;
	afterCells: number;
	netCells: number;
	gainedCells: number;
	lostCells: number;
	beforePersonnel: number;
	afterPersonnel: number;
	netPersonnel: number;
}

export interface MapTransferredBurg {
	burgId: number;
	burgName: string;
	isCapital: boolean;
	isPort: boolean;
	fromStateId: number;
	fromStateName: string;
	toStateId: number;
	toStateName: string;
	sector: CardinalSector;
}

export interface MapSnapshotDiffResult {
	fromRelPath: string;
	toRelPath: string;
	theaterId: string;
	theaterName: string;
	changedCellCount: number;
	stateDeltas: MapStateDeltaItem[];
	transferredBurgs: MapTransferredBurg[];
	addedBurgs: string[];
	removedBurgs: string[];
	beforeTotalPersonnel: number;
	afterTotalPersonnel: number;
	netTotalPersonnel: number;
	frontlineDelta: number;
	summaryText: string;
}

export interface SandboxProbeResult {
	url: string;
	reachable: boolean;
	statusCode?: number;
	latencyMs: number;
	title?: string;
	error?: string;
}

export type WenyouBridgeHostMessage =
	| { protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL; type: "ping"; requestId?: string; bridgeToken?: string }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "sync_context";
			bridgeToken?: string;
			payload: {
				worldId: string;
				worldTitle: string;
				currentEra: string;
				viewer?: string;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "load_project";
			requestId?: string;
			bridgeToken?: string;
			payload: {
				fileName: string;
				projectJson: string;
				forceOverwrite?: boolean;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "request_export_project";
			requestId?: string;
			bridgeToken?: string;
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "reset_sandbox";
			requestId?: string;
			bridgeToken?: string;
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "create_image_theater";
			requestId?: string;
			bridgeToken?: string;
			payload: {
				name: string;
				imageUrl: string;
				imageRelPath?: string;
				gridPreset?: "coarse" | "standard" | "fine";
				mapWidthKm?: number;
			};
	  };

export type WenyouBridgeSandboxMessage =
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "ready" | "pong";
			requestId?: string;
			payload: {
				version: string;
				activeMapId: string | null;
				mapName: string | null;
				theaterCount: number;
				intentionallyEmpty?: true;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "context_acked";
			payload: {
				worldId: string;
				currentEra: string;
				activeMapId: string | null;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "project_loaded";
			requestId?: string;
			payload: {
				ok: boolean;
				activeMapId?: string | null;
				mapName?: string | null;
				theaterCount?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "project_exported";
			requestId?: string;
			payload: {
				ok: boolean;
				projectJson?: string;
				activeMapId?: string | null;
				mapName?: string | null;
				theaterCount?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "image_theater_created";
			requestId?: string;
			payload: {
				ok: boolean;
				activeMapId?: string | null;
				mapName?: string | null;
				cellCount?: number;
				kmPerPixel?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "autosave_project";
			payload: {
				projectJson: string;
				activeMapId: string;
				mapName: string;
				theaterCount: number;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "selection_changed";
			payload: {
				kind: "burg" | "unit";
				id: number | string;
				name: string;
				stateName?: string;
				personnel?: number;
				x?: number;
				y?: number;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "focus_source";
			payload: {
				sourceId: string;
				highlightQuote?: string;
			};
	  };

export interface WenyouCanonDocSummary {
	relPath: string;
	title: string;
	kind: "setting" | "chronicle";
	turn?: number;
	era?: string;
	charCount?: number;
	excerpt?: string;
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

export interface WenyouPullQqResult {
	cwd: string;
	newlyIngested: number;
	skippedDuplicates: number;
	totalEvidenceCount: number;
	unreportedMessages: EvidenceMessageRecord[];
	cursors: GroupCursorRecord[];
	/** 本次经本机 NTQQ VFS 直读新同步进 L0 的条数（未启用或无绑定群时为 0/undefined） */
	ntqqSyncedCount?: number;
	/** 本机 NTQQ 直读出现非致命提示/告警时的说明（不影响 00-群聊收集/ 文件采集） */
	ntqqWarning?: string;
}

/** 本机 NTQQ 配置（仅落盘用户本机 ~/.wenyou-pro/ntqq/config.json，绝不写入任何可分享战役目录） */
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
