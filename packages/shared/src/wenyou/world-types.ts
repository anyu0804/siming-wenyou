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
