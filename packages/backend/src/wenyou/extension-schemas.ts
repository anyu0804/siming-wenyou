import { INTEL_RELIABILITIES } from "@percho/shared";
import { Type } from "typebox";

export const initCampaignParams = Type.Object({
	worldTitle: Type.Optional(Type.String({ description: "战役/世界标题，例如「沧澜纪元」" })),
	currentEra: Type.Optional(Type.String({ description: "当前年代或轮次，例如「景平六年春」" })),
});

export const pullQqParams = Type.Object({
	groupId: Type.Optional(
		Type.String({ description: "可选：仅拉取指定群 ID；留空则扫描全部已绑定群与 00-群聊收集/" }),
	),
	mode: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("raw"), Type.Literal("digest")], {
			description:
				"输出模式：auto（默认，未汇报 <=80 条返回原样列表，>80 条单次生成预提纯史料包与 digestId）；raw=原样截断列表；digest=强制输出预提纯史料包",
		}),
	),
	since: Type.Optional(
		Type.String({ description: "可选起始日期/时间过滤（如 2026-11-20 或 2026-11-20 00:00:00）" }),
	),
	until: Type.Optional(
		Type.String({ description: "可选截止日期/时间过滤（如 2026-11-26 或 2026-11-26 23:59:59）" }),
	),
	maxMessages: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 300,
			description: "raw 模式下返回给模型的未汇报消息上限（默认 80，最大 300）",
		}),
	),
	historyLimit: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 20_000,
			description:
				"可选：本机 NTQQ 单群回溯拉取条数上限（1～20000；需要深挖更早传话原话时可指定如 2000～20000）",
		}),
	),
	backfill: Type.Optional(
		Type.Boolean({
			description: "可选：为 true 时忽略本机增量水位，按 historyLimit 向更早历史补抓并按时间线幂等去重入库",
		}),
	),
});

export const lookupSourceParams = Type.Object({
	sourceId: Type.Optional(Type.String({ description: "精确消息 sourceId，返回同群前后 N 条完整上下文" })),
	window: Type.Optional(
		Type.Number({
			minimum: 0,
			maximum: 200,
			description:
				"上下文前后各回溯条数（默认 30，单次最大 200 即前后共 401 条；可对首尾 sourceId 连续追源覆盖全库 20000 条/群）",
		}),
	),
	keyword: Type.Optional(
		Type.String({ description: "按关键词检索全库 L0 群聊证据（覆盖全部已入库历史，最高 20000 条/群）" }),
	),
	sender: Type.Optional(Type.String({ description: "按发言人筛选 L0 群聊证据" })),
	groupId: Type.Optional(Type.String({ description: "按群 ID 限定检索范围" })),
	since: Type.Optional(
		Type.String({ description: "可选起始时间过滤（如 2026-11-20 或 2026-11-20 12:00:00）" }),
	),
	until: Type.Optional(
		Type.String({ description: "可选截止时间过滤（如 2026-11-26 或 2026-11-26 23:59:59）" }),
	),
	order: Type.Optional(
		Type.Union([Type.Literal("latest"), Type.Literal("earliest")], {
			description:
				"检索排序：latest=最近命中（默认）；earliest=最早命中（追查传话最初原话与曲解链路时优先用 earliest）",
		}),
	),
	limit: Type.Optional(
		Type.Number({ minimum: 1, maximum: 200, description: "检索模式单次返回条数上限（默认 50，最大 200）" }),
	),
	focusInCanvas: Type.Optional(Type.Boolean({ description: "是否同步在右侧画布弹出该 sourceId 原文抽屉" })),
});

export const readMemoryParams = Type.Object({
	detail: Type.Optional(
		Type.Union([Type.Literal("index"), Type.Literal("brief"), Type.Literal("full")], {
			description:
				"详略档位：index=仅最新1份简报核心结论+最近15条台账+设定与编年史索引表（轻量模式默认）；brief=展开最新2份简报与少量核心摘要；full=完整展开设定与台账",
		}),
	),
	docPaths: Type.Optional(
		Type.Array(Type.String(), {
			description: "可选，按相对路径精读设定或编年史文档，支持 Markdown、DOCX、XLSX、PPTX 和 PDF。长文用 read 按 offset 续读。",
		}),
	),
	includeSettings: Type.Optional(
		Type.Boolean({ description: "是否包含 01-设定与国力实册 内容（默认 true）" }),
	),
	maxBriefings: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 10,
			description: "读取最近几份局势书（index 模式默认 1，其余默认 2）",
		}),
	),
});

