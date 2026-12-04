import { type Dirent, existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type {
	WorldEntityState,
	WorldEraSystem,
	WorldForbiddenTermRule,
	WorldLintIssue,
	WorldLintReport,
	WorldLintScope,
	WorldLintSummary,
	WorldMetricState,
	WorldStateDocument,
} from "@percho/shared";
import {
	isPrivateVaultPath,
	isRawChatPath,
	normalizeVaultPath,
	parseMarkdownWithFrontmatter,
	resolveRealPathInsideWorkspace,
} from "./vault-paths";
import {
	formatMetricNumber,
	readWorldStateDiagnostic,
	roundDecimal,
	WORLD_STATE_FILENAME,
} from "./world-state";

const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_DIRS = new Set(["private", ".wenyou", ".git", "node_modules"]);

const CHINESE_DIGITS: Readonly<Record<string, number>> = {
	零: 0,
	〇: 0,
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
};

const SMALL_UNITS: Readonly<Record<string, number>> = {
	十: 10,
	百: 100,
	千: 1_000,
};

const BIG_UNITS: Readonly<Record<string, number>> = {
	万: 10_000,
	亿: 100_000_000,
};

/** 历史客观公历-民国默认换算规则（仅在 world-state.json 未声明自定义历法覆盖时作为兜底检测） */
const DEFAULT_FALLBACK_ERA_SYSTEMS: readonly WorldEraSystem[] = [
	{ id: "ad", name: "公元", offsetToBase: 0, aliases: ["西元"] },
	{ id: "roc", name: "民国", offsetToBase: 1911, aliases: ["中华民国"] },
];

const PAST_OR_CHANGE_LINE_RE =
	/(?:去年|上年|前年|昔年|原为|曾为|旧有|此前|冬修|夏修|春修|秋修|用银|花费|耗银|支出|亏损|增幅|减少|增加|净增|净减|差额|同比|环比|原计划)/;

const ACTIVE_ROLE_CUE_RE = /(?:现任|在任|现役|主政|执政|当政|统领|驻守|掌权|在位|出任)/;
const PAST_OR_DEATH_CUE_RE =
	/(?:已故|亡故|病故|去世|逝世|阵亡|战死|处决|被杀|遇刺|原任|前任|曾任|灭亡|已灭|覆灭|解散|废除|遗命|追封|纪念)/;

/**
 * 解析中文或阿拉伯数字（含小数、千分位逗号、元=1、廿/卅、千/百/十/万/亿与逐位年份如「一九三六」）。
 */
export function parseChineseOrArabicNumber(rawInput: string): number | null {
	const cleaned = rawInput.replace(/[\s,，_]/g, "").trim();
	if (!cleaned) return null;
	if (cleaned === "元") return 1;

	// 1. 阿拉伯数字 + 可选中文量级后缀（如 28万、4.2万、1.5亿、3千）
	const arabicWithScale = /^([+-]?\d+(?:\.\d+)?)(十|百|千|万|亿)?$/.exec(cleaned);
	if (arabicWithScale) {
		const base = Number(arabicWithScale[1]);
		if (!Number.isFinite(base)) return null;
		const suffix = arabicWithScale[2];
		if (!suffix) return roundDecimal(base);
		const mult = BIG_UNITS[suffix] ?? SMALL_UNITS[suffix] ?? 1;
		return roundDecimal(base * mult);
	}

	// 2. 纯中文逐位年份写法（如 一九三六、二〇二六，共 3~4 个纯中文数字无单位）
	if (/^[零〇一二三四五六七八九]{3,4}$/.test(cleaned)) {
		let digits = "";
		for (const ch of cleaned) {
			const d = CHINESE_DIGITS[ch];
			if (d === undefined) return null;
			digits += String(d);
		}
		return Number(digits);
	}

	// 3. 标准中文位值数字（如 二十五、六年、四万二千、二十八万、一千二百、廿五、卅二）
	const expanded = cleaned.replace(/廿/g, "二十").replace(/卅/g, "三十");
	if (!/^[零〇一二两三四五六七八九十百千万亿]+$/.test(expanded)) {
		return null;
	}

	let total = 0;
	let section = 0;
	let currentDigit = 0;
	let hasDigit = false;
	let lastSmallUnit = 0;

	for (let i = 0; i < expanded.length; i += 1) {
		const ch = expanded[i]!;
		if (Object.hasOwn(CHINESE_DIGITS, ch)) {
			const d = CHINESE_DIGITS[ch]!;
			if (d === 0) {
				if (hasDigit) {
					section += currentDigit;
					currentDigit = 0;
					hasDigit = false;
				}
				lastSmallUnit = 0;
			} else {
				currentDigit = d;
				hasDigit = true;
			}
			continue;
		}
		if (Object.hasOwn(SMALL_UNITS, ch)) {
			const unit = SMALL_UNITS[ch]!;
			const val = hasDigit ? currentDigit : 1;
			section += val * unit;
			currentDigit = 0;
			hasDigit = false;
			lastSmallUnit = unit;
			continue;
		}
		if (Object.hasOwn(BIG_UNITS, ch)) {
			const bigUnit = BIG_UNITS[ch]!;
			if (hasDigit) {
				// 处理「三万二」口语缩略（若前一位是千/百/十则补齐，否则按个位）
				section += currentDigit;
				currentDigit = 0;
				hasDigit = false;
			}
			if (section === 0) section = 1;
			total += section * bigUnit;
			section = 0;
			lastSmallUnit = bigUnit;
		}
	}

	if (hasDigit) {
		// 口语「一万二」= 12000，「三千五」= 3500，「二百五」= 250；若前面出现过零（lastSmallUnit === 0）则就是个位
		if (lastSmallUnit >= 100 && section === 0 && total > 0) {
			total += currentDigit * (lastSmallUnit / 10);
		} else if (lastSmallUnit >= 100 && section > 0) {
			section += currentDigit * (lastSmallUnit / 10);
		} else {
			section += currentDigit;
		}
	}

	return roundDecimal(total + section);
}

/** 拆解复合单位（如 "万两" -> { scale: 10000, baseUnit: "两" }，"人" -> { scale: 1, baseUnit: "人" }） */
export function decomposeMetricUnit(rawUnit: string | undefined): { scale: number; baseUnit: string } {
	const u = (rawUnit ?? "").trim();
	if (!u) return { scale: 1, baseUnit: "" };
	const first = u[0]!;
	const scale = BIG_UNITS[first] ?? (first === "千" || first === "百" ? SMALL_UNITS[first] : undefined);
	if (scale && u.length > 1) {
		return { scale, baseUnit: u.slice(1) };
	}
	return { scale: 1, baseUnit: u };
}

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesAllowPattern(line: string, allowPattern: string | undefined): boolean {
	if (!allowPattern?.trim()) return false;
	try {
		return new RegExp(allowPattern, "i").test(line);
	} catch {
		return line.toLowerCase().includes(allowPattern.trim().toLowerCase());
	}
}

interface ScannedDoc {
	relPath: string;
	category: "settings" | "chronicles" | "briefings" | "policies";
	raw: string;
	body: string;
	frontmatter: Record<string, unknown>;
	bodyStartLine: number;
	lines: string[];
}

async function walkMarkdownFiles(root: string, relDir: string): Promise<string[]> {
	const dir = join(root, relDir);
	if (!existsSync(dir)) return [];
	try {
		const dirStat = await lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
	} catch {
		return [];
	}
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink()) continue;
		const rel = `${relDir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (SKIPPED_DIRS.has(entry.name.toLowerCase())) continue;
			out.push(...(await walkMarkdownFiles(root, rel)));
		} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
			if (isPrivateVaultPath(rel) || isRawChatPath(rel)) continue;
			out.push(rel);
		}
	}
	return out;
}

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

	let realRoot = resolve(cwd);
	try {
		realRoot = await realpath(realRoot);
	} catch {
		// keep resolved cwd
	}

	const docs: ScannedDoc[] = [];
	for (const { dir, category } of targets) {
		const files = await walkMarkdownFiles(cwd, dir);
		for (const relPath of files) {
			try {
				const realTarget = await resolveRealPathInsideWorkspace(cwd, relPath);
				const realRel = normalizeVaultPath(relative(realRoot, realTarget));
				if (isPrivateVaultPath(realRel) || isRawChatPath(realRel)) continue;
				const st = await stat(realTarget);
				if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) continue;
				const raw = await readFile(realTarget, "utf8");
				const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
				const { data, body } = parseMarkdownWithFrontmatter(normalized);
				const rawLines = normalized.split("\n");
				const bodyLines = body.split("\n");
				const bodyStartLine = Math.max(1, rawLines.length - bodyLines.length + 1);
				docs.push({
					relPath,
					category,
					raw: normalized,
					body,
					frontmatter: data,
					bodyStartLine,
					lines: rawLines,
				});
			} catch {
				// 跳过符号链接越界或不可读文件
			}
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
			const rawManifest = JSON.parse(await readFile(manifestPath, "utf8")) as { currentEra?: unknown };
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

// ---------- 检查 2：禁用概念残留 ----------

function checkForbiddenTerms(
	docs: readonly ScannedDoc[],
	rules: readonly WorldForbiddenTermRule[],
	issues: WorldLintIssue[],
): void {
	if (rules.length === 0) return;
	for (const doc of docs) {
		for (let i = 0; i < doc.lines.length; i += 1) {
			const line = doc.lines[i]!;
			if (!line.trim()) continue;
			for (const rule of rules) {
				const term = rule.term.trim();
				if (!term) continue;
				const idx = line.indexOf(term);
				if (idx < 0) continue;
				if (matchesAllowPattern(line, rule.allowPattern)) continue;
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

function extractEraMentionsFromLine(line: string, eraSystems: readonly WorldEraSystem[]): EraMention[] {
	const mentions: EraMention[] = [];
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

	const claimedRanges: Array<[number, number]> = [];
	const isClaimed = (start: number, end: number) =>
		claimedRanges.some(([s, e]) => Math.max(s, start) < Math.min(e, end));

	for (const { label, system } of prefixEntries) {
		const re = new RegExp(`${escapeRegExp(label)}\\s*(${numToken})\\s*年`, "g");
		for (const match of line.matchAll(re)) {
			const start = match.index ?? -1;
			if (start < 0 || !match[1]) continue;
			const end = start + match[0].length;
			if (isClaimed(start, end)) continue;
			const parsedYear = parseChineseOrArabicNumber(match[1]);
			if (parsedYear === null || parsedYear <= 0) continue;
			claimedRanges.push([start, end]);
			mentions.push({
				systemId: system.id,
				systemName: system.name,
				year: Math.trunc(parsedYear),
				baseYear: Math.trunc(parsedYear) + system.offsetToBase,
				start,
				end,
				raw: match[0],
			});
		}
	}

	// 2) 若存在 offsetToBase === 0 的四位公元历（ad/公元），补捉紧邻括号或斜杠旁的裸四位年份（如「民国25年（1935年）」）
	const adSystem = eraSystems.find((s) => s.offsetToBase === 0 && (s.id === "ad" || s.name === "公元"));
	if (adSystem && mentions.length > 0) {
		const bareAdRe = /(?<![\d])((?:1[0-9]{3}|20[0-9]{2}))\s*年/g;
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

const PAIR_CONNECTOR_RE = /^[\s（(【[\-—/、，,即合为换算约相当于]*$/;

function checkCalendarAndEraConsistency(
	docs: readonly ScannedDoc[],
	state: WorldStateDocument | null,
	issues: WorldLintIssue[],
): void {
	const eraSystems = buildEffectiveEraSystems(state);

	for (const doc of docs) {
		// 3a) 同行成对双历法换算校验
		for (let i = 0; i < doc.lines.length; i += 1) {
			const line = doc.lines[i]!;
			if (!line.includes("年")) continue;
			const mentions = extractEraMentionsFromLine(line, eraSystems);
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

function getEntityTerms(entity: WorldEntityState): string[] {
	const set = new Set<string>();
	if (entity.name.trim()) set.add(entity.name.trim());
	for (const alias of entity.aliases ?? []) {
		if (alias.trim()) set.add(alias.trim());
	}
	return [...set].sort((a, b) => b.length - a.length);
}

function resolveDocOwnerEntity(
	doc: ScannedDoc,
	entities: readonly WorldEntityState[],
): WorldEntityState | null {
	const fmId = typeof doc.frontmatter.id === "string" ? doc.frontmatter.id.trim() : "";
	if (fmId) {
		const exact = entities.find((e) => e.id === fmId);
		if (exact) return exact;
	}
	const fmTitle = typeof doc.frontmatter.title === "string" ? doc.frontmatter.title : "";
	const heading = doc.body.match(/^#\s+(.+)$/m)?.[1] ?? "";
	const headerText = `${fmTitle} ${heading}`;
	const matched = entities.filter((e) =>
		getEntityTerms(e).some((t) => t.length >= 2 && headerText.includes(t)),
	);
	return matched.length === 1 ? matched[0]! : null;
}

function lineMentionsEntity(line: string, entity: WorldEntityState): boolean {
	return getEntityTerms(entity).some((t) => t.length >= 2 && line.includes(t));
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

function findMetricMentionInLine(
	line: string,
	labels: readonly string[],
	metric: WorldMetricState,
): ExtractedNumericMatch | null {
	const { scale: metricScale, baseUnit: metricBaseUnit } = decomposeMetricUnit(metric.unit);
	// 中文数字中的「两」仅在后接百/千/万/亿（如「两万」「一万两千」）或单独出现时作数词 2，防止吞掉尾部货币单位「两」（如「二十八万两」）
	const numPattern =
		"([+-]?\\d[\\d,]*(?:\\.\\d+)?(?:[十百千万亿])?|(?:两(?=[百千万亿])|[零〇一二三四五六七八九十百千万亿廿卅])+|两)";
	const unitPattern = metricBaseUnit
		? `\\s*(?:([十百千万亿])?${escapeRegExp(metricBaseUnit)})?`
		: "\\s*([十百千万亿])?";

	for (const label of labels) {
		// 英文标签要求单词边界避免误伤英文长词
		const isAsciiLabel = /^[A-Za-z0-9_]+$/.test(label);
		const labelPart = isAsciiLabel
			? `(?<![A-Za-z0-9_])${escapeRegExp(label)}(?![A-Za-z0-9_])`
			: escapeRegExp(label);
		const re = new RegExp(
			`${labelPart}\\s*(?:[:：=|｜]|为|约|达|共|尚余|现存|库存|现役|\\*\\*)*\\s*${numPattern}${unitPattern}`,
			isAsciiLabel ? "i" : "",
		);
		const match = re.exec(line);
		if (!match || !match[1]) continue;

		const parsedBase = parseChineseOrArabicNumber(match[1]);
		if (parsedBase === null) continue;

		// 若正则在单位前捕获了单独量级字（如 "28 万两" 中间带空格），叠加乘数
		const extraScaleChar = match[2];
		const extraScale = extraScaleChar ? (BIG_UNITS[extraScaleChar] ?? SMALL_UNITS[extraScaleChar] ?? 1) : 1;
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

function checkCrossFileNumericsAndEliminated(
	docs: readonly ScannedDoc[],
	state: WorldStateDocument,
	issues: WorldLintIssue[],
): void {
	const settingDocs = docs.filter((d) => d.category === "settings");
	if (settingDocs.length === 0) return;

	const entities = Object.values(state.entities);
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
			for (const entity of entities) {
				if (entity.status !== "deceased" && entity.status !== "eliminated") continue;
				if (!lineMentionsEntity(line, entity)) continue;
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
			const lineEntities: WorldEntityState[] = [];
			for (const entity of entities) {
				if (entity.status === "archived" || entity.status === "deceased" || entity.status === "eliminated") {
					continue;
				}
				if (lineMentionsEntity(line, entity)) {
					lineEntities.push(entity);
				}
			}

			const sentences = line.split(/[；;。]/).filter((s) => s.trim().length > 0);
			for (const sentence of sentences) {
				// 若整句明确处于过去年份（如“景平五年秋收平稳，岁入……”），跳过该句
				if (state.calendar.baseYear !== undefined) {
					const eraMentions = extractEraMentionsFromLine(sentence, buildEffectiveEraSystems(state));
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
							: ownerEntity && ownerEntity.status !== "archived"
								? [ownerEntity]
								: [];
				if (effectiveEntities.length !== 1) continue;
				const entity = effectiveEntities[0]!;

				const subClauses = sentence.split(/[，,]/).filter((c) => c.trim().length > 0);
				for (const clause of subClauses) {
					if (PAST_OR_CHANGE_LINE_RE.test(clause)) continue;
					for (const [metricKey, metric] of Object.entries(entity.metrics)) {
						const labels = extractMetricCandidateLabels(metricKey, metric);
						const hit = findMetricMentionInLine(clause, labels, metric);
						if (!hit) continue;
						const { scale: metricScale, baseUnit } = decomposeMetricUnit(metric.unit);
						const expectedInBase = roundDecimal(metric.value * metricScale);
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
	checkCalendarAndEraConsistency(docs, state, issues);
	if (state) {
		checkCrossFileNumericsAndEliminated(docs, state, issues);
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
