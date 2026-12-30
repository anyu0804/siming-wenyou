import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
	WorldForbiddenTermRule,
	WorldLintIssue,
	WorldLintReport,
	WorldLintScope,
	WorldLintSummary,
	WorldStateDocument,
} from "@percho/shared";
import { readArtifactJson, safeMarkdownFiles } from "./artifact-store";
import {
	type Calendar,
	checkForbiddenTerms,
	compileCalendar,
	compileEntities,
	type EntityRule,
	lineMentionsEntity,
	resolveDocOwnerEntity,
	type ScannedDoc,
} from "./lint-rules";

export { decomposeMetricUnit, parseChineseOrArabicNumber } from "./lint-numbers";

import { formatMetricNumber, readWorldStateDiagnostic, WORLD_STATE_FILENAME } from "./world-state";

const PAST_OR_CHANGE_LINE_RE =
	/(?:去年|上年|前年|昔年|原为|曾为|旧有|此前|冬修|夏修|春修|秋修|用银|花费|耗银|支出|亏损|增幅|减少|增加|净增|净减|差额|同比|环比|原计划)/;

const ACTIVE_ROLE_CUE_RE = /(?:现任|在任|现役|主政|执政|当政|统领|驻守|掌权|在位|出任)/;
const PAST_OR_DEATH_CUE_RE =
	/(?:已故|亡故|病故|去世|逝世|阵亡|战死|处决|被杀|遇刺|原任|前任|曾任|灭亡|已灭|覆灭|解散|废除|遗命|追封|纪念)/;

async function collectDocsForScope(cwd: string, scope: WorldLintScope): Promise<ScannedDoc[]> {
	const targets: Array<{ dir: string; category: ScannedDoc["category"] }> = [];
	if (scope === "all" || scope === "settings") {
		targets.push({ dir: "01-设定与国力实册", category: "settings" });
	}
	if (scope === "all" || scope === "chronicles") {
		targets.push({ dir: "04-编年史与条约", category: "chronicles" });
	}
	if (scope === "all" || scope === "briefings") {
		targets.push({ dir: "02-局势简报与台账/briefings", category: "briefings" });
	}
	if (scope === "all" || scope === "policies") {
		targets.push({ dir: "03-国策与文书", category: "policies" });
	}

	const docs: ScannedDoc[] = [];
	for (const { dir, category } of targets) {
		for (const { rel, raw, lines, body, data } of await safeMarkdownFiles(cwd, dir)) {
			docs.push({ relPath: rel, category, raw, lines, body, frontmatter: data });
		}
	}
	return docs;
}

// ---------- 检查 1：world-state.json 内部自洽与 manifest 同步 ----------