export const publishBriefingParams = Type.Object({
	title: Type.String({ minLength: 1, description: "局势简报标题，如「景平六年春河朔局势简报」" }),
	turnLabel: Type.String({ minLength: 1, description: "轮次或年代标签，如「景平六年春」" }),
	headline: Type.String({ minLength: 1, description: "核心结论，先说结论再列细节" }),
	progressItems: Type.Array(
		Type.Object({
			title: Type.String({ minLength: 1 }),
			detail: Type.String({ minLength: 1 }),
			status: Type.Union([
				Type.Literal("settled"),
				Type.Literal("in_progress"),
				Type.Literal("pending_roll"),
				Type.Literal("blocked"),
			]),
			sourceRefs: Type.Array(Type.String()),
		}),
		{ description: "【进度】已落地裁定、进行中事项与待骰事项" },
	),
	diplomacySummary: Type.String({ minLength: 1, description: "【外交局势】各方阵营博弈、照会与条约动向" }),
	intelChecks: Type.Array(
		Type.Object({
			claim: Type.String({ minLength: 1 }),
			reliability: Type.Union(INTEL_RELIABILITIES.map((r) => Type.Literal(r))),
			verdict: Type.String({ minLength: 1 }),
			sourceRefs: Type.Array(Type.String()),
		}),
		{ description: "【情报核查】逐条区分 gm_fact / propaganda / unconfirmed_draft / player_ooc" },
	),
	strategicJudgment: Type.String({ minLength: 1, description: "战略判断与下一步行动建议" }),
	digestId: Type.Optional(
		Type.String({
			description:
				'可选：由 wenyou_pull_qq(mode="digest") 或启动预提纯返回的 digestId，传入后按工作区快照安全推进各群汇报游标',
		}),
	),
	advanceUpTo: Type.Optional(
		Type.Array(
			Type.Object({
				groupId: Type.String({ minLength: 1 }),
				upToSourceId: Type.String({ minLength: 1 }),
			}),
			{
				description: "可选：按群显式推进汇报游标至指定 sourceId（严格单调前进，不倒退）",
			},
		),
	),
	coveredSourceIds: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"本次简报覆盖的消息 sourceId；留空则按 digestId / advanceUpTo 或最近已暴露窗口安全推进游标，绝不吞掉未见积压",
		}),
	),
	ledgerUpdates: Type.Optional(
		Type.Array(
			Type.Object({
				category: Type.Union([
					Type.Literal("fact"),
					Type.Literal("treaty"),
					Type.Literal("military"),
					Type.Literal("economy"),
					Type.Literal("settlement"),
					Type.Literal("unconfirmed_draft"),
				]),
				faction: Type.Optional(Type.String()),
				summary: Type.String({ minLength: 1 }),
				sourceRefs: Type.Optional(Type.Array(Type.String())),
			}),
			{ description: "同步追加至 L1 滚动台账的条目；未定案内阁讨论必须用 unconfirmed_draft 隔离" },
		),
	),
});

export const writeCanonMarkdownParams = Type.Object({ relPath: Type.String(), content: Type.String() });

export const writePolicyDocxParams = Type.Object({
	title: Type.String({ minLength: 1, description: "国策或文书标题，如「景平六年春北周整军理财疏」" }),
	content: Type.String({
		minLength: 20,
		description: "国策正文（推荐采用清晰平实的自然段或一级编号条陈，直接落盘为 .md 与思源宋体 .docx）",
	}),
	actor: Type.Optional(Type.String({ description: "上疏/执行阵营或国家名" })),
	turnLabel: Type.Optional(Type.String({ description: "所属轮次/年代" })),
	serialNo: Type.Optional(Type.String({ description: "可选编号（如 002），留空自动递增" })),
	author: Type.Optional(Type.String({ description: "可选：Word 文档元数据作者署名（默认留空）" })),
});

