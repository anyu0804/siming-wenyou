import type {
	WorldEntityState,
	WorldEraSystem,
	WorldForbiddenTermRule,
	WorldLintIssue,
	WorldMetricState,
	WorldStateDocument,
} from "@percho/shared";
import {
	decomposeMetricUnit,
	numberScale,
	parseCalendarYear,
	parseChineseOrArabicNumber,
} from "./lint-numbers";
import { roundDecimal } from "./world-state";

/** 历史客观公历-民国默认换算规则（仅在 world-state.json 未声明自定义历法覆盖时作为兜底检测） */
const DEFAULT_FALLBACK_ERA_SYSTEMS: readonly WorldEraSystem[] = [
	{ id: "ad", name: "公元", offsetToBase: 0, aliases: ["西元"] },
	{ id: "roc", name: "民国", offsetToBase: 1911, aliases: ["中华民国"] },
];

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileAllowPattern(pattern: string | undefined) {
	if (!pattern?.trim()) return () => false;
	try {
		const re = new RegExp(pattern, "i");
		return (line: string) => re.test(line);
	} catch {
		const term = pattern.trim().toLowerCase();
		return (line: string) => line.toLowerCase().includes(term);
	}
}

export interface ScannedDoc {
	relPath: string;
	category: "settings" | "chronicles" | "briefings" | "policies";
	raw: string;
	body: string;
	frontmatter: Record<string, unknown>;
	lines: readonly string[];
}

// ---------- 检查 2：禁用概念残留 ----------

export function checkForbiddenTerms(
	docs: readonly ScannedDoc[],
	rules: readonly WorldForbiddenTermRule[],
	issues: WorldLintIssue[],
): void {
	if (rules.length === 0) return;
	const compiled = rules.map((rule) => ({
		rule,
		term: rule.term.trim(),
		allowed: compileAllowPattern(rule.allowPattern),
	}));
	for (const doc of docs) {
		for (let i = 0; i < doc.lines.length; i += 1) {
			const line = doc.lines[i]!;
			if (!line.trim()) continue;
			for (const { rule, term, allowed } of compiled) {
				if (!term) continue;
				const idx = line.indexOf(term);
				if (idx < 0) continue;
				if (allowed(line)) continue;
				issues.push({
					ruleId: "forbidden_term",
					severity: rule.severity ?? "error",
					relPath: doc.relPath,
					line: i + 1,
					column: idx + 1,
					message: `检出禁用概念残留「${term}」：${rule.reason}`,
					snippet: line.trim().slice(0, 140),
					actual: term,
					suggestion: `替换或删除「${term}」，或若属元设定说明可在 constraints.forbiddenTerms 中配置 allowPattern`,
				});
			}
		}
	}
}

// ---------- 检查 3：多历法纪年换算与文档基线漂移 ----------

interface EraMention {
	systemId: string;
	systemName: string;
	year: number;
	baseYear: number;
	start: number;
	end: number;
	raw: string;
}

function buildEffectiveEraSystems(state: WorldStateDocument | null): WorldEraSystem[] {
	const custom = state?.calendar.eraSystems ?? [];
	if (custom.length > 0) return [...custom];
	return [...DEFAULT_FALLBACK_ERA_SYSTEMS];
}

