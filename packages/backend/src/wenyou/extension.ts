import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineTool, type InlineExtension } from "@earendil-works/pi-coding-agent";
import {
	INTEL_RELIABILITIES,
	type WenyouCanvasEvent,
	type WenyouWeightMode,
	type WorldLintSummary,
} from "@percho/shared";
import { Type } from "typebox";
import { DEFAULT_PULL_EXPOSURE_LIMIT, type WenyouService } from "./service";
import { formatWorldLintReportText } from "./world-lint";
import { formatMetricNumber, formatSignedDelta, formatWorldStateSummary } from "./world-state";

export interface WenyouExtensionOptions {
	service: WenyouService;
	cwd: string;
	getWeightMode?: () => WenyouWeightMode;
}

const initCampaignParams = Type.Object({
	worldTitle: Type.Optional(Type.String({ description: "战役/世界标题，例如「沧澜纪元」" })),
	currentEra: Type.Optional(Type.String({ description: "当前年代或轮次，例如「景平六年春」" })),
});

const pullQqParams = Type.Object({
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

const lookupSourceParams = Type.Object({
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

const readMemoryParams = Type.Object({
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

const publishBriefingParams = Type.Object({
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

const writePolicyDocxParams = Type.Object({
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

const openMapsParams = Type.Object({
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

const inspectMapParams = Type.Object({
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

const worldStateParams = Type.Object({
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

const lintWorldParams = Type.Object({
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

function formatLintHintLine(summary?: WorldLintSummary): string {
	if (!summary || summary.ok) return "";
	return `\n[世界观体检提醒] 当前工作区检出 ${summary.errorCount} 个错误、${summary.warningCount} 个警告（共扫描 ${summary.scannedFiles} 份档案），建议调用 wenyou_lint_world 查看明细。`;
}

/**
 * 司命 (Siming) 核心内联扩展：
 * - 注册文游专职工具（采集/回查/记忆/局势书/国策.docx生成/双屏地图/地图快照核账/按需初始化）
 * - 在文游工作区内通过 before_agent_start 单调 Append-only 注入 <=80 字极简态势头（仅首次或变化时追加，保护 100% 前缀缓存）
 */
export function makeWenyouExtension(options: WenyouExtensionOptions): InlineExtension {
	const { service, cwd, getWeightMode } = options;

	return {
		name: "wenyou",
		factory: (pi) => {
			let activeSessionId: string | undefined;
			let lastInjectedStatus: string | undefined;

			const currentWeightMode = (): WenyouWeightMode => (getWeightMode?.() === "heavy" ? "heavy" : "light");

			pi.on("session_start", (_event, ctx) => {
				activeSessionId = ctx.sessionManager.getSessionId();
				lastInjectedStatus = undefined;
				try {
					const branch = ctx.sessionManager.getBranch?.() ?? [];
					for (let i = branch.length - 1; i >= 0; i -= 1) {
						const entry = branch[i] as
							| { type?: unknown; customType?: unknown; content?: unknown }
							| undefined;
						if (
							entry?.type === "custom_message" &&
							entry.customType === "wenyou-workspace-status" &&
							typeof entry.content === "string"
						) {
							lastInjectedStatus = entry.content;
							break;
						}
					}
				} catch {
					// ignore if sessionManager stub has no getBranch
				}
			});

			pi.on("session_shutdown", () => {
				activeSessionId = undefined;
				lastInjectedStatus = undefined;
			});

			pi.on("session_compact", () => {
				lastInjectedStatus = undefined;
			});

			pi.on("session_tree", () => {
				lastInjectedStatus = undefined;
			});

			// 1. wenyou_init_campaign（轻量模式下若工作区已有 manifest.json 则跳过注册以节省工具 schema 开销）
			if (!(currentWeightMode() === "light" && existsSync(join(cwd, "manifest.json")))) {
				pi.registerTool(
					defineTool({
						name: "wenyou_init_campaign",
						label: "初始化文游工作区",
						annotations: { readOnlyHint: false, idempotentHint: true },
						description:
							"在当前项目目录初始化标准司命 (Siming) 文游战役目录结构（00-群聊收集 至 05-沙盘与图集、private、.wenyou 及 manifest.json）。",
						promptSnippet: "wenyou_init_campaign({worldTitle?, currentEra?})",
						parameters: initCampaignParams,
						execute: async (_id, params, _sig, _upd, ctx) => {
							const workDir = ctx.cwd || cwd;
							const overview = await service.initCampaign(workDir, {
								worldTitle: params.worldTitle,
								currentEra: params.currentEra,
								sessionId: activeSessionId,
							});
							return {
								content: [
									{
										type: "text",
										text: `已初始化文游工作区「${overview.worldTitle}」（轮次：${overview.currentEra ?? "未定"}），标准目录 00~05 与工作区元数据已就绪。`,
									},
								],
								details: { wenyouAction: "init_campaign", worldTitle: overview.worldTitle },
							};
						},
					}),
				);
			}

			// 2. wenyou_pull_qq
			pi.registerTool(
				defineTool({
					name: "wenyou_pull_qq",
					label: "增量拉取 QQ 群聊",
					annotations: { readOnlyHint: false, idempotentHint: true },
					description:
						"增量拉取已绑定本机 QQ 群与 00-群聊收集/ 群聊记录并按指纹幂等入库 L0；未汇报 <=80 条直接返回原样消息，>80 条在 auto/digest 模式下单次生成预提纯史料包与 digestId，避免循环拉取。",
					promptSnippet:
						"wenyou_pull_qq({groupId?, mode?, since?, until?, maxMessages?, historyLimit?, backfill?})",
					parameters: pullQqParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const res = await service.pullQq(workDir, params.groupId, activeSessionId, {
							historyLimit: params.historyLimit,
							backfill: params.backfill,
							since: params.since,
							until: params.until,
						});
						const cursorLines = res.cursors.map(
							(c) =>
								`- ${c.groupName} (${c.groupId}/${c.role}): 总入库 ${c.totalIngested}，未汇报 ${c.unreportedCount}（已报至 ${c.lastReportedSourceId ?? "无"}）`,
						);
						const requestedMode = params.mode ?? "auto";
						const useDigest =
							requestedMode === "digest" ||
							(requestedMode === "auto" && res.unreportedMessages.length > DEFAULT_PULL_EXPOSURE_LIMIT);

						if (useDigest) {
							const weightMode = currentWeightMode();
							const digest = await service.buildDigestForMessages(workDir, res.unreportedMessages, {
								mode: weightMode,
								since: params.since,
								until: params.until,
							});
							const summaryLines = [
								`增量采集完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（其中本机 NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，跳过重复 ${res.skippedDuplicates} 条，总证据 ${res.totalEvidenceCount} 条，本次未汇报范围 ${res.unreportedMessages.length} 条。`,
								...(res.ntqqWarning ? [`[本机 NTQQ 提示] ${res.ntqqWarning}`] : []),
								"",
								"各群游标：",
								...(cursorLines.length
									? cursorLines
									: [
											"（暂无群聊记录，可在右侧「局势书与台账」绑定本机 QQ 群或将聊天记录放入 00-群聊收集/）",
										]),
								"",
							];
							if (digest.digestId) {
								summaryLines.push(
									`已自动生成预提纯史料包（mode=${digest.mode}，digestId="${digest.digestId}"，原始 ${digest.rawMessageCount} 条 → 滤水 ${digest.noiseFilteredCount} 条 → 精华 ${digest.keptUnitCount} 单元，约 ${digest.estimatedTokensDs} DS tokens / ${digest.estimatedTokensOai} OAI tokens）：`,
									"",
									digest.digestText,
									"",
									`提示：发布局势简报时直接传入 digestId: "${digest.digestId}" 即可按快照一次性安全推进本批已覆盖各群游标。`,
								);
							} else {
								summaryLines.push(digest.emptyReason ?? "本次未汇报范围内暂无有效史料消息。");
							}
							return {
								content: [{ type: "text", text: summaryLines.join("\n") }],
								details: {
									wenyouAction: "pull_qq",
									mode: "digest",
									digestId: digest.digestId,
									newlyIngested: res.newlyIngested,
									unreportedCount: res.unreportedMessages.length,
									keptUnitCount: digest.keptUnitCount,
									noiseFilteredCount: digest.noiseFilteredCount,
								},
							};
						}

						const cap = params.maxMessages ?? DEFAULT_PULL_EXPOSURE_LIMIT;
						const eligible = await service.scenarioEvidence(workDir, res.unreportedMessages, false);
						const slice = eligible.slice(0, cap);
						service.recordExposedPullWindow(workDir, slice, activeSessionId);
						const msgLines = slice.map((m) =>
							m.timestamp
								? `[${m.sourceId}] (${m.groupName}) ${m.timestamp} ${m.sender}: ${m.text}`
								: `[${m.sourceId}] (${m.groupName}) ${m.sender}: ${m.text}`,
						);
						const remainingHidden = Math.max(0, eligible.length - slice.length);
						const summary = [
							`增量采集完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（其中本机 NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，跳过重复 ${res.skippedDuplicates} 条，总证据 ${res.totalEvidenceCount} 条，待汇报 ${res.unreportedMessages.length} 条。`,
							...(res.ntqqWarning ? [`[本机 NTQQ 提示] ${res.ntqqWarning}`] : []),
							"",
							"各群游标：",
							...(cursorLines.length
								? cursorLines
								: ["（暂无群聊记录，可在右侧「局势书与台账」绑定本机 QQ 群或将聊天记录放入 00-群聊收集/）"]),
							"",
							`未汇报新消息（展示 ${slice.length}/${eligible.length} 条）：`,
							...(msgLines.length ? msgLines : ["（无新增未汇报消息）"]),
							...(remainingHidden > 0
								? [
										"",
										`提示：尚有 ${remainingHidden} 条未展示消息；发布局势简报时默认仅推进本次已展示窗口内的游标，如需一次性总览全部积压可改用 wenyou_pull_qq({ mode: "digest" })。`,
									]
								: []),
						].join("\n");
						return {
							content: [{ type: "text", text: summary }],
							details: {
								wenyouAction: "pull_qq",
								mode: "raw",
								newlyIngested: res.newlyIngested,
								unreportedCount: res.unreportedMessages.length,
							},
						};
					},
				}),
			);

			// 3. wenyou_lookup_source
			pi.registerTool(
				defineTool({
					name: "wenyou_lookup_source",
					label: "回查群聊原文证据",
					annotations: { readOnlyHint: true, openWorldHint: false },
					description:
						"按 sourceId 取出同群前后 N（默认 30，最大 200，可连续分段追源覆盖最高 20000 条/群）条完整上下文，或按关键词/发言人/时间段全库检索 L0 群聊证据（支持 earliest 从最早原话还原传话走样链路），用于核实敌方宣传、玩家转述失真与 GM 正式裁定事实。",
					promptSnippet:
						"wenyou_lookup_source({sourceId?, window?, keyword?, sender?, groupId?, since?, until?, order?, limit?})",
					parameters: lookupSourceParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						if (params.sourceId) {
							const reqWindow = params.window ?? 30;
							const win = await service.lookupSource(workDir, params.sourceId, reqWindow, true);
							if (!win) {
								return {
									content: [{ type: "text", text: `未在 L0 证据库中找到 sourceId=${params.sourceId}` }],
									details: { wenyouAction: "lookup_source", found: false },
								};
							}
							if (params.focusInCanvas !== false) {
								service.emitCanvas({
									kind: "focus_source",
									cwd: workDir,
									sourceId: params.sourceId,
									window: win.windowSize ?? reqWindow,
									sessionId: activeSessionId,
								});
							}
							const lines = win.messages.map((m, idx) => {
								const mark = idx === win.targetIndex ? ">>> " : "    ";
								return m.timestamp
									? `${mark}[${m.sourceId}] ${m.timestamp} ${m.sender}: ${m.text}`
									: `${mark}[${m.sourceId}] ${m.sender}: ${m.text}`;
							});
							const totalInGroup = win.totalGroupMessages ?? win.messages.length;
							const beforeRem = win.beforeRemaining ?? 0;
							const afterRem = win.afterRemaining ?? 0;
							const navHints: string[] = [];
							if (beforeRem > 0 && win.messages[0]) {
								navHints.push(`更早尚有 ${beforeRem} 条（可对首条 ${win.messages[0].sourceId} 继续前溯）`);
							}
							if (afterRem > 0 && win.messages[win.messages.length - 1]) {
								navHints.push(
									`之后尚有 ${afterRem} 条（可对末条 ${win.messages[win.messages.length - 1]!.sourceId} 继续后查）`,
								);
							}
							const header = `群「${win.groupName}」(${win.groupId}) 上下文（目标 ${win.targetSourceId}，前后 ±${win.windowSize ?? reqWindow}，展示 ${win.messages.length}/${totalInGroup} 条${navHints.length ? `；${navHints.join("，")}` : ""}）：`;
							return {
								content: [
									{
										type: "text",
										text: `${header}\n${lines.join("\n")}`,
									},
								],
								details: {
									wenyouAction: "lookup_source",
									sourceId: params.sourceId,
									count: win.messages.length,
									totalGroupMessages: totalInGroup,
									beforeRemaining: beforeRem,
									afterRemaining: afterRem,
								},
							};
						}
						const searchRes = await service.searchSourcesWithStats(workDir, {
							keyword: params.keyword,
							sender: params.sender,
							groupId: params.groupId,
							since: params.since,
							until: params.until,
							order: params.order ?? "latest",
							limit: params.limit ?? 50,
						}, true);
						const lines = searchRes.records.map((m) =>
							m.timestamp
								? `[${m.sourceId}] (${m.groupName}) ${m.timestamp} ${m.sender}: ${m.text}`
								: `[${m.sourceId}] (${m.groupName}) ${m.sender}: ${m.text}`,
						);
						const orderLabel = searchRes.order === "earliest" ? "最早优先" : "最近优先";
						const overflowHint =
							searchRes.totalMatched > searchRes.records.length
								? `\n提示：全库共命中 ${searchRes.totalMatched} 条，当前仅展示 ${searchRes.records.length} 条；可切换 order="earliest" 或配合 since/until 时间段追查最早原话与后续转述。`
								: "";
						return {
							content: [
								{
									type: "text",
									text:
										lines.length > 0
											? `全库扫描 ${searchRes.totalScanned} 条，共命中 ${searchRes.totalMatched} 条（${orderLabel}展示 ${lines.length} 条）：\n${lines.join("\n")}${overflowHint}`
											: `全库扫描 ${searchRes.totalScanned} 条，未命中匹配的群聊证据。`,
								},
							],
							details: {
								wenyouAction: "lookup_source",
								count: searchRes.records.length,
								totalScanned: searchRes.totalScanned,
								totalMatched: searchRes.totalMatched,
								order: searchRes.order,
							},
						};
					},
				}),
			);

			// 4. wenyou_read_memory
			pi.registerTool(
				defineTool({
					name: "wenyou_read_memory",
					label: "读取文游三层记忆",
					annotations: { readOnlyHint: true, openWorldHint: false },
					description:
						'渐进式读取工作区的局势简报（L1）、跨群滚动台账与设定/编年史索引（轻量模式默认 detail="index"，避免盲塞全文，可按需传 docPaths 或 detail="full" 精读）。',
					promptSnippet: "wenyou_read_memory({detail?, docPaths?, includeSettings?, maxBriefings?})",
					parameters: readMemoryParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const overview = await service.getOverview(workDir);
						const detail = params.detail ?? (currentWeightMode() === "light" ? "index" : "full");
						const maxB = params.maxBriefings ?? (detail === "index" ? 1 : 2);
						const recentBriefings = overview.briefings.slice(0, maxB);
						const sections: string[] = [
							`世界：${overview.worldTitle}｜当前轮次：${overview.currentEra ?? "未定"}｜总证据：${overview.totalEvidenceCount}｜未汇报：${overview.unreportedCount}｜详略档位：${detail}`,
						];

						if (overview.worldState) {
							sections.push(
								"\n## 结构化世界真相源（world-state.json）",
								formatWorldStateSummary(overview.worldState, { compact: detail === "index" }),
							);
						}

						if (recentBriefings.length > 0) {
							sections.push("\n## 最新局势简报（L1）");
							for (const b of recentBriefings) {
								if (detail === "index") {
									sections.push(
										`### ${b.title || b.id} (${b.turnLabel || "未定"}, ${b.id})\n核心结论：${b.headline || ""}${b.markdownPath ? `\n全文路径：${b.markdownPath}` : ""}`,
									);
								} else {
									sections.push(
										`### ${b.title || b.id} (${b.turnLabel || "未定"}, ${b.id})\n核心结论：${b.headline || ""}\n外交：${b.diplomacySummary || ""}\n判断：${b.strategicJudgment || ""}`,
									);
								}
							}
						}

						if (overview.rollingLedger.length > 0) {
							const ledgerCap = detail === "index" ? 15 : 30;
							const shownLedger = overview.rollingLedger.slice(-ledgerCap);
							const ledgerHeader =
								overview.rollingLedger.length > shownLedger.length
									? `\n## 跨群滚动台账（L1，展示最近 ${shownLedger.length}/${overview.rollingLedger.length} 条）`
									: `\n## 跨群滚动台账（L1，共 ${overview.rollingLedger.length} 条）`;
							sections.push(ledgerHeader);
							for (const entry of shownLedger) {
								const sourceRefs = Array.isArray(entry.sourceRefs) ? entry.sourceRefs : [];
								const refs = sourceRefs.length ? ` [${sourceRefs.join(", ")}]` : "";
								sections.push(
									`- ${entry.tag || "[fact]"}${entry.faction ? `(${entry.faction})` : ""} ${entry.summary || ""}${refs}`,
								);
							}
						}

						const requestedDocPaths = (params.docPaths ?? []).map((p) => p.trim()).filter(Boolean);
						const expandedPathSet = new Set<string>();
						if (requestedDocPaths.length > 0) {
							sections.push(`\n## 指定精读档案（共 ${requestedDocPaths.length} 篇）`);
							const MAX_REQUESTED_DOC_CHARS = 6_000;
							for (const reqPath of requestedDocPaths) {
								try {
									const safeDoc = await service.readCanonDoc(workDir, reqPath);
									expandedPathSet.add(safeDoc.relPath);
									const truncated = safeDoc.content.length > MAX_REQUESTED_DOC_CHARS;
									const body = truncated
										? `${safeDoc.content.slice(0, MAX_REQUESTED_DOC_CHARS)}\n…（已截断，原文共 ${safeDoc.content.length} 字；如需全文请用 read 读取 ${safeDoc.relPath}）`
										: safeDoc.content;
									sections.push(`### ${safeDoc.relPath}\n${body}`);
								} catch (err) {
									sections.push(
										`### ${reqPath}\n（读取失败：${err instanceof Error ? err.message : String(err)}）`,
									);
								}
							}
						}

						const settingDocsAll = overview.canonDocs.filter((d) => d.kind === "setting");
						const chronicleDocsAll = overview.canonDocs.filter((d) => d.kind !== "setting");

						if (detail === "index") {
							if (overview.canonDocs.length > 0) {
								sections.push(
									`\n## 全量设定与编年史档案索引（共 ${overview.canonDocs.length} 篇；按需用 read 或 wenyou_read_memory({ docPaths }) 精读）`,
								);
								for (const doc of overview.canonDocs) {
									const tag = doc.kind === "setting" ? "实册" : "编年史/条约";
									const charsPart = doc.charCount !== undefined ? `${doc.charCount}字` : "未知字数";
									const excerptPart = doc.excerpt ? `｜摘要：${doc.excerpt}` : "";
									sections.push(`- [${tag}] ${doc.title} (${doc.relPath}｜${charsPart}${excerptPart})`);
								}
							}
						} else {
							const maxInline = detail === "brief" ? 4 : 12;
							const maxDocChars = detail === "brief" ? 800 : 2500;
							if (
								params.includeSettings !== false &&
								settingDocsAll.length > 0 &&
								requestedDocPaths.length === 0
							) {
								const inlineDocs = settingDocsAll.slice(0, maxInline);
								sections.push(
									`\n## 01-设定与国力实册基线（已展开 ${inlineDocs.length}/${settingDocsAll.length} 篇）`,
								);
								for (const doc of inlineDocs) {
									try {
										const safeDoc = await service.readCanonDoc(workDir, doc.relPath);
										expandedPathSet.add(safeDoc.relPath);
										const truncated = safeDoc.content.length > maxDocChars;
										const excerpt = truncated
											? `${safeDoc.content.slice(0, maxDocChars)}\n…（已截断，原文共 ${safeDoc.content.length} 字；如需全文请用 read 读取 ${doc.relPath}）`
											: safeDoc.content;
										sections.push(`### ${doc.title} (${doc.relPath})\n${excerpt}`);
									} catch {
										// skip unreadable doc
									}
								}
							}

							if (overview.canonDocs.length > 0) {
								const unexpandedSettings = settingDocsAll.filter((d) => !expandedPathSet.has(d.relPath));
								const unexpandedChronicles = chronicleDocsAll.filter((d) => !expandedPathSet.has(d.relPath));
								if (unexpandedSettings.length > 0 || unexpandedChronicles.length > 0) {
									sections.push(
										`\n## 全量设定与编年史档案索引（共 ${overview.canonDocs.length} 篇，按需用 read 精读）`,
									);
									for (const doc of unexpandedSettings) {
										const charsPart = doc.charCount !== undefined ? `｜${doc.charCount}字` : "";
										const excerptPart = doc.excerpt ? `｜${doc.excerpt}` : "";
										sections.push(`- [未展开实册] ${doc.title} (${doc.relPath}${charsPart}${excerptPart})`);
									}
									for (const doc of unexpandedChronicles) {
										const charsPart = doc.charCount !== undefined ? `｜${doc.charCount}字` : "";
										const excerptPart = doc.excerpt ? `｜${doc.excerpt}` : "";
										sections.push(`- [编年史/条约] ${doc.title} (${doc.relPath}${charsPart}${excerptPart})`);
									}
								}
							}
						}

						return {
							content: [{ type: "text", text: sections.join("\n") }],
							details: {
								wenyouAction: "read_memory",
								detail,
								briefingCount: recentBriefings.length,
								ledgerCount: overview.rollingLedger.length,
								canonDocCount: overview.canonDocs.length,
							},
						};
					},
				}),
			);

			// 5. wenyou_publish_briefing
			pi.registerTool(
				defineTool({
					name: "wenyou_publish_briefing",
					label: "发布局势简报并推游标",
					annotations: { readOnlyHint: false },
					description:
						"落盘结构化三段式【进度/外交局势/情报核查】局势书（JSON+Markdown）并追加 L1 滚动台账，按 digestId / advanceUpTo / 引用范围安全推进各群汇报游标，同时自动在右侧画布切到「局势书」面板。",
					promptSnippet:
						"wenyou_publish_briefing({title, turnLabel, headline, progressItems, diplomacySummary, intelChecks, strategicJudgment, digestId?, advanceUpTo?})",
					parameters: publishBriefingParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const result = await service.publishBriefing({
							cwd: workDir,
							title: params.title,
							turnLabel: params.turnLabel,
							headline: params.headline,
							progressItems: params.progressItems,
							diplomacySummary: params.diplomacySummary,
							intelChecks: params.intelChecks,
							strategicJudgment: params.strategicJudgment,
							coveredSourceIds: params.coveredSourceIds,
							digestId: params.digestId,
							advanceUpTo: params.advanceUpTo,
							ledgerUpdates: params.ledgerUpdates,
							sessionId: activeSessionId,
						});
						const remainHint =
							result.remainingUnreportedCount > 0
								? `（尚余 ${result.remainingUnreportedCount} 条未汇报消息，可按需使用 wenyou_pull_qq({ mode: "digest" }) 或右侧搜索模式查阅）`
								: "";
						const lintHint = formatLintHintLine(result.lintSummary);
						return {
							content: [
								{
									type: "text",
									text: `局势书已落盘：${result.briefing.markdownPath}（编号 ${result.briefing.id}），已推进 ${result.advancedGroups.length} 个群的汇报游标，追加台账 ${result.addedLedgerCount} 条${remainHint}，右侧「局势书」画布已自动打开。${lintHint}`,
								},
							],
							details: {
								wenyouAction: "publish_briefing",
								briefingId: result.briefing.id,
								markdownPath: result.briefing.markdownPath,
								remainingUnreportedCount: result.remainingUnreportedCount,
								...(result.lintSummary ? { lintSummary: result.lintSummary } : {}),
							},
						};
					},
				}),
			);

			pi.registerTool(
				defineTool({
					name: "wenyou_write_canon_markdown",
					label: "生成设定或编年史",
					annotations: { readOnlyHint: false },
					description:
						"新建设定、实册、编年史 Markdown，自动移除 QQ 账号并保留出处。仅限 01-设定与国力实册 和 04-编年史与条约，不覆盖旧文件。",
					promptSnippet: "生成新设定、实册、编年史文件时使用 wenyou_write_canon_markdown，勿用通用 write。",
					parameters: Type.Object({ relPath: Type.String(), content: Type.String() }),
					execute: async (_id, params, _sig, _upd, ctx) => {
						const path = await service.writeCanonMarkdown(ctx.cwd || cwd, params.relPath, params.content);
						return { content: [{ type: "text", text: `已生成：${path}` }], details: { path } };
					},
				}),
			);

			// 6. wenyou_write_policy_docx
			pi.registerTool(
				defineTool({
					name: "wenyou_write_policy_docx",
					label: "生成国策 DOCX",
					annotations: { readOnlyHint: false },
					description:
						"将国策正文写入 03-国策与文书/*.md 并生成思源宋体 .docx 文书，同时刷新右侧「国策书案」面板。",
					promptSnippet: "wenyou_write_policy_docx({title, content, actor?, turnLabel?, serialNo?, author?})",
					parameters: writePolicyDocxParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const res = await service.writePolicyDocx({
							cwd: workDir,
							title: params.title,
							content: params.content,
							actor: params.actor,
							turnLabel: params.turnLabel,
							serialNo: params.serialNo,
							author: params.author,
							sessionId: activeSessionId,
						});
						if (!res.ok || !res.artifact) {
							return {
								content: [
									{
										type: "text",
										text: res.error ?? "生成国策文书失败。",
									},
								],
								details: {
									wenyouAction: "write_policy_docx_failed",
								},
							};
						}
						return {
							content: [
								{
									type: "text",
									text: `国策文书已写出：\n- Markdown：${res.artifact.markdownPath}\n- Word 文书：${res.artifact.docxPath}（思源宋体五号 10.5pt、首行缩进 2 字符、1.25 倍行距、居中 15pt 标题）\n右侧「国策书案」画布已自动更新。`,
								},
							],
							details: {
								wenyouAction: "write_policy_docx",
								artifactId: res.artifact.id,
								markdownPath: res.artifact.markdownPath,
								docxPath: res.artifact.docxPath,
							},
						};
					},
				}),
			);

			// 7. wenyou_open_maps
			pi.registerTool(
				defineTool({
					name: "wenyou_open_maps",
					label: "打开地图双屏比对/沙盘",
					annotations: { readOnlyHint: true, openWorldHint: false },
					description:
						"检索 05-沙盘与图集/ 或 maps/ 下的战略地图，在右侧动态画布打开单图查看、左右双图同步缩放比对、卷帘比对或切入 wenyou-pixi-app 交互沙盘模式。",
					promptSnippet: "wenyou_open_maps({mode, leftMap?, rightMap?, pixiUrl?})",
					parameters: openMapsParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const [maps, snapshots] = await Promise.all([
							service.listMaps(workDir),
							service.listMapSnapshots(workDir).then((list) => list.filter((s) => !s.intentionallyEmpty)),
						]);
						const matchMap = (query?: string) => {
							if (!query) return undefined;
							const q = query.trim().toLowerCase();
							return maps.find(
								(m) =>
									m.relPath.toLowerCase() === q ||
									m.relPath.toLowerCase().includes(q) ||
									m.name.toLowerCase().includes(q),
							);
						};
						const left = matchMap(params.leftMap) ?? maps[0];
						const right = matchMap(params.rightMap) ?? (maps.length > 1 ? maps[maps.length - 1] : maps[0]);
						const effectiveMode =
							maps.length === 0 && snapshots.length > 0 && params.mode !== "pixi-sandbox"
								? "pixi-sandbox"
								: params.mode;

						const event: WenyouCanvasEvent = {
							kind: "open_maps",
							cwd: workDir,
							mode: effectiveMode,
							...(left ? { leftMapPath: left.relPath } : {}),
							...(right && (effectiveMode === "side-by-side" || effectiveMode === "slider")
								? { rightMapPath: right.relPath }
								: {}),
							...(params.pixiUrl ? { pixiUrl: params.pixiUrl } : {}),
							...(activeSessionId ? { sessionId: activeSessionId } : {}),
						};
						service.emitCanvas(event);
						const snapshotHint =
							snapshots.length > 0
								? ` 另检出 ${snapshots.length} 份结构化快照，可调 wenyou_inspect_map 读取政权方位、海港、邻国与跨回合疆域差分。`
								: "";
						const replyText =
							effectiveMode !== params.mode
								? `当前工作区暂无 PNG/JPG 等静态地图图片，但检出 ${snapshots.length} 份结构化沙盘文件，已自动在右侧画布切入动态沙盘展示。${snapshotHint}`
								: effectiveMode === "pixi-sandbox"
									? `已在右侧画布切入 wenyou-pixi-app 沙盘模式（共检出 ${maps.length} 张静态图集）。${snapshotHint}`
									: `已在右侧画布打开地图模式「${effectiveMode}」：左图=${left?.relPath ?? "无"}，右图=${right?.relPath ?? "无"}（共 ${maps.length} 张地图可用）。${snapshotHint}`;
						return {
							content: [
								{
									type: "text",
									text: replyText,
								},
							],
							details: {
								wenyouAction: "open_maps",
								mode: effectiveMode,
								mapCount: maps.length,
								snapshotCount: snapshots.length,
							},
						};
					},
				}),
			);

			// 8. wenyou_inspect_map
			pi.registerTool(
				defineTool({
					name: "wenyou_inspect_map",
					label: "核对沙盘地图与疆域差分",
					annotations: { readOnlyHint: true, openWorldHint: false },
					description:
						"只读解析 05-沙盘与图集/、maps/ 或 assets/maps/ 下的结构化推演工程 JSON（wenyou-project）与 FMG .map 文件，返回真实政权地块、邻国接壤、城邦八方位与海港/首都标识、部队部署兵力及两期跨回合疆域差分，用于审国策核账与写战报防地理错位。",
					promptSnippet: "wenyou_inspect_map({action, target?, compareTo?, theaterId?, faction?, maxBurgs?})",
					parameters: inspectMapParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const snapshots = (await service.listMapSnapshots(workDir)).filter((s) => !s.intentionallyEmpty);
						const resolveSnapshotPath = (query?: string): string | undefined => {
							if (!query || !query.trim()) return undefined;
							const q = query.trim().toLowerCase();
							const matched = snapshots.find(
								(s) =>
									s.relPath.toLowerCase() === q ||
									s.relPath.toLowerCase().includes(q) ||
									s.name.toLowerCase().includes(q),
							);
							return matched ? matched.relPath : query.trim();
						};
						const sign = (n: number) => (n > 0 ? `+${n}` : String(n));

						if (params.action === "list") {
							if (snapshots.length === 0) {
								return {
									content: [
										{
											type: "text",
											text: "当前工作区（05-沙盘与图集/、maps/、assets/maps/）尚无结构化地图快照（.json / .map）。",
										},
									],
									details: { wenyouAction: "inspect_map", action: "list", count: 0 },
								};
							}
							const lines = snapshots.map((s) => {
								const theaterDesc = s.theaters
									.map((t) => `${t.name}(${t.mapId}): ${t.stateCount}国/${t.burgCount}城/${t.unitCount}军`)
									.join("；");
								const ver = s.version !== undefined ? ` v${s.version}` : "";
								const year = s.yearLabel ? ` [${s.yearLabel}]` : "";
								return `- ${s.relPath}（${s.format}${ver}${year}）— ${theaterDesc}`;
							});
							return {
								content: [
									{
										type: "text",
										text: `共检出 ${snapshots.length} 份结构化地图快照：\n${lines.join("\n")}`,
									},
								],
								details: { wenyouAction: "inspect_map", action: "list", count: snapshots.length },
							};
						}

						if (params.action === "inspect") {
							const relPath = resolveSnapshotPath(params.target) ?? snapshots[snapshots.length - 1]?.relPath;
							if (!relPath) {
								return {
									content: [
										{
											type: "text",
											text: "未找到可检视的地图快照，请先在 05-沙盘与图集/ 放入工程 .json 或 .map 文件。",
										},
									],
									details: { wenyouAction: "inspect_map", action: "inspect", found: false },
								};
							}
							const res = await service.inspectMap(workDir, relPath, {
								theaterId: params.theaterId,
								factionQuery: params.faction,
								maxBurgs: params.maxBurgs ?? 40,
							});
							service.emitCanvas({
								kind: "open_maps",
								cwd: workDir,
								mode: "pixi-sandbox",
								...(activeSessionId ? { sessionId: activeSessionId } : {}),
							});
							const baseLabel = res.baseKind === "image" ? "静态图片底图" : "FMG 矢量";
							const scalePart =
								res.mapWidthKm !== undefined
									? `｜比例尺：全图宽 ${res.mapWidthKm} km`
									: res.kmPerPixel !== undefined
										? `｜比例尺：${res.kmPerPixel} km/px`
										: "";
							const sections: string[] = [
								`快照：${res.relPath}（${res.format}｜${baseLabel}）｜战区：${res.theaterName} (${res.theaterId})｜画幅：${res.width}×${res.height}${scalePart}｜陆地格：${res.totalLandCells}｜战线 ${res.frontlineCount} / 箭头 ${res.arrowCount} / 野战 ${res.fieldBattleCount}`,
							];
							if (res.states.length > 0) {
								sections.push("\n## 政权态势");
								for (const s of res.states) {
									const cap = s.capitalName ? `，首都 ${s.capitalName}` : "";
									const nb =
										s.neighborStateNames.length > 0 ? s.neighborStateNames.join("、") : "无/未提供邻接表";
									sections.push(
										`- ${s.name} (#${s.stateId})：地块 ${s.cellCount}｜城邦 ${s.burgCount}${cap}｜方位 ${s.sector ?? "未知"}｜兵力 ${s.totalPersonnel}（${s.unitCount}支）｜邻国：${nb}`,
									);
								}
							}
							if (res.burgs.length > 0) {
								sections.push(`\n## 城邦坐标与港口（展示 ${res.burgs.length} 座）`);
								for (const b of res.burgs) {
									const flags = `${b.isCapital ? "[首都]" : ""}${b.isPort ? "[海港]" : ""}`;
									sections.push(
										`- ${b.name}${flags}（${b.stateName}）：方位 ${b.sector}（norm ${b.normX.toFixed(2)}, ${b.normY.toFixed(2)}；坐标 ${b.x}, ${b.y}）｜人口 ${b.population}`,
									);
								}
							}
							if (res.units.length > 0) {
								sections.push(`\n## 兵牌与驻军（共 ${res.units.length} 支）`);
								for (const u of res.units) {
									const meta = [u.side, u.branch, u.echelon, u.status].filter(Boolean).join("/");
									const nearText = u.nearestBurgName
										? u.nearestBurgDistanceKm !== undefined
											? `近城 ${u.nearestBurgName}（约 ${u.nearestBurgDistanceKm} km）`
											: `近城 ${u.nearestBurgName}`
										: "";
									const loc = [u.sector ? `方位 ${u.sector}` : "", nearText].filter(Boolean).join("，");
									sections.push(
										`- ${u.name}${meta ? `（${meta}）` : ""}：兵力 ${u.personnel}${loc ? `｜${loc}` : ""}`,
									);
								}
							}
							if (res.keyDistancesKm && res.keyDistancesKm.length > 0) {
								sections.push("\n## 关键城际直线距离（km）");
								for (const pair of res.keyDistancesKm) {
									sections.push(`- ${pair.from} ↔ ${pair.to}：约 ${pair.distanceKm} km`);
								}
							}
							return {
								content: [{ type: "text", text: sections.join("\n") }],
								details: {
									wenyouAction: "inspect_map",
									action: "inspect",
									relPath: res.relPath,
									baseKind: res.baseKind,
									...(res.mapWidthKm !== undefined ? { mapWidthKm: res.mapWidthKm } : {}),
									theaterId: res.theaterId,
									stateCount: res.states.length,
									burgCount: res.burgs.length,
									unitCount: res.units.length,
								},
							};
						}

						// action === "diff"
						const fromPath =
							resolveSnapshotPath(params.target) ??
							(snapshots.length >= 2 ? snapshots[snapshots.length - 2]!.relPath : undefined);
						const toPath =
							resolveSnapshotPath(params.compareTo) ??
							(snapshots.length >= 2 ? snapshots[snapshots.length - 1]!.relPath : undefined);
						if (!fromPath || !toPath) {
							return {
								content: [
									{
										type: "text",
										text: "跨回合差分至少需要 2 份结构化地图快照，或显式提供 target 与 compareTo 路径。",
									},
								],
								details: { wenyouAction: "inspect_map", action: "diff", found: false },
							};
						}
						const diff = await service.diffMaps(workDir, fromPath, toPath, params.theaterId);
						service.emitCanvas({
							kind: "open_maps",
							cwd: workDir,
							mode: "pixi-sandbox",
							...(activeSessionId ? { sessionId: activeSessionId } : {}),
						});
						const lines: string[] = [
							diff.summaryText,
							`对比：${diff.fromRelPath} → ${diff.toRelPath}（战区 ${diff.theaterName} / ${diff.theaterId}）`,
							`变动地块：${diff.changedCellCount} 格｜总兵力：${diff.beforeTotalPersonnel}→${diff.afterTotalPersonnel}（净 ${sign(diff.netTotalPersonnel)}）｜战线变化：${sign(diff.frontlineDelta)}`,
						];
						if (diff.stateDeltas.length > 0) {
							lines.push("\n## 各国领土与兵力变化");
							for (const d of diff.stateDeltas) {
								lines.push(
									`- ${d.stateName} (#${d.stateId})：地块 ${d.beforeCells}→${d.afterCells}（净 ${sign(d.netCells)}，得 +${d.gainedCells} / 失 -${d.lostCells}）｜兵力 ${d.beforePersonnel}→${d.afterPersonnel}（净 ${sign(d.netPersonnel)}）`,
								);
							}
						}
						if (diff.transferredBurgs.length > 0) {
							lines.push("\n## 易手城邦");
							for (const b of diff.transferredBurgs) {
								const flags = `${b.isCapital ? "[首都]" : ""}${b.isPort ? "[海港]" : ""}`;
								lines.push(
									`- ${b.burgName}${flags}：${b.fromStateName} → ${b.toStateName}（方位：${b.sector}）`,
								);
							}
						}
						if (diff.addedBurgs.length > 0) {
							lines.push(`\n新增城邦：${diff.addedBurgs.join("、")}`);
						}
						if (diff.removedBurgs.length > 0) {
							lines.push(`\n毁弃/移除城邦：${diff.removedBurgs.join("、")}`);
						}
						return {
							content: [{ type: "text", text: lines.join("\n") }],
							details: {
								wenyouAction: "inspect_map",
								action: "diff",
								fromRelPath: diff.fromRelPath,
								toRelPath: diff.toRelPath,
								changedCellCount: diff.changedCellCount,
								transferredBurgCount: diff.transferredBurgs.length,
							},
						};
					},
				}),
			);

			// 9. wenyou_world_state（单一真相源 world-state.json + 确定性数值/公式结算引擎）
			pi.registerTool(
				defineTool({
					name: "wenyou_world_state",
					label: "维护世界硬状态与确定性结算",
					annotations: { readOnlyHint: false },
					description:
						"管理工作区根目录 world-state.json 单一真相源（纪年/多历法/公开与暗线时钟/国家与人物硬数值/禁用概念规则/公式），并执行零心算确定性四则与公式结算（自动边界裁剪并同步写入 rolling-ledger.json 数值明细）。",
					promptSnippet:
						"wenyou_world_state({action: 'read'|'upsert'|'settle', calendar?, clocks?, entities?, constraints?, formulas?, operations?, dryRun?, summary?})",
					parameters: worldStateParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						if (params.action === "read") {
							const state = await service.getWorldState(workDir);
							if (!state) {
								return {
									content: [
										{
											type: "text",
											text: '当前工作区尚未建立 world-state.json。可调用 wenyou_world_state({ action: "upsert", calendar, entities, clocks, constraints }) 初始化结构化核心状态，避免多份 Markdown 手抄数字漂移。',
										},
									],
									details: { wenyouAction: "world_state", action: "read", exists: false },
								};
							}
							return {
								content: [
									{
										type: "text",
										text: formatWorldStateSummary(state, {
											entityId: params.entityId,
											kind: params.kind,
										}),
									},
								],
								details: {
									wenyouAction: "world_state",
									action: "read",
									exists: true,
									entityCount: Object.keys(state.entities).length,
									clockCount: state.clocks.length,
									currentTurn: state.calendar.currentTurn,
									currentEra: state.calendar.currentEra,
								},
							};
						}

						if (params.action === "upsert") {
							const res = await service.upsertWorldState(
								workDir,
								{
									calendar: params.calendar,
									clocks: params.clocks,
									removeClockIds: params.removeClockIds,
									entities: params.entities,
									removeEntityIds: params.removeEntityIds,
									replaceEntityMetrics: params.replaceEntityMetrics,
									constraints: params.constraints,
									replaceForbiddenTerms: params.replaceForbiddenTerms,
									formulas: params.formulas,
									removeFormulaKeys: params.removeFormulaKeys,
								},
								activeSessionId,
							);
							const lintHint = formatLintHintLine(res.lintSummary);
							return {
								content: [
									{
										type: "text",
										text: `已更新 world-state.json：\n${formatWorldStateSummary(res.state)}${lintHint}`,
									},
								],
								details: {
									wenyouAction: "world_state",
									action: "upsert",
									entityCount: Object.keys(res.state.entities).length,
									clockCount: res.state.clocks.length,
									currentTurn: res.state.calendar.currentTurn,
									currentEra: res.state.calendar.currentEra,
									...(res.lintSummary ? { lintSummary: res.lintSummary } : {}),
								},
							};
						}

						// action === "settle"
						if (!params.operations || params.operations.length === 0) {
							return {
								content: [
									{
										type: "text",
										text: "settle 操作必须提供非空的 operations 列表（每项指定 targetId、metric、op 及 amount/expression）。",
									},
								],
								details: { wenyouAction: "world_state", action: "settle", ok: false },
							};
						}
						const settled = await service.settleWorldState({
							cwd: workDir,
							operations: params.operations,
							dryRun: params.dryRun,
							turnLabel: params.turnLabel,
							advanceTurn: params.advanceTurn,
							newEra: params.newEra,
							newBaseYear: params.newBaseYear,
							summary: params.summary,
							faction: params.faction,
							category: params.category,
							sourceRefs: params.sourceRefs,
							sessionId: activeSessionId,
						});
						const lines: string[] = [
							settled.dryRun
								? `确定性结算试算完成（dryRun=true，未写盘），共 ${settled.changes.length} 项变动：`
								: `确定性结算已落盘（world-state.json + rolling-ledger.json），共 ${settled.changes.length} 项变动：`,
						];
						for (const c of settled.changes) {
							const label = c.label ? `${c.label}(${c.metric})` : c.metric;
							const unit = c.unit ?? "";
							const expr = c.expression ? ` [${c.expression}]` : "";
							const clamped = c.clamped ? " [已触发上下界裁剪]" : "";
							const reason = c.reason ? ` — ${c.reason}` : "";
							lines.push(
								`- ${c.targetName}·${label}：${formatMetricNumber(c.before)} → ${formatMetricNumber(c.after)}${unit}（${formatSignedDelta(c.delta)}）${expr}${clamped}${reason}`,
							);
						}
						if (settled.ledgerEntry) {
							lines.push(
								`台账编号：${settled.ledgerEntry.id}（已写入 02-局势简报与台账/rolling-ledger.json）`,
							);
						}
						const lintHint = formatLintHintLine(settled.lintSummary);
						return {
							content: [{ type: "text", text: `${lines.join("\n")}${lintHint}` }],
							details: {
								wenyouAction: "world_state",
								action: "settle",
								dryRun: settled.dryRun,
								changeCount: settled.changes.length,
								...(settled.ledgerEntry ? { ledgerId: settled.ledgerEntry.id } : {}),
								...(settled.lintSummary ? { lintSummary: settled.lintSummary } : {}),
							},
						};
					},
				}),
			);

			// 10. wenyou_lint_world（0-Token 世界观一致性体检）
			pi.registerTool(
				defineTool({
					name: "wenyou_lint_world",
					label: "世界观一致性体检",
					annotations: { readOnlyHint: true, openWorldHint: false },
					description:
						"0-Token 确定性世界观体检：检查禁用概念残留（含例外放行）、多历法纪年换算（中/阿数字）、world-state.json 与 manifest.json 及设定集 frontmatter 纪年同步、人物出生年与年龄、指标与时钟上下界、跨 Markdown 文件硬数值漂移及已消亡实体在任残留。",
					promptSnippet: "wenyou_lint_world({scope?, extraForbiddenTerms?, maxIssues?})",
					parameters: lintWorldParams,
					execute: async (_id, params, _sig, _upd, ctx) => {
						const workDir = ctx.cwd || cwd;
						const report = await service.lintWorld(workDir, {
							scope: params.scope,
							extraForbiddenTerms: params.extraForbiddenTerms,
						});
						return {
							content: [
								{
									type: "text",
									text: formatWorldLintReportText(report, params.maxIssues ?? 40),
								},
							],
							details: {
								wenyouAction: "lint_world",
								ok: report.ok,
								errorCount: report.errorCount,
								warningCount: report.warningCount,
								infoCount: report.infoCount,
								scannedFiles: report.scannedFiles,
								hasWorldState: report.hasWorldState,
							},
						};
					},
				}),
			);

			// 单调 Append-only 极简态势感知（仅首次发言或态势变化时通过 before_agent_start 持久化追加 <=80 字单行头，绝不破坏前缀缓存）
			pi.on("before_agent_start", async (_event, ctx) => {
				try {
					const workDir = ctx.cwd || cwd;
					const statusLine = await service.readLightweightStatusLine(workDir);
					if (!statusLine || statusLine === lastInjectedStatus) return;
					lastInjectedStatus = statusLine;
					return {
						message: {
							customType: "wenyou-workspace-status",
							content: statusLine,
							display: false,
						},
					};
				} catch {
					// 态势注入失败绝不阻断正常对话
				}
			});
		},
	};
}