async function checkStateInternalAndManifest(
	cwd: string,
	state: WorldStateDocument,
	issues: WorldLintIssue[],
): Promise<void> {
	// manifest.json currentEra 漂移检查
	const manifestPath = join(cwd, "manifest.json");
	if (existsSync(manifestPath)) {
		try {
			const rawManifest = (await readArtifactJson(manifestPath)) as { currentEra?: unknown };
			const manifestEra = typeof rawManifest?.currentEra === "string" ? rawManifest.currentEra.trim() : "";
			if (manifestEra && state.calendar.currentEra && manifestEra !== state.calendar.currentEra) {
				issues.push({
					ruleId: "manifest_state_drift",
					severity: "warning",
					relPath: "manifest.json",
					message: `manifest.json 当前纪年「${manifestEra}」与 world-state.json「${state.calendar.currentEra}」不一致`,
					expected: state.calendar.currentEra,
					actual: manifestEra,
					suggestion: '调用 wenyou_world_state({ action: "upsert", calendar: ... }) 自动同步 manifest.json',
				});
			}
		} catch {
			// manifest unreadable ignored here
		}
	}

	// 时钟越界检查
	for (const clock of state.clocks) {
		if (!Number.isFinite(clock.max) || clock.max <= 0 || clock.current < 0 || clock.current > clock.max) {
			issues.push({
				ruleId: "clock_out_of_bounds",
				severity: "error",
				relPath: WORLD_STATE_FILENAME,
				message: `时钟「${clock.title}」(${clock.id}) 当前值 ${clock.current} 越出合法范围 [0, ${clock.max}]`,
				expected: `0 <= current <= ${clock.max}`,
				actual: `${clock.current}/${clock.max}`,
				suggestion: "通过 wenyou_world_state 修正时钟边界或当前进度",
			});
		}
	}

	const ageTolerance = state.constraints?.ageTolerance ?? 0;

	// 实体指标上下界与出生年↔年龄核验
	for (const entity of Object.values(state.entities)) {
		for (const [key, metric] of Object.entries(entity.metrics)) {
			if (!Number.isFinite(metric.value)) {
				issues.push({
					ruleId: "metric_out_of_bounds",
					severity: "error",
					relPath: WORLD_STATE_FILENAME,
					message: `实体「${entity.name}」指标「${metric.label || key}」不是有效数字`,
					actual: String(metric.value),
				});
				continue;
			}
			if (metric.min !== undefined && metric.max !== undefined && metric.min > metric.max) {
				issues.push({
					ruleId: "metric_out_of_bounds",
					severity: "error",
					relPath: WORLD_STATE_FILENAME,
					message: `实体「${entity.name}」指标「${metric.label || key}」下限(${metric.min})大于上限(${metric.max})`,
					expected: `min <= max`,
					actual: `[${metric.min}, ${metric.max}]`,
				});
				continue;
			}
			if (metric.min !== undefined && metric.value < metric.min) {
				issues.push({
					ruleId: "metric_out_of_bounds",
					severity: "error",
					relPath: WORLD_STATE_FILENAME,
					message: `实体「${entity.name}」指标「${metric.label || key}」当前值 ${metric.value} 低于下限 ${metric.min}`,
					expected: `>= ${metric.min}`,
					actual: String(metric.value),
				});
			}
			if (metric.max !== undefined && metric.value > metric.max) {
				issues.push({
					ruleId: "metric_out_of_bounds",
					severity: "error",
					relPath: WORLD_STATE_FILENAME,
					message: `实体「${entity.name}」指标「${metric.label || key}」当前值 ${metric.value} 超过上限 ${metric.max}`,
					expected: `<= ${metric.max}`,
					actual: String(metric.value),
				});
			}
		}

		if (
			entity.birthYear !== undefined &&
			state.calendar.baseYear !== undefined &&
			entity.status !== "deceased" &&
			entity.status !== "archived"
		) {
			const ageMetric =
				entity.metrics.age ??
				Object.values(entity.metrics).find((m) => m.label === "年龄" || m.label === "岁数");
			if (ageMetric) {
				const expectedAge = state.calendar.baseYear - entity.birthYear;
				const diff = Math.abs(ageMetric.value - expectedAge);
				if (diff > ageTolerance) {
					issues.push({
						ruleId: "age_mismatch",
						severity: "error",
						relPath: WORLD_STATE_FILENAME,
						message: `人物「${entity.name}」年龄 ${ageMetric.value} 岁与出生年(${entity.birthYear})及当前基准年(${state.calendar.baseYear})不符`,
						expected: `${expectedAge} 岁（${state.calendar.baseYear} - ${entity.birthYear}）`,
						actual: `${ageMetric.value} 岁`,
						suggestion: `更新 ${entity.id}.metrics.age 为 ${expectedAge} 或核实 birthYear`,
					});
				}
			}
		}
	}
}

