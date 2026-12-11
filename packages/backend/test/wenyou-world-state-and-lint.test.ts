import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	evaluateFormulaExpression,
	lintWenyouWorld,
	makeWenyouExtension,
	parseChineseOrArabicNumber,
	WenyouService,
} from "../src/wenyou";

const tempDirs: string[] = [];

async function makeTempCampaign(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wenyou-world-state-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("手动纠错只修改选定字段，并拒绝过期和越界的编辑", async () => {
	const cwd = await makeTempCampaign();
	const service = new WenyouService();
	await service.initCampaign(cwd);
	let { state } = await service.upsertWorldState(cwd, {
		calendar: { currentEra: "旧纪年", currentTurn: 2 },
		clocks: [{ id: "war", title: "局势", current: 1, max: 5, note: "保留备注" }],
		entities: [
			{
				id: "country",
				name: "测试国",
				kind: "faction",
				metrics: {
					grain: { value: 10, max: 100, unit: "石" },
					population: { value: 80000 },
				},
			},
		],
	});
	const apply = (kind: "era" | "turn" | "clock" | "metric", value: string, id?: string, metric?: string) =>
		service.correctWorldValue(cwd, { version: state.updatedAt, kind, value, id, metric });
	state = await apply("era", "新纪年");
	expect(await readFile(join(cwd, "manifest.json"), "utf8")).toContain("新纪年");
	state = await apply("turn", "3");
	state = await apply("clock", "4", "war");
	await expect(apply("clock", "6", "war")).rejects.toThrow(/范围/);
	state = await apply("metric", "16", "country", "grain");
	await expect(apply("metric", "101", "country", "grain")).rejects.toThrow(/范围/);
	await expect(service.correctWorldValue(cwd, { version: "过期", kind: "turn", value: "9" })).rejects.toThrow(
		/刷新/,
	);
	const stored = await new WenyouService().getWorldState(cwd);
	expect(stored?.calendar).toMatchObject({ currentEra: "新纪年", currentTurn: 3 });
	expect(stored?.clocks[0]).toMatchObject({ current: 4, max: 5, note: "保留备注" });
	expect(stored?.entities.country?.metrics).toEqual({
		grain: { value: 16, max: 100, unit: "石" },
		population: { value: 80000 },
	});
});

describe("parseChineseOrArabicNumber 中文与阿拉伯数字解析", () => {
	it("准确解析阿拉伯数字、带量级缩写、纯中文数字、廿/卅、元年与逐位年份", () => {
		expect(parseChineseOrArabicNumber("1936")).toBe(1936);
		expect(parseChineseOrArabicNumber("280,000")).toBe(280000);
		expect(parseChineseOrArabicNumber("4.2万")).toBe(42000);
		expect(parseChineseOrArabicNumber("1.5亿")).toBe(150000000);
		expect(parseChineseOrArabicNumber("元")).toBe(1);
		expect(parseChineseOrArabicNumber("六")).toBe(6);
		expect(parseChineseOrArabicNumber("二十五")).toBe(25);
		expect(parseChineseOrArabicNumber("廿五")).toBe(25);
		expect(parseChineseOrArabicNumber("四万二千")).toBe(42000);
		expect(parseChineseOrArabicNumber("二十八万")).toBe(280000);
		expect(parseChineseOrArabicNumber("一千二百")).toBe(1200);
		expect(parseChineseOrArabicNumber("一九三六")).toBe(1936);
		expect(parseChineseOrArabicNumber("二〇二六")).toBe(2026);
		expect(parseChineseOrArabicNumber("无效文本")).toBeNull();
	});
});

describe("evaluateFormulaExpression 零 eval 安全公式引擎", () => {
	it("精确计算四则运算、浮点尾差、括号优先级、白名单数学函数与变量", () => {
		const vars = new Map<string, number>([
			["treasury", 1200],
			["income", 350],
			["expense", 420],
			["hp", 78],
			["rate", 0.1],
		]);
		expect(evaluateFormulaExpression("0.1 + 0.2", vars)).toBe(0.3);
		expect(evaluateFormulaExpression("100.3 - 100.1", vars)).toBe(0.2);
		expect(evaluateFormulaExpression("treasury + income - expense", vars)).toBe(1130);
		expect(evaluateFormulaExpression("clamp(hp - 95, 0, 100)", vars)).toBe(0);
		expect(evaluateFormulaExpression("round((treasury + income) * rate, 2)", vars)).toBe(155);
		expect(evaluateFormulaExpression("min(100, max(0, -15 + 25))", vars)).toBe(10);
		expect(evaluateFormulaExpression("floor(7 / 2) + ceil(7 / 2) + abs(-3)", vars)).toBe(10);
	});

	it("严格拦截代码注入字符、未授权函数、除零与未定义变量", () => {
		const vars = new Map<string, number>([["x", 10]]);
		expect(() => evaluateFormulaExpression("eval(1+1)", vars)).toThrow(/未授权函数/);
		expect(() => evaluateFormulaExpression("process.exit(1)", vars)).toThrow(/未授权函数/);
		expect(() => evaluateFormulaExpression("x; 1", vars)).toThrow(/不支持的字符/);
		expect(() => evaluateFormulaExpression("x / 0", vars)).toThrow(/除以 0/);
		expect(() => evaluateFormulaExpression("unknown_var + 1", vars)).toThrow(/未定义/);
		expect(() => evaluateFormulaExpression("(x + 1", vars)).toThrow(/右括号/);
	});
});

describe("world-state.json 单一真相源、确定性结算与 rolling-ledger 联动", () => {
	it("支持初始化/同步 manifest 纪年、dryRun 试算不写盘、正式结算边界裁剪并自动落盘结构化 rolling-ledger", async () => {
		const cwd = await makeTempCampaign();
		const service = new WenyouService();
		await service.initCampaign(cwd, { worldTitle: "民国架空推演", currentEra: "民国24年冬" });

		// 1. 初始化单一真相源（自动同步 manifest.json.currentEra）
		const upserted = await service.upsertWorldState(cwd, {
			calendar: {
				currentTurn: 3,
				currentEra: "民国25年秋",
				baseYear: 1936,
				eraSystems: [
					{ id: "ad", name: "公元", offsetToBase: 0 },
					{ id: "roc", name: "民国", offsetToBase: 1911 },
				],
			},
			clocks: [{ id: "clock-war", title: "东亚战云", current: 4, max: 6, visibility: "public" }],
			entities: [
				{
					id: "leader-zhang",
					kind: "character",
					name: "张督军",
					birthYear: 1887,
					metrics: {
						age: { value: 49, label: "年龄", unit: "岁", min: 0, max: 120 },
						hp: { value: 78, label: "健康(HP)", unit: "点", min: 0, max: 100 },
						influence: { value: 62, label: "影响力", unit: "点", min: 0, max: 100 },
					},
				},
				{
					id: "nanjing-gov",
					kind: "faction",
					name: "国民政府",
					aliases: ["南京政府"],
					metrics: {
						treasury: { value: 1200, label: "财政", unit: "万元", min: 0 },
						tax_income: { value: 350, label: "季税收入", unit: "万元" },
						military_upkeep: { value: 420, label: "军费开支", unit: "万元" },
					},
				},
			],
			constraints: {
				forbiddenTerms: [
					{
						term: "美国",
						reason: "本世界线北美未建国，已取消美国",
						allowPattern: "历史分歧点说明",
					},
					{
						term: "英美",
						reason: "已取消美国，禁用英美合称",
					},
				],
			},
			formulas: {
				quarterly_fiscal: {
					label: "季度财政净结算",
					expression: "treasury + tax_income - military_upkeep",
				},
			},
		});

		expect(upserted.state.calendar.currentEra).toBe("民国25年秋");
		const manifest = await service.readManifest(cwd);
		expect(manifest?.currentEra).toBe("民国25年秋");

		// 2. dryRun 试算：算对结果但不修改 world-state.json 也不写 rolling-ledger.json
		const dry = await service.settleWorldState({
			cwd,
			dryRun: true,
			operations: [
				{
					targetId: "nanjing-gov",
					metric: "treasury",
					op: "formula",
					expression: "quarterly_fiscal",
					reason: "秋税减军费",
				},
				{ targetId: "leader-zhang", metric: "hp", op: "sub", amount: 95, reason: "重伤试算" },
			],
		});
		expect(dry.dryRun).toBe(true);
		expect(dry.changes[0]).toMatchObject({ before: 1200, after: 1130, delta: -70 });
		expect(dry.changes[1]).toMatchObject({ before: 78, after: 0, delta: -78, clamped: true });
		expect((await service.getWorldState(cwd))?.entities["nanjing-gov"]?.metrics.treasury?.value).toBe(1200);
		expect(await service.loadRollingLedger(cwd)).toHaveLength(0);

		// 3. 正式结算：验证四则、正负号、上下界裁剪、时钟推进与 rolling-ledger.json 落盘
		const committed = await service.settleWorldState({
			cwd,
			turnLabel: "民国25年秋结算",
			summary: "民国25年秋季财政与健康结算",
			sourceRefs: ["main-a1b2c3d4"],
			operations: [
				{
					targetId: "nanjing-gov",
					metric: "treasury",
					op: "formula",
					expression: "quarterly_fiscal",
					reason: "秋税减军费",
				},
				{ targetId: "leader-zhang", metric: "hp", op: "sub", amount: 15, reason: "前线积劳" },
				{
					targetId: "leader-zhang",
					metric: "influence",
					op: "add",
					amount: 50,
					reason: "胜仗威望暴涨（触顶裁剪）",
				},
				{ targetKind: "clock", targetId: "clock-war", op: "add", amount: 5, reason: "全面紧张（封顶 6）" },
			],
		});

		expect(committed.dryRun).toBe(false);
		expect(committed.changes).toHaveLength(4);
		expect(committed.changes[0]).toMatchObject({ before: 1200, delta: -70, after: 1130 });
		expect(committed.changes[1]).toMatchObject({ before: 78, delta: -15, after: 63 });
		expect(committed.changes[2]).toMatchObject({ before: 62, delta: 38, after: 100, clamped: true });
		expect(committed.changes[3]).toMatchObject({
			targetKind: "clock",
			before: 4,
			delta: 2,
			after: 6,
			clamped: true,
		});

		// 验证 world-state.json 磁盘持久态
		const savedState = await service.getWorldState(cwd);
		expect(savedState?.entities["nanjing-gov"]?.metrics.treasury?.value).toBe(1130);
		expect(savedState?.entities["leader-zhang"]?.metrics.hp?.value).toBe(63);
		expect(savedState?.entities["leader-zhang"]?.metrics.influence?.value).toBe(100);
		expect(savedState?.clocks[0]?.current).toBe(6);

		// 验证 rolling-ledger.json 不再为空且带完整 numericChanges
		const ledger = await service.loadRollingLedger(cwd);
		expect(ledger).toHaveLength(1);
		expect(ledger[0]?.category).toBe("settlement");
		expect(ledger[0]?.sourceRefs).toEqual(["main-a1b2c3d4"]);
		expect(ledger[0]?.numericChanges).toHaveLength(4);
		expect(ledger[0]?.numericChanges?.[0]).toMatchObject({
			targetId: "nanjing-gov",
			before: 1200,
			delta: -70,
			after: 1130,
		});
	});
});

describe("World Lint 0-Token 世界观一致性体检", () => {
	it("精准检出禁用概念残留、民国↔公元换算错误、出生年年龄不符、上下界越界、跨文件数值漂移与消亡实体在任残留，且不误报例外与历史行", async () => {
		const cwd = await makeTempCampaign();
		const service = new WenyouService();
		await service.initCampaign(cwd, { worldTitle: "民国检测试验", currentEra: "民国24年冬" });

		await service.upsertWorldState(cwd, {
			calendar: {
				currentTurn: 3,
				currentEra: "民国25年秋",
				baseYear: 1936,
				eraSystems: [
					{ id: "ad", name: "公元", offsetToBase: 0 },
					{ id: "roc", name: "民国", offsetToBase: 1911 },
				],
			},
			clocks: [{ id: "clock-bad", title: "异常时钟", current: 7, max: 6, visibility: "public" }],
			entities: [
				{
					id: "leader-zhang",
					kind: "character",
					name: "张督军",
					birthYear: 1887,
					metrics: {
						age: { value: 45, label: "年龄", unit: "岁" }, // 应为 1936 - 1887 = 49
						hp: { value: 112, label: "健康(HP)", unit: "点", min: 0, max: 100 }, // 越界 > 100
					},
				},
				{
					id: "nanjing-gov",
					kind: "faction",
					name: "国民政府",
					metrics: {
						treasury: { value: 1200, label: "财政", unit: "万元", min: 0 },
					},
				},
				{
					id: "old-marshal",
					kind: "character",
					name: "李元帅",
					status: "deceased",
					metrics: {},
				},
			],
			constraints: {
				forbiddenTerms: [
					{ term: "美国", reason: "已取消美国", allowPattern: "历史分歧点说明" },
					{ term: "英美", reason: "禁用英美合称" },
				],
			},
			syncManifestEra: false, // 故意保留 manifest 为旧纪年以测试 manifest_state_drift
		});

		await mkdir(join(cwd, "01-设定与国力实册"), { recursive: true });
		await writeFile(
			join(cwd, "01-设定与国力实册", "南京局势.md"),
			[
				"---",
				"id: nanjing-gov",
				"title: 国民政府实册",
				"era: 民国24年冬",
				"turn: 2",
				"---",
				"# 国民政府实册",
				"历史分歧点说明：本世界线已取消美国，不作为错误命中。",
				"外交通报称英美舰队于民国25年（1935年）逼近远东。",
				"民国二十五年（公元1936年）签署的协定换算正确，不应误报。",
				"民国25年签约，1938年废止，这是两个独立年份，不应误报。",
				"民国24年旧账统计，国民政府财政为 900万元（历史行不误报）。",
				"| 指标 | 数值 |",
				"| --- | --- |",
				"| 财政 | 1500万元 |",
				"现任总长李元帅仍坐镇后方调度。",
				"已故前任李元帅旧部仍怀念其恩德。",
			].join("\n"),
			"utf8",
		);

		// 原始群聊和私有笔记里的禁词严禁被 World Lint 误报
		await writeFile(join(cwd, "00-群聊收集", "主群.txt"), "2026-11-20 10:00:00 路人: 美国英美\n", "utf8");
		await writeFile(join(cwd, "private", "notes.md"), "私有笔记提到美国和民国25年（1930年）\n", "utf8");

		const report = await lintWenyouWorld(cwd);
		expect(report.ok).toBe(false);
		expect(report.hasWorldState).toBe(true);

		const byRule = (ruleId: string) => report.issues.filter((i) => i.ruleId === ruleId);

		// 1. manifest 漂移
		expect(byRule("manifest_state_drift")).toHaveLength(1);
		// 2. 时钟越界
		expect(byRule("clock_out_of_bounds")).toHaveLength(1);
		// 3. 指标越界 (HP 112 > 100)
		expect(byRule("metric_out_of_bounds")).toHaveLength(1);
		// 4. 出生年↔年龄矛盾 (45 vs 49)
		expect(byRule("age_mismatch")).toHaveLength(1);
		expect(byRule("age_mismatch")[0]?.expected).toContain("49");
		// 5. 禁用概念残留：仅命中第 9 行的「英美」，放行第 8 行 allowPattern，跳过 00-群聊收集 与 private
		const forbidden = byRule("forbidden_term");
		expect(forbidden).toHaveLength(1);
		expect(forbidden[0]).toMatchObject({
			relPath: "01-设定与国力实册/南京局势.md",
			line: 9,
			actual: "英美",
		});
		// 6. 历法换算矛盾：仅命中第 9 行 民国25年（1935年），放行 1936 正确行与非配对双年份行
		const calIssues = byRule("calendar_mismatch");
		expect(calIssues).toHaveLength(1);
		expect(calIssues[0]?.line).toBe(9);
		expect(calIssues[0]?.expected).toContain("1936");
		// 7. 现行设定 frontmatter 纪年与回合漂移
		expect(byRule("era_drift")).toHaveLength(2);
		// 8. 跨文件硬数值漂移：仅命中第 15 行表格 1500万元 vs 1200万元，放行第 12 行历史行
		const drift = byRule("cross_file_numeric_drift");
		expect(drift).toHaveLength(1);
		expect(drift[0]).toMatchObject({ line: 15, expected: "1200万元" });
		// 9. 已消亡实体在任残留：仅命中第 16 行「现任总长李元帅」，放行第 17 行「已故前任李元帅」
		const elim = byRule("eliminated_entity_reference");
		expect(elim).toHaveLength(1);
		expect(elim[0]?.line).toBe(16);
	});

	it("解析损坏的 world-state.json 时报 state_file_invalid 且不崩溃", async () => {
		const cwd = await makeTempCampaign();
		await writeFile(join(cwd, "world-state.json"), "{ invalid json", "utf8");
		const report = await lintWenyouWorld(cwd);
		expect(report.ok).toBe(false);
		expect(report.issues.some((i) => i.ruleId === "state_file_invalid")).toBe(true);
	});
});

describe("wenyou_world_state / wenyou_lint_world / wenyou_read_memory / wenyou_publish_briefing 扩展联动", () => {
	it("Agent 工具闭环：upsert -> read_memory 展示真相源 -> settle -> publish_briefing 附带非阻断体检提醒 -> lint_world 定位问题", async () => {
		const cwd = await makeTempCampaign();
		const service = new WenyouService();
		await service.initCampaign(cwd, { worldTitle: "扩展闭环测试", currentEra: "景平六年春" });

		const tools = new Map<string, ToolDefinition<any, any, any>>();
		const ext = makeWenyouExtension({ service, cwd });
		const fakePi = {
			registerTool: (tool: ToolDefinition<any, any, any>) => tools.set(tool.name, tool),
			on: () => () => {},
		} as unknown as ExtensionAPI;
		if (typeof ext === "function") await ext(fakePi);
		else await ext.factory(fakePi);

		const ctx = { cwd } as never;

		// 1. 建 world-state.json 并设禁词
		const upsertRes = await tools.get("wenyou_world_state")!.execute(
			"w1",
			{
				action: "upsert",
				calendar: { currentTurn: 6, currentEra: "景平六年春", baseYear: 6 },
				entities: [
					{
						id: "north-zhou",
						kind: "faction",
						name: "北周",
						metrics: {
							treasury: { value: 280000, label: "库存现银", unit: "两", min: 0 },
						},
					},
				],
				constraints: {
					forbiddenTerms: [{ term: "火枪营", reason: "当前时代尚未发明火器" }],
				},
			},
			undefined,
			undefined,
			ctx,
		);
		expect((upsertRes.content[0] as { text: string }).text).toContain("库存现银(treasury)=280000两");

		// 2. wenyou_read_memory 自动带出 world-state.json 真相源摘要
		const memRes = await tools
			.get("wenyou_read_memory")!
			.execute("w2", { detail: "index" }, undefined, undefined, ctx);
		const memText = (memRes.content[0] as { text: string }).text;
		expect(memText).toContain("结构化世界真相源（world-state.json）");
		expect(memText).toContain("280000两");

		// 3. 写入一篇含禁用概念与数值漂移的设定文档
		await writeFile(
			join(cwd, "01-设定与国力实册", "北周.md"),
			"# 北周\n北周库存现银二十万两，另设火枪营三千人。\n",
			"utf8",
		);

		// 4. settle 扣除 30000 两：自动记入 rolling-ledger.json，并附带体检提醒但不阻断
		const settleRes = await tools.get("wenyou_world_state")!.execute(
			"w3",
			{
				action: "settle",
				operations: [
					{ targetId: "north-zhou", metric: "treasury", op: "sub", amount: 30000, reason: "河防拨款" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		const settleText = (settleRes.content[0] as { text: string }).text;
		expect(settleText).toContain("280000 → 250000两（-30000）");
		expect(settleText).toContain("[世界观体检提醒]");

		// 5. publish_briefing 正常落盘且末尾附带非阻断体检提醒
		const briefRes = await tools.get("wenyou_publish_briefing")!.execute(
			"w4",
			{
				title: "景平六年春首报",
				turnLabel: "景平六年春",
				headline: "北周拨银三万两修堤",
				progressItems: [
					{ title: "修堤拨款", detail: "库存现银降至 25 万两", status: "settled", sourceRefs: [] },
				],
				diplomacySummary: "周边暂稳",
				intelChecks: [],
				strategicJudgment: "继续固守",
			},
			undefined,
			undefined,
			ctx,
		);
		expect((briefRes.content[0] as { text: string }).text).toContain("[世界观体检提醒]");

		// 6. 调用 wenyou_lint_world 精确列出两处问题
		const lintRes = await tools
			.get("wenyou_lint_world")!
			.execute("w5", { scope: "settings" }, undefined, undefined, ctx);
		const lintText = (lintRes.content[0] as { text: string }).text;
		expect(lintText).toContain("forbidden_term");
		expect(lintText).toContain("火枪营");
		expect(lintText).toContain("cross_file_numeric_drift");
		expect(lintText).toContain("250000两");

		// 验证磁盘 rolling-ledger.json JSON 结构可读
		const rawLedger = JSON.parse(
			await readFile(join(cwd, "02-局势简报与台账", "rolling-ledger.json"), "utf8"),
		);
		expect(rawLedger.entries.length).toBe(1);
		expect(rawLedger.entries[0].numericChanges[0].after).toBe(250000);
	});
});