export function compileCalendar(state: WorldStateDocument | null) {
	const eraSystems = buildEffectiveEraSystems(state);
	const numToken = "(?:元|\\d{1,4}|[零〇一二两三四五六七八九十百千廿卅]{1,6})";

	// 1) 带明确历法前缀的年份（如 民国25年、民国二十五年、公元1936年、景平六年）
	const prefixEntries: Array<{ label: string; system: WorldEraSystem }> = [];
	for (const sys of eraSystems) {
		prefixEntries.push({ label: sys.name, system: sys });
		for (const alias of sys.aliases ?? []) {
			prefixEntries.push({ label: alias, system: sys });
		}
	}
	// 长前缀优先，防止「中华民国」被「民国」截断
	prefixEntries.sort((a, b) => b.label.length - a.label.length);

	const adSystem = eraSystems.find((s) => s.offsetToBase === 0 && (s.id === "ad" || s.name === "公元"));
	const bareAdRe = /(?<![\d])((?:1[0-9]{3}|20[0-9]{2}))\s*年/g;
	const prefixes = prefixEntries.map(({ label, system }) => {
		const re = new RegExp(`${escapeRegExp(label)}\\s*(${numToken})\\s*年`, "g");
		return { re, system };
	});
	function extract(line: string): EraMention[] {
		if (!line.includes("年")) return [];
		const mentions: EraMention[] = [];
		const claimedRanges: Array<[number, number]> = [];
		const isClaimed = (start: number, end: number) =>
			claimedRanges.some(([s, e]) => Math.max(s, start) < Math.min(e, end));

		for (const { re, system } of prefixes) {
			for (const match of line.matchAll(re)) {
				const start = match.index ?? -1;
				if (start < 0 || !match[1]) continue;
				const end = start + match[0].length;
				if (isClaimed(start, end)) continue;
				const parsedYear = parseCalendarYear(match[1]);
				if (parsedYear === null) continue;
				claimedRanges.push([start, end]);
				mentions.push({
					systemId: system.id,
					systemName: system.name,
					year: parsedYear,
					baseYear: parsedYear + system.offsetToBase,
					start,
					end,
					raw: match[0],
				});
			}
		}

		// 2) 若存在 offsetToBase === 0 的四位公元历（ad/公元），补捉紧邻括号或斜杠旁的裸四位年份（如「民国25年（1935年）」）
		if (adSystem && mentions.length > 0) {
			for (const match of line.matchAll(bareAdRe)) {
				const start = match.index ?? -1;
				if (start < 0 || !match[1]) continue;
				const end = start + match[0].length;
				if (isClaimed(start, end)) continue;
				const year = Number(match[1]);
				if (!Number.isFinite(year)) continue;
				claimedRanges.push([start, end]);
				mentions.push({
					systemId: adSystem.id,
					systemName: adSystem.name,
					year,
					baseYear: year + adSystem.offsetToBase,
					start,
					end,
					raw: match[0],
				});
			}
		}

		return mentions.sort((a, b) => a.start - b.start);
	}
	return { eraSystems, extract };
}

export type Calendar = ReturnType<typeof compileCalendar>;

function getEntityTerms(entity: WorldEntityState): string[] {
	const set = new Set<string>();
	if (entity.name.trim()) set.add(entity.name.trim());
	for (const alias of entity.aliases ?? []) {
		if (alias.trim()) set.add(alias.trim());
	}
	return [...set].sort((a, b) => b.length - a.length);
}

export function compileEntities(state: WorldStateDocument) {
	return Object.values(state.entities).map((entity) => ({
		entity,
		terms: getEntityTerms(entity).filter((term) => term.length >= 2),
		metrics: Object.entries(entity.metrics).map(([key, metric]) => compileMetric(key, metric)),
	}));
}

export type EntityRule = ReturnType<typeof compileEntities>[number];

export function resolveDocOwnerEntity(doc: ScannedDoc, entities: readonly EntityRule[]): EntityRule | null {
	const fmId = typeof doc.frontmatter.id === "string" ? doc.frontmatter.id.trim() : "";
	if (fmId) {
		const exact = entities.find((e) => e.entity.id === fmId);
		if (exact) return exact;
	}
	const fmTitle = typeof doc.frontmatter.title === "string" ? doc.frontmatter.title : "";
	const heading = doc.body.match(/^#\s+(.+)$/m)?.[1] ?? "";
	const headerText = `${fmTitle} ${heading}`;
	const matched = entities.filter((e) => lineMentionsEntity(headerText, e));
	return matched.length === 1 ? matched[0]! : null;
}

export function lineMentionsEntity(line: string, rule: EntityRule): boolean {
	return rule.terms.some((term) => line.includes(term));
}

function extractMetricCandidateLabels(key: string, metric: WorldMetricState): string[] {
	const set = new Set<string>();
	if (metric.label?.trim()) {
		const lbl = metric.label.trim();
		set.add(lbl);
		// 支持 "健康(HP)" / "健康（HP）" 拆分为 "健康" 与 "HP"
		const paren = /^(.+?)[（(]([^）)]+)[）)]$/.exec(lbl);
		if (paren) {
			if (paren[1]?.trim().length && paren[1].trim().length >= 2) set.add(paren[1].trim());
			if (paren[2]?.trim().length && paren[2].trim().length >= 2) set.add(paren[2].trim());
		}
	}
	if (key.trim().length >= 2) set.add(key.trim());
	return [...set].sort((a, b) => b.length - a.length);
}