const PAIR_CONNECTOR_RE = /^[\s（(【[\-—/、，,即合为换算约相当于]*$/;

function checkCalendarAndEraConsistency(
	docs: readonly ScannedDoc[],
	calendar: Calendar,
	state: WorldStateDocument | null,
	issues: WorldLintIssue[],
): void {
	const { eraSystems } = calendar;

	for (const doc of docs) {
		// 3a) 同行成对双历法换算校验
		for (let i = 0; i < doc.lines.length; i += 1) {
			const line = doc.lines[i]!;
			if (!line.includes("年")) continue;
			const mentions = calendar.extract(line);
			if (mentions.length < 2) continue;

			for (let j = 0; j < mentions.length - 1; j += 1) {
				const left = mentions[j]!;
				const right = mentions[j + 1]!;
				if (left.systemId === right.systemId) continue;
				const between = line.slice(left.end, right.start);
				// 仅校验紧邻配对（如 民国25年（1935年）、1935年/民国25年、民国25年即1935年），避免误伤“民国25年签约，1938年废止”
				if (between.length > 10 || !PAIR_CONNECTOR_RE.test(between)) continue;
				if (left.baseYear !== right.baseYear) {
					const sysRight = eraSystems.find((s) => s.id === right.systemId);
					const expectedRightYear = sysRight ? left.baseYear - sysRight.offsetToBase : left.baseYear;
					issues.push({
						ruleId: "calendar_mismatch",
						severity: "error",
						relPath: doc.relPath,
						line: i + 1,
						column: left.start + 1,
						message: `历法换算矛盾：「${left.raw}」（基准年 ${left.baseYear}）与配对标注「${right.raw}」（基准年 ${right.baseYear}）不一致`,
						snippet: line.trim().slice(0, 140),
						expected: `${left.raw} ↔ ${right.systemName}${expectedRightYear}年`,
						actual: `${left.raw}${between}${right.raw}`,
						suggestion: `请核对历法偏移：${left.raw} 对应 ${right.systemName}${expectedRightYear}年`,
					});
				}
			}
		}

		// 3b) 现行设定集（01-设定与国力实册/）frontmatter 纪年/回合与 world-state.json 对齐检查
		if (state && doc.category === "settings") {
			const fmEra = typeof doc.frontmatter.era === "string" ? doc.frontmatter.era.trim() : "";
			const fmTurn =
				typeof doc.frontmatter.turn === "number" && Number.isFinite(doc.frontmatter.turn)
					? Math.trunc(doc.frontmatter.turn)
					: undefined;
			const fmStatus = typeof doc.frontmatter.status === "string" ? doc.frontmatter.status.trim() : "";
			if (fmStatus === "archived" || fmStatus === "historical") continue;

			if (fmEra && state.calendar.currentEra && fmEra !== state.calendar.currentEra) {
				issues.push({
					ruleId: "era_drift",
					severity: "warning",
					relPath: doc.relPath,
					line: 1,
					message: `设定文档 frontmatter 纪年「${fmEra}」与当前世界纪年「${state.calendar.currentEra}」不一致`,
					expected: state.calendar.currentEra,
					actual: fmEra,
					suggestion:
						"若为现行实册请更新 frontmatter era；若为历史归档请移入 04-编年史与条约/ 或标 status: archived",
				});
			}
			if (fmTurn !== undefined && fmTurn !== state.calendar.currentTurn) {
				issues.push({
					ruleId: "era_drift",
					severity: "warning",
					relPath: doc.relPath,
					line: 1,
					message: `设定文档 frontmatter 回合 turn=${fmTurn} 与当前世界回合 ${state.calendar.currentTurn} 不一致`,
					expected: String(state.calendar.currentTurn),
					actual: String(fmTurn),
				});
			}
		}
	}
}

// ---------- 检查 4：跨文件硬数值比对 & 已消亡实体残留 ----------

function checkCrossFileNumericsAndEliminated(
	docs: readonly ScannedDoc[],
	calendar: Calendar,
	state: WorldStateDocument,
	issues: WorldLintIssue[],
): void {
	const settingDocs = docs.filter((d) => d.category === "settings");
	if (settingDocs.length === 0) return;

	const entities = compileEntities(state);
	const tolerancePct = Math.max(0, state.constraints?.numericTolerancePct ?? 0);

	// 支持显式引用校验：[state:entityId.metric=123] 或 <!-- state:entityId.metric=123 -->
	const explicitRefRe = /\[state:([A-Za-z0-9_-]+)\.([A-Za-z0-9_\u4e00-\u9fa5]+)=([+-]?\d+(?:\.\d+)?)\]/g;

	for (const doc of settingDocs) {
		const fmStatus = typeof doc.frontmatter.status === "string" ? doc.frontmatter.status.trim() : "";
		if (fmStatus === "archived" || fmStatus === "historical") continue;

		const ownerEntity = resolveDocOwnerEntity(doc, entities);
		let inFrontmatter = doc.raw.startsWith("---\n");

		for (let i = 0; i < doc.lines.length; i += 1) {
			const line = doc.lines[i]!;
			if (inFrontmatter) {
				if (i > 0 && line.trim() === "---") inFrontmatter = false;
				continue;
			}
			if (!line.trim()) continue;

			// 4a) 显式状态绑定校验（始终精确检查）
			for (const refMatch of line.matchAll(explicitRefRe)) {
				const eId = refMatch[1]!;
				const mKey = refMatch[2]!;
				const docNum = Number(refMatch[3]);
				const targetEntity = state.entities[eId];
				const targetMetric = targetEntity?.metrics[mKey];
				if (!targetEntity || !targetMetric || !Number.isFinite(docNum)) continue;
				const diff = Math.abs(docNum - targetMetric.value);
				const allowed = Math.abs(targetMetric.value) * (tolerancePct / 100);
				if (diff > allowed + 1e-6) {
					issues.push({
						ruleId: "cross_file_numeric_drift",
						severity: "error",
						relPath: doc.relPath,
						line: i + 1,
						column: (refMatch.index ?? 0) + 1,
						message: `显式状态引用「${targetEntity.name}.${targetMetric.label || mKey}」与 world-state.json 不一致`,
						snippet: line.trim().slice(0, 140),
						expected: `${formatMetricNumber(targetMetric.value)}${targetMetric.unit ?? ""}`,
						actual: `${formatMetricNumber(docNum)}${targetMetric.unit ?? ""}`,
					});
				}
			}

			// 4b) 已消亡/已移除实体在现行设定中的在任残留提醒
			for (const rule of entities) {
				const { entity } = rule;
				if (entity.status !== "deceased" && entity.status !== "eliminated") continue;
				if (!lineMentionsEntity(line, rule)) continue;
				if (ACTIVE_ROLE_CUE_RE.test(line) && !PAST_OR_DEATH_CUE_RE.test(line)) {
					issues.push({
						ruleId: "eliminated_entity_reference",
						severity: "warning",
						relPath: doc.relPath,
						line: i + 1,
						message: `已标记为「${entity.status}」的实体「${entity.name}」仍在现行设定中出现疑似在任表述`,
						snippet: line.trim().slice(0, 140),
						suggestion: "核实该段是否属于历史背景叙述，或应更新现行在任者/阵营状态",
					});
				}
			}

			// 4c) 自然语言与 Markdown 表格硬数值比对（按分句切分，避免前一句历史叙述或单次开销误屏蔽后一句当前库存）
			const lineEntities: EntityRule[] = [];
			for (const rule of entities) {
				const { entity } = rule;
				if (entity.status === "archived" || entity.status === "deceased" || entity.status === "eliminated") {
					continue;
				}
				if (lineMentionsEntity(line, rule)) {
					lineEntities.push(rule);
				}
			}

			const sentences = line.split(/[；;。]/).filter((s) => s.trim().length > 0);
			for (const sentence of sentences) {
				// 若整句明确处于过去年份（如“景平五年秋收平稳，岁入……”），跳过该句
				if (state.calendar.baseYear !== undefined) {
					const eraMentions = calendar.extract(sentence);
					if (eraMentions.length > 0 && eraMentions.every((m) => m.baseYear < state.calendar.baseYear!)) {
						continue;
					}
				}

				const sentenceEntities = lineEntities.filter((e) => lineMentionsEntity(sentence, e));
				const effectiveEntities =
					sentenceEntities.length > 0
						? sentenceEntities
						: lineEntities.length === 1
							? lineEntities
							: ownerEntity && ownerEntity.entity.status !== "archived"
								? [ownerEntity]
								: [];
				if (effectiveEntities.length !== 1) continue;
				const { entity, metrics } = effectiveEntities[0]!;

				const subClauses = sentence.split(/[，,]/).filter((c) => c.trim().length > 0);
				for (const clause of subClauses) {
					if (PAST_OR_CHANGE_LINE_RE.test(clause)) continue;
					for (const { metricKey, metric, baseUnit, expectedInBase, find } of metrics) {
						const hit = find(clause);
						if (!hit) continue;
						const diff = Math.abs(hit.normalizedValue - expectedInBase);
						const allowed = Math.abs(expectedInBase) * (tolerancePct / 100);
						if (diff > allowed + 1e-6) {
							const clauseOffset = line.indexOf(clause);
							issues.push({
								ruleId: "cross_file_numeric_drift",
								severity: "warning",
								relPath: doc.relPath,
								line: i + 1,
								column: (clauseOffset >= 0 ? clauseOffset : 0) + hit.column,
								message: `文档中「${entity.name}·${metric.label || metricKey}」数值与 world-state.json 权威值不一致`,
								snippet: clause.trim().slice(0, 140),
								expected: `${formatMetricNumber(metric.value)}${metric.unit ?? ""}`,
								actual: `${hit.rawValue}${baseUnit && !hit.rawValue.includes(baseUnit) ? `（折合 ${formatMetricNumber(hit.normalizedValue)}${baseUnit}）` : ""}`,
								suggestion: `以 world-state.json 为准修正正文，或先调 wenyou_world_state 结算更新真相源`,
							});
						}
					}
				}
			}
		}
	}
}

export interface LintWorldOptions {
	scope?: WorldLintScope;
	extraForbiddenTerms?: WorldForbiddenTermRule[];
}

export function summarizeLintReport(
	report: Pick<WorldLintReport, "ok" | "errorCount" | "warningCount" | "infoCount" | "scannedFiles">,
): WorldLintSummary {
	return {
		ok: report.ok,
		errorCount: report.errorCount,
		warningCount: report.warningCount,
		infoCount: report.infoCount,
		scannedFiles: report.scannedFiles,
	};
}

/**
 * 0-Token 确定性世界观一致性体检（World Lint）：
 * 1) world-state.json 自身合法性、指标上下界、时钟边界、出生年↔年龄及 manifest.json 同步；
 * 2) 禁用概念残留检测（支持 allowPattern 例外）；
 * 3) 多历法换算校验（支持中/阿数字、民国↔公元及任意自定义历法）与现行设定纪年漂移；
 * 4) 跨 Markdown 文件硬数值比对与已消亡实体在任残留提示。
 */
export async function lintWenyouWorld(cwd: string, options?: LintWorldOptions): Promise<WorldLintReport> {
	const scope: WorldLintScope = options?.scope ?? "all";
	const issues: WorldLintIssue[] = [];

	const diag = await readWorldStateDiagnostic(cwd);
	if (diag.exists && !diag.state) {
		issues.push({
			ruleId: "state_file_invalid",
			severity: "error",
			relPath: WORLD_STATE_FILENAME,
			message: `world-state.json 解析失败：${diag.parseError ?? "格式无效"}`,
			suggestion: '修复 JSON 语法错误或重新通过 wenyou_world_state({ action: "upsert" }) 写入',
		});
	}

	const state = diag.state;
	const docs = await collectDocsForScope(cwd, scope);

	if (state) {
		await checkStateInternalAndManifest(cwd, state, issues);
	}

	// 合并 world-state.json 中的禁用词表与调用方临时传入的禁用词
	const mergedForbiddenMap = new Map<string, WorldForbiddenTermRule>();
	for (const r of state?.constraints?.forbiddenTerms ?? []) {
		mergedForbiddenMap.set(r.term, r);
	}
	for (const r of options?.extraForbiddenTerms ?? []) {
		if (r.term?.trim()) mergedForbiddenMap.set(r.term.trim(), r);
	}
	checkForbiddenTerms(docs, [...mergedForbiddenMap.values()], issues);
	const calendar = compileCalendar(state);
	checkCalendarAndEraConsistency(docs, calendar, state, issues);
	if (state) {
		checkCrossFileNumericsAndEliminated(docs, calendar, state, issues);
	}

	const severityRank: Record<WorldLintIssue["severity"], number> = { error: 0, warning: 1, info: 2 };
	issues.sort(
		(a, b) =>
			severityRank[a.severity] - severityRank[b.severity] ||
			a.relPath.localeCompare(b.relPath) ||
			(a.line ?? 0) - (b.line ?? 0),
	);

	let errorCount = 0;
	let warningCount = 0;
	let infoCount = 0;
	for (const issue of issues) {
		if (issue.severity === "error") errorCount += 1;
		else if (issue.severity === "warning") warningCount += 1;
		else infoCount += 1;
	}

	return {
		ok: errorCount === 0 && warningCount === 0,
		errorCount,
		warningCount,
		infoCount,
		scannedFiles: docs.length + (diag.exists ? 1 : 0),
		checkedAt: new Date().toISOString(),
		hasWorldState: Boolean(state),
		issues,
	};
}

export function formatWorldLintReportText(report: WorldLintReport, maxIssues = 40): string {
	const header = report.ok
		? `世界观体检通过：扫描 ${report.scannedFiles} 份档案，0 错误 / 0 警告${report.hasWorldState ? "（已联动 world-state.json 真相源）" : "（未建 world-state.json，仅跑历法/禁用词基础检查）"}。`
		: `世界观体检发现 ${report.errorCount} 个错误、${report.warningCount} 个警告（共扫描 ${report.scannedFiles} 份档案）：`;

	if (report.issues.length === 0) return header;

	const lines: string[] = [header];
	const shown = report.issues.slice(0, maxIssues);
	for (const item of shown) {
		const loc = item.line ? `${item.relPath}:${item.line}` : item.relPath;
		const sev = item.severity === "error" ? "[错误]" : item.severity === "warning" ? "[警告]" : "[提示]";
		const diffPart =
			item.expected || item.actual ? `（期望 ${item.expected ?? "-"}，实测 ${item.actual ?? "-"}）` : "";
		lines.push(`- ${sev}[${item.ruleId}] ${loc} — ${item.message}${diffPart}`);
		if (item.snippet) lines.push(`  原文：${item.snippet}`);
		if (item.suggestion) lines.push(`  建议：${item.suggestion}`);
	}
	if (report.issues.length > shown.length) {
		lines.push(`…（尚有 ${report.issues.length - shown.length} 条未展开）`);
	}
	return lines.join("\n");
}