export const openMapsParams = Type.Object({
	mode: Type.Union([
		Type.Literal("single"),
		Type.Literal("side-by-side"),
		Type.Literal("slider"),
		Type.Literal("pixi-sandbox"),
	]),
	leftMap: Type.Optional(Type.String({ description: "左侧/主地图相对路径或文件名关键词" })),
	rightMap: Type.Optional(Type.String({ description: "右侧对比地图相对路径或文件名关键词（双图比对用）" })),
	pixiUrl: Type.Optional(Type.String({ description: "可选外部 wenyou-pixi-app 沙盘地址" })),
});

export const inspectMapParams = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("inspect"), Type.Literal("diff")], {
		description:
			"list=列出工作区全部结构化地图快照；inspect=读取政权、邻国、城邦方位/海港与兵力；diff=对比两份快照的领土、易手城邦与兵力变化",
	}),
	target: Type.Optional(
		Type.String({ description: "快照相对路径或文件名关键词（inspect 默认最新快照；diff 作为前一期基准）" }),
	),
	compareTo: Type.Optional(
		Type.String({ description: "仅 diff 使用：后一期快照相对路径或关键词（留空默认最新快照）" }),
	),
	theaterId: Type.Optional(Type.String({ description: "可选：多战区工程中指定战区 mapId 或战区名" })),
	faction: Type.Optional(
		Type.String({ description: "可选：仅 inspect 使用，按政权/城邦/部队关键词过滤以控制输出长度" }),
	),
	maxBurgs: Type.Optional(
		Type.Number({ minimum: 1, maximum: 100, description: "可选：最多返回城邦条数（默认 40）" }),
	),
});

const worldMetricSchema = Type.Object({
	value: Type.Number(),
	label: Type.Optional(Type.String()),
	unit: Type.Optional(Type.String()),
	min: Type.Optional(Type.Number()),
	max: Type.Optional(Type.Number()),
});