interface ExtractedNumericMatch {
	rawValue: string;
	normalizedValue: number;
	matchedUnit: string;
	column: number;
}

function compileMetric(key: string, metric: WorldMetricState) {
	const labels = extractMetricCandidateLabels(key, metric);
	const { scale: metricScale, baseUnit: metricBaseUnit } = decomposeMetricUnit(metric.unit);
	// 中文数字中的「两」仅在后接百/千/万/亿（如「两万」「一万两千」）或单独出现时作数词 2，防止吞掉尾部货币单位「两」（如「二十八万两」）
	const numPattern =
		"([+-]?\\d[\\d,]*(?:\\.\\d+)?(?:[十百千万亿])?|(?:两(?=[百千万亿])|[零〇一二三四五六七八九十百千万亿廿卅])+|两)";
	const unitPattern = metricBaseUnit
		? `\\s*(?:([十百千万亿])?${escapeRegExp(metricBaseUnit)})?`
		: "\\s*([十百千万亿])?";

	const matchers = labels.map((label) => {
		// 英文标签要求单词边界避免误伤英文长词
		const isAsciiLabel = /^[A-Za-z0-9_]+$/.test(label);
		const labelPart = isAsciiLabel
			? `(?<![A-Za-z0-9_])${escapeRegExp(label)}(?![A-Za-z0-9_])`
			: escapeRegExp(label);
		return new RegExp(
			`${labelPart}\\s*(?:[:：=|｜]|为|约|达|共|尚余|现存|库存|现役|\\*\\*)*\\s*${numPattern}${unitPattern}`,
			isAsciiLabel ? "i" : "",
		);
	});
	function find(line: string): ExtractedNumericMatch | null {
		for (const re of matchers) {
			const match = re.exec(line);
			if (!match || !match[1]) continue;

			const parsedBase = parseChineseOrArabicNumber(match[1]);
			if (parsedBase === null) continue;

			// 若正则在单位前捕获了单独量级字（如 "28 万两" 中间带空格），叠加乘数
			const extraScaleChar = match[2];
			const extraScale = numberScale(extraScaleChar);
			const mentionedInBaseUnits = roundDecimal(parsedBase * extraScale);

			// 若原文没有写单位且指标带复合单位（如 unit="万两"），按 metric 同口径比较（避免把 "财政：28" 误当 28 两）
			const fullMatchedText = match[0];
			const hasExplicitBaseUnit = Boolean(metricBaseUnit && fullMatchedText.includes(metricBaseUnit));
			const hasScaleInNumber = /[十百千万亿]/.test(match[1]) || Boolean(extraScaleChar);
			let normalizedForComparison: number;
			if (metricScale > 1 && !hasScaleInNumber) {
				// world-state 存 28（单位万两），正文写 28 -> 同按万两折成 baseUnit 280000
				normalizedForComparison = roundDecimal(mentionedInBaseUnits * metricScale);
			} else {
				normalizedForComparison = mentionedInBaseUnits;
			}

			// 若指标有明确单位且正文紧跟了另一个完全不同的单位（如指标 unit="两"，正文是 "现银税率 5%"），跳过
			const afterIdx = match.index + fullMatchedText.length;
			const nextChar = line[afterIdx] ?? "";
			if (nextChar === "%" || nextChar === "％") {
				if (metricBaseUnit !== "%" && metricBaseUnit !== "％") continue;
			}
			if (metricBaseUnit && !hasExplicitBaseUnit && /[石匹艘人岁两元万亿千百]/.test(nextChar)) {
				// 正文后紧跟了别的量词单位（不是本指标单位），避免跨单位误报
				if (nextChar !== metricBaseUnit[0]) continue;
			}

			return {
				rawValue: fullMatchedText.trim(),
				normalizedValue: normalizedForComparison,
				matchedUnit: hasExplicitBaseUnit ? metricBaseUnit : (metric.unit ?? ""),
				column: match.index + 1,
			};
		}
		return null;
	}

	return {
		metricKey: key,
		metric,
		baseUnit: metricBaseUnit,
		expectedInBase: roundDecimal(metric.value * metricScale),
		find,
	};
}