export const worldStateParams = Type.Object({
	action: Type.Union([Type.Literal("read"), Type.Literal("upsert"), Type.Literal("settle")], {
		description:
			"read=读取 world-state.json 权威数值；upsert=初始化或合并更新纪年/历法/时钟/实体硬数值/禁用词约束/公式；settle=执行确定性四则与公式结算（零心算，可 dryRun 试算）并自动记入 rolling-ledger.json",
	}),
	entityId: Type.Optional(Type.String({ description: "仅 read 使用：按实体 ID 或名称过滤" })),
	kind: Type.Optional(
		Type.Union([
			Type.Literal("faction"),
			Type.Literal("character"),
			Type.Literal("organization"),
			Type.Literal("region"),
			Type.Literal("other"),
		]),
	),
	calendar: Type.Optional(
		Type.Object({
			currentTurn: Type.Optional(Type.Number({ minimum: 0 })),
			currentEra: Type.Optional(Type.String()),
			baseYear: Type.Optional(Type.Number()),
			eraSystems: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String({ minLength: 1 }),
						name: Type.String({ minLength: 1 }),
						offsetToBase: Type.Number(),
						aliases: Type.Optional(Type.Array(Type.String())),
					}),
				),
			),
		}),
	),
	clocks: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ minLength: 1 }),
				title: Type.String({ minLength: 1 }),
				current: Type.Number(),
				max: Type.Number(),
				visibility: Type.Optional(Type.Union([Type.Literal("public"), Type.Literal("secret")])),
				note: Type.Optional(Type.String()),
				sourceRefs: Type.Optional(Type.Array(Type.String())),
			}),
		),
	),
	removeClockIds: Type.Optional(Type.Array(Type.String())),
	entities: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ minLength: 1 }),
				kind: Type.Union([
					Type.Literal("faction"),
					Type.Literal("character"),
					Type.Literal("organization"),
					Type.Literal("region"),
					Type.Literal("other"),
				]),
				name: Type.String({ minLength: 1 }),
				aliases: Type.Optional(Type.Array(Type.String())),
				status: Type.Optional(
					Type.Union([
						Type.Literal("active"),
						Type.Literal("eliminated"),
						Type.Literal("deceased"),
						Type.Literal("archived"),
					]),
				),
				birthYear: Type.Optional(Type.Number()),
				metrics: Type.Record(Type.String(), worldMetricSchema),
				tags: Type.Optional(Type.Array(Type.String())),
				notes: Type.Optional(Type.String()),
				sourceRefs: Type.Optional(Type.Array(Type.String())),
			}),
		),
	),
	removeEntityIds: Type.Optional(Type.Array(Type.String())),
	replaceEntityMetrics: Type.Optional(Type.Boolean()),
	constraints: Type.Optional(
		Type.Object({
			forbiddenTerms: Type.Optional(
				Type.Array(
					Type.Object({
						term: Type.String({ minLength: 1 }),
						reason: Type.String({ minLength: 1 }),
						allowPattern: Type.Optional(Type.String()),
						severity: Type.Optional(Type.Union([Type.Literal("error"), Type.Literal("warning")])),
					}),
				),
			),
			numericTolerancePct: Type.Optional(Type.Number({ minimum: 0 })),
			ageTolerance: Type.Optional(Type.Number({ minimum: 0 })),
		}),
	),
	replaceForbiddenTerms: Type.Optional(Type.Boolean()),
	formulas: Type.Optional(
		Type.Record(
			Type.String(),
			Type.Object({
				label: Type.Optional(Type.String()),
				expression: Type.String({ minLength: 1 }),
				description: Type.Optional(Type.String()),
			}),
		),
	),
	removeFormulaKeys: Type.Optional(Type.Array(Type.String())),
	operations: Type.Optional(
		Type.Array(
			Type.Object({
				targetKind: Type.Optional(Type.Union([Type.Literal("entity"), Type.Literal("clock")])),
				targetId: Type.String({ minLength: 1 }),
				metric: Type.Optional(Type.String()),
				op: Type.Union([
					Type.Literal("add"),
					Type.Literal("sub"),
					Type.Literal("set"),
					Type.Literal("mul"),
					Type.Literal("formula"),
				]),
				amount: Type.Optional(Type.Number()),
				expression: Type.Optional(Type.String()),
				vars: Type.Optional(Type.Record(Type.String(), Type.Number())),
				label: Type.Optional(Type.String()),
				unit: Type.Optional(Type.String()),
				min: Type.Optional(Type.Number()),
				max: Type.Optional(Type.Number()),
				reason: Type.Optional(Type.String()),
			}),
			{ description: "仅 settle 使用：由代码精确执行的数值/公式结算列表" },
		),
	),
	dryRun: Type.Optional(Type.Boolean({ description: "仅 settle 使用：为 true 时仅试算不落盘" })),
	turnLabel: Type.Optional(Type.String({ description: "仅 settle 使用：本轮结算纪年/回合标签" })),
	advanceTurn: Type.Optional(Type.Number({ description: "仅 settle 使用：结算后推进的回合增量（如 1）" })),
	newEra: Type.Optional(Type.String({ description: "仅 settle 使用：结算后更新的 currentEra" })),
	newBaseYear: Type.Optional(Type.Number({ description: "仅 settle 使用：结算后更新的 baseYear" })),
	summary: Type.Optional(Type.String({ description: "仅 settle 使用：写入 rolling-ledger.json 的结算说明" })),
	faction: Type.Optional(Type.String({ description: "仅 settle 使用：台账归属阵营" })),
	category: Type.Optional(
		Type.Union([
			Type.Literal("settlement"),
			Type.Literal("economy"),
			Type.Literal("military"),
			Type.Literal("fact"),
			Type.Literal("treaty"),
			Type.Literal("unconfirmed_draft"),
		]),
	),
	sourceRefs: Type.Optional(Type.Array(Type.String())),
});

export const lintWorldParams = Type.Object({
	scope: Type.Optional(
		Type.Union(
			[
				Type.Literal("all"),
				Type.Literal("settings"),
				Type.Literal("chronicles"),
				Type.Literal("briefings"),
				Type.Literal("policies"),
			],
			{ description: "检查范围：all（默认，全量设定/编年史/简报/国策）或单一目录" },
		),
	),
	extraForbiddenTerms: Type.Optional(
		Type.Array(
			Type.Object({
				term: Type.String({ minLength: 1 }),
				reason: Type.String({ minLength: 1 }),
				allowPattern: Type.Optional(Type.String()),
				severity: Type.Optional(Type.Union([Type.Literal("error"), Type.Literal("warning")])),
			}),
			{ description: "可选：本次体检临时追加的禁用概念词表" },
		),
	),
	maxIssues: Type.Optional(
		Type.Number({ minimum: 1, maximum: 200, description: "最多展开的问题条数（默认 40）" }),
	),
});
