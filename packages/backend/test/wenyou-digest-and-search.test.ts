import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { EvidenceMessageRecord } from "@percho/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildChatDigest,
	estimateTokens,
	ingestExternalMessages,
	isNoiseMessage,
	WenyouService,
} from "../src/wenyou";

import { detectSenderRoles } from "../src/wenyou/chat-digest";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeRecord(overrides: Partial<EvidenceMessageRecord> & { sourceId: string; text: string }): EvidenceMessageRecord {
	return {
		groupId: "g-main",
		groupName: "河朔主群",
		sender: "普通玩家",
		timestamp: "2026-11-26 10:00:00",
		fingerprint: `fp-${overrides.sourceId}`,
		lineIndex: 0,
		...overrides,
	};
}

describe("文游史料预提纯漏斗、0 Token 全景搜索与防漏吞游标", () => {
	it("同日同群同主持分本：保留全部原文，仅本剧本进入模型与局势书", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "wenyou-script-scope-"));
		tempDirs.push(cwd);
		const service = new WenyouService();
		await service.initCampaign(cwd, { scenarioScope: { label: "龙墓", openingSourceId: "s2", closingSourceId: "s6", assignedSourceIds: ["s4"] } });
		const messages = [
			["s1", "【白港】开本。方舟船坞。"],
			["s2", "【龙墓】开本。艾欧委托。"],
			["s3", "【白港】裁定：只剩两艘船。"],
			["s4", "主持补充：委托前往旧墓。"],
			["s5", "无归属传闻：靠逃生舱穿越。"],
			["s6", "【龙墓】结本。获得一枚龙蛋。"],
			["s7", "【龙墓】另一本同名续开。"],
		].map(([sourceId,text], i) => ({
			sourceId: sourceId!, text: text!, groupId: "same-group", groupName: "测试主群", sender: "主持",
			timestamp: "2026-12-10 20:00:0" + i,
		}));
		const imported = await ingestExternalMessages(cwd, messages);
		expect(imported.totalEvidenceCount).toBe(7);
		const digest = await service.buildBootstrapDigest(cwd, {mode: "heavy"});
		expect(digest.rawMessageCount).toBe(3);
		expect(digest.digestText).toContain("一枚龙蛋");
		expect(digest.digestText).toContain("委托前往旧墓");
		expect(digest.digestText).not.toMatch(/白港|逃生舱|另一本同名/);
		expect((await service.lookupSource(cwd,"s2",20,true))?.messages.map((m) => m.sourceId)).toEqual(["s2","s4","s6"]);
		expect(await service.lookupSource(cwd,"s3",20,true)).toBeNull();
		expect((await service.lookupSource(cwd,"s3"))?.targetSourceId).toBe("s3");
		expect((await service.searchSourcesWithStats(cwd,{ keyword:"白港" }, true)).totalMatched).toBe(0);
		const brief = {cwd, title:"龙墓", turnLabel:"一期", headline:"获得龙蛋", progressItems:[],
			diplomacySummary:"", intelChecks:[], strategicJudgment:""};
		await expect(service.publishBriefing({...brief, coveredSourceIds:["s3"]})).rejects.toThrow("未写入局势书");
		await expect(service.publishBriefing({...brief})).rejects.toThrow("未写入局势书");
		expect(await service.listBriefings(cwd)).toHaveLength(0);
		const published = await service.publishBriefing({...brief, coveredSourceIds:["s2","s4","s6"]});
		expect(published.advancedGroups).toEqual(["same-group"]);
		expect(published.remainingUnreportedCount).toBe(0);
		expect(await service.listBriefings(cwd)).toHaveLength(1);
	});

	it("玩家反复写裁定标签也不能获得主持权重，跨年发言日期不是游戏纪年", () => {
		const records = [
			makeRecord({ sourceId: "p1", sender: "普通玩家甲", timestamp: "2024-12-31 23:58:00", text: "【裁定】玩家假设：蓝国下轮可以谈停战。" }),
			makeRecord({ sourceId: "p2", sender: "普通玩家甲", timestamp: "2025-01-01 00:01:00", text: "【裁定】玩家自拟结算，尚未提交主持。" }),
			makeRecord({ sourceId: "p3", sender: "普通玩家甲", timestamp: "2025-01-01 00:15:00", text: "哈哈哈" }),
			makeRecord({ sourceId: "h1", sender: "司历GM", timestamp: "2025-01-01 00:20:00", text: "本回合结算：两国停战案未通过。" }),
		];
		const { gmSenders } = detectSenderRoles(records);
		expect([...gmSenders]).toEqual(["司历GM"]);
		expect(isNoiseMessage(records[2]!, { gmSenders })).toBe(true);
		const digest = buildChatDigest(records).digestText;
		expect(digest).toContain("行首日期是 QQ 发言时间，不是游戏纪年");
		expect(digest).toContain("两国停战案未通过");
		expect(digest).not.toContain("哈哈哈");
	});

	it("isNoiseMessage 精准过滤水群与占位符，且严格保护数字单位、坐标、动作短词、骰娘、GM 与 180s 上下文回复", () => {
		// 1. 应判为水群/占位的黑名单
		const noiseSamples = [
			"[表情]",
			"[动画表情]",
			"[图片] abcdef123456.jpg",
			"[语音]",
			"[视频]",
			"[分享]",
			"。。。",
			"😂😂",
			"张三撤回了一条消息",
			"李四拍了拍王五",
			"新人加入了本群",
			"某人被管理员禁言10分钟",
			"666",
			"111",
			"草",
			"哈哈哈",
			"乐",
			"确实",
			"收到",
			"+1",
			"好耶",
			"吃瓜",
			"冒泡",
			"？",
			"?",
		];
		for (const sample of noiseSamples) {
			expect(isNoiseMessage(makeRecord({ sourceId: "n", text: sample })), `expected noise: ${sample}`).toBe(true);
		}

		// 2. 必须强制保留的文游语义短词/数据/骰检/正常含“撤回”军事文本
		const keepSamples = [
			"3000骑",
			"五万石",
			"15%",
			"B12",
			"e4",
			"同意",
			"拒绝",
			"宣战",
			"撤军",
			"停战",
			"结盟",
			"附议",
			"过",
			"接",
			"准",
			"驳回",
			"通过",
			"生效",
			"签约",
			".r 1d100",
			"d100=12",
			"大成功",
			"大失败",
			"侦察检定",
			"我军撤回清源城固守",
		];
		for (const sample of keepSamples) {
			expect(isNoiseMessage(makeRecord({ sourceId: "k", text: sample })), `expected keep: ${sample}`).toBe(false);
		}

		// 3. 疑似 GM / 骰娘发言即使很短也强制保留（纯媒体占位除外）
		expect(isNoiseMessage(makeRecord({ sourceId: "gm1", sender: "司历GM", text: "嗯" }))).toBe(false);
		expect(isNoiseMessage(makeRecord({ sourceId: "gm2", sender: "司历GM", text: "[动画表情]" }))).toBe(true);

		// 4. 紧跟问句或 >=80 字长文后 180s 内的短回复强制保留，超过 180s 后恢复过滤
		const qPrev = makeRecord({ sourceId: "q1", timestamp: "2026-11-26 10:00:00", text: "北周是否接受此停战条款？" });
		const replyWithin = makeRecord({ sourceId: "r1", timestamp: "2026-11-26 10:02:30", text: "收到" });
		const replyTooLate = makeRecord({ sourceId: "r2", timestamp: "2026-11-26 10:04:00", text: "收到" });
		expect(isNoiseMessage(replyWithin, { prevSameGroupRecord: qPrev })).toBe(false);
		expect(isNoiseMessage(replyTooLate, { prevSameGroupRecord: qPrev })).toBe(true);

		const longPrev = makeRecord({ sourceId: "l1", timestamp: "2026-11-26 11:00:00", text: "长".repeat(90) });
		const longReply = makeRecord({ sourceId: "r3", timestamp: "2026-11-26 11:01:00", text: "确实" });
		expect(isNoiseMessage(longReply, { prevSameGroupRecord: longPrev })).toBe(false);
	});

	it("buildChatDigest 合并同人 180s 续发、截断超长单条、按角色隔离内阁密群，并区分 light 与 heavy 模式", () => {
		const longRuling = `【裁定】${"甲".repeat(3600)}${"乙".repeat(900)}`;
		const records: EvidenceMessageRecord[] = [
			makeRecord({ sourceId: "m-1", groupId: "g-main", groupName: "河朔主群", sender: "燕王", timestamp: "2026-11-26 10:00:00", text: "第一段：北周整军三万" }),
			makeRecord({ sourceId: "m-2", groupId: "g-main", groupName: "河朔主群", sender: "燕王", timestamp: "2026-11-26 10:01:30", text: "第二段：补给粮草五万石" }),
			makeRecord({ sourceId: "m-3", groupId: "g-main", groupName: "河朔主群", sender: "燕王", timestamp: "2026-11-26 10:06:00", text: "超过180秒后的独立发言" }),
			makeRecord({ sourceId: "m-4", groupId: "g-main", groupName: "河朔主群", sender: "路人甲", timestamp: "2026-11-26 10:07:00", text: "哈哈哈" }),
			makeRecord({ sourceId: "m-5", groupId: "g-main", groupName: "河朔主群", sender: "路人甲", timestamp: "2026-11-26 10:07:10", text: "[动画表情]" }),
			makeRecord({ sourceId: "m-6", groupId: "g-main", groupName: "河朔主群", sender: "路人乙", timestamp: "2026-11-26 10:07:20", text: "复读口号" }),
			makeRecord({ sourceId: "m-7", groupId: "g-main", groupName: "河朔主群", sender: "路人丙", timestamp: "2026-11-26 10:07:25", text: "复读口号" }),
			makeRecord({ sourceId: "m-8", groupId: "g-main", groupName: "河朔主群", sender: "路人丁", timestamp: "2026-11-26 10:07:30", text: "复读口号" }),
			makeRecord({ sourceId: "m-9", groupId: "g-main", groupName: "河朔主群", sender: "司历GM", timestamp: "2026-11-26 10:10:00", text: longRuling }),
			makeRecord({ sourceId: "c-1", groupId: "g-cab", groupName: "北周内阁密群", sender: "谋士", timestamp: "2026-11-26 10:12:00", text: "未定案设想：夜袭广陵水寨" }),
		];
		const roles = new Map<string, "main" | "cabinet">([
			["g-main", "main"],
			["g-cab", "cabinet"],
		]);

		const light = buildChatDigest(records, { mode: "light", groupRoles: roles });
		expect(light.mode).toBe("light");
		expect(light.rawMessageCount).toBe(10);
		expect(light.digestText).toContain("[m-1] 2026-11-26 10:00:00 燕王: 第一段：北周整军三万\n第二段：补给粮草五万石 (+1条续发至 m-2)");
		expect(light.digestText).toContain("[m-3] 2026-11-26 10:06:00 燕王: 超过180秒后的独立发言");
		expect(light.digestText).not.toContain("哈哈哈");
		expect(light.digestText).not.toContain("[动画表情]");
		expect(light.digestText).not.toContain("[m-8]"); // 第 3 次连续复读被剔除
		expect(light.digestText).toContain("[长文已截断 · 完整原文请查 m-9]");
		expect(light.digestText).toContain("⚠️ 【内阁密群 · 未定案草案隔离区（未经主群GM落锤严禁写入正史）】");
		expect(light.digestText).toContain("[c-1]");
		expect(light.estimatedTokensDs).toBeGreaterThan(0);
		expect(light.estimatedTokensOai).toBeGreaterThan(light.estimatedTokensDs);

		const heavy = buildChatDigest(records, { mode: "heavy", groupRoles: roles });
		expect(heavy.mode).toBe("heavy");
		expect(heavy.digestText).toContain("哈哈哈"); // heavy 保留对话流
		expect(heavy.digestText).not.toContain("[动画表情]"); // heavy 仍剔除纯媒体占位符
		expect(heavy.digestText).not.toContain("[m-8]"); // heavy 剔除 >=3 次连续复读
		expect(heavy.digestText).toContain("⚠️ 【内阁密群 · 未定案草案隔离区（未经主群GM落锤严禁写入正史）】");

		// 紧凑预算下按信息密度筛选后必须恢复时间正序
		const denseRecords: EvidenceMessageRecord[] = [
			makeRecord({ sourceId: "t-1", timestamp: "2026-11-26 09:00:00", sender: "司历GM", text: "【裁定】第一回合清源城税率定为十税一，驻军三万。" }),
			...Array.from({ length: 40 }, (_, i) =>
				makeRecord({
					sourceId: `t-mid-${i}`,
					timestamp: `2026-11-26 10:${String(i).padStart(2, "0")}:00`,
					sender: `玩家${i}`,
					text: `普通寒暄讨论今天天气不错准备去看看地图第${i}轮情况`,
				}),
			),
			makeRecord({ sourceId: "t-last", timestamp: "2026-11-26 11:30:00", sender: "司历GM", text: "【公告】南楚正式宣战并调动战船二十二艘封锁临河渡。" }),
		];
		const tight = buildChatDigest(denseRecords, { mode: "light", maxChars: 900, groupRoles: roles });
		const idxFirst = tight.digestText.indexOf("[t-1]");
		const idxLast = tight.digestText.indexOf("[t-last]");
		expect(idxFirst).toBeGreaterThan(-1);
		expect(idxLast).toBeGreaterThan(idxFirst);

		const tok = estimateTokens("北周驻军3000骑");
		expect(tok.ds).toBeGreaterThan(0);
		expect(tok.oai).toBeGreaterThan(tok.ds);
	});

	it("工作区级 digestId 防漏吞游标：空包不推游标、并发补抓插入更早历史仅推进连续前缀、advanceUpTo 单调前进", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-digest-cursor-"));
		tempDirs.push(root);
		const service = new WenyouService();
		await service.initCampaign(root, { worldTitle: "游标与摘要测试", currentEra: "T1" });

		// 1. 纯水群范围 -> digestId=null 且给出 emptyReason，不落盘 digests.json
		await ingestExternalMessages(root, [
			{ sourceId: "n-1", groupId: "g1", groupName: "主群", role: "main", sender: "水友", timestamp: "2026-11-25 10:00:00", text: "[动画表情]" },
			{ sourceId: "n-2", groupId: "g1", groupName: "主群", role: "main", sender: "水友", timestamp: "2026-11-25 10:01:00", text: "哈哈哈" },
		]);
		const emptyDigest = await service.buildBootstrapDigest(root, { mode: "light", since: "2026-11-25", until: "2026-11-25" });
		expect(emptyDigest.digestId).toBeNull();
		expect(emptyDigest.emptyReason).toBeTruthy();
		expect(existsSync(join(root, ".wenyou", "digests.json"))).toBe(false);

		// 2. 注入 5 条正式消息并生成工作区级 digest（不依赖 sessionId）
		await ingestExternalMessages(root, [
			{ sourceId: "m-1", groupId: "g1", groupName: "主群", role: "main", sender: "司历GM", timestamp: "2026-11-26 10:00:00", text: "【裁定】第一条正式裁定" },
			{ sourceId: "m-2", groupId: "g1", groupName: "主群", role: "main", sender: "燕王", timestamp: "2026-11-26 10:05:00", text: "北周增兵3000骑至河阳" },
			{ sourceId: "m-3", groupId: "g1", groupName: "主群", role: "main", sender: "楚王", timestamp: "2026-11-26 10:10:00", text: "南楚回复外交通牒" },
			{ sourceId: "m-4", groupId: "g1", groupName: "主群", role: "main", sender: "西凉", timestamp: "2026-11-26 10:15:00", text: "西凉重申互市条约" },
			{ sourceId: "m-5", groupId: "g1", groupName: "主群", role: "main", sender: "司历GM", timestamp: "2026-11-26 10:20:00", text: "【公告】本回合进入结算阶段" },
		]);
		const preview = await service.previewDigest(root, { mode: "light" });
		expect(preview.rawMessageCount).toBe(7); // n-1, n-2 + m-1..m-5
		expect(preview.noiseFilteredCount).toBe(2);
		expect(preview.keptUnitCount).toBe(5);

		const digest = await service.buildBootstrapDigest(root, { mode: "light" });
		expect(digest.digestId).toMatch(/^dg-/);

		// 模拟并发补抓在 m-2 与 m-3 之间插入了一条更早时间戳的新历史消息 m-2b
		await ingestExternalMessages(root, [
			{ sourceId: "m-2b", groupId: "g1", groupName: "主群", role: "main", sender: "史官", timestamp: "2026-11-26 10:07:00", text: "【裁定】并发补抓到的关键密约条文" },
		]);

		// 使用另一个 sessionId 发布简报并传 digestId，同时 progressItems/intelChecks 显式引用间隙之后的 m-5：
		// 因 m-2b 插入区间内，必须严格封顶在连续已覆盖前缀 m-2，严禁让 sourceRefs=["m-5"] 绕过防漏吞保护吞掉 m-2b！
		const pub = await service.publishBriefing({
			cwd: root,
			title: "防漏吞校验简报",
			turnLabel: "T1",
			headline: "验证连续前缀推进不被 sourceRefs 绕过",
			progressItems: [
				{ title: "本回合结算", detail: "引用最新公告", status: "settled", sourceRefs: ["m-5"] },
			],
			diplomacySummary: "平稳",
			intelChecks: [
				{ claim: "结算公告", reliability: "gm_fact", verdict: "真实", sourceRefs: ["m-5"] },
			],
			strategicJudgment: "待复查并发补抓消息",
			digestId: digest.digestId!,
			sessionId: "different-session-id",
		});
		const ovAfter = await service.getOverview(root);
		expect(ovAfter.cursors[0]?.lastReportedSourceId).toBe("m-2");
		expect(ovAfter.unreportedCount).toBe(4); // m-2b, m-3, m-4, m-5 均未被吞掉
		expect(pub.briefing.coveredRanges?.[0]?.toSourceId).toBe("m-2");

		// High #3 回归 B：带 since 的局部摘要前若存在未汇报旧消息空洞（m-2b 在 10:07 未报），严禁越过空洞将游标硬推至 m-5！
		const rangedDigest = await service.buildBootstrapDigest(root, {
			mode: "light",
			since: "2026-11-26 10:10:00",
		});
		expect(rangedDigest.digestId).toMatch(/^dg-/);
		await service.publishBriefing({
			cwd: root,
			title: "局部时间窗摘要不越空洞",
			turnLabel: "T1",
			headline: "仅复盘 10:10 之后消息",
			progressItems: [{ title: "后续公告", detail: "引用 m-5", status: "settled", sourceRefs: ["m-5"] }],
			diplomacySummary: "平稳",
			intelChecks: [],
			strategicJudgment: "保留更早未报空洞",
			digestId: rangedDigest.digestId!,
		});
		const ovAfterRanged = await service.getOverview(root);
		expect(ovAfterRanged.cursors[0]?.lastReportedSourceId).toBe("m-2");
		expect(ovAfterRanged.unreportedCount).toBe(4);

		// 使用 advanceUpTo 显式推进至 m-5
		await service.publishBriefing({
			cwd: root,
			title: "显式区间推进简报",
			turnLabel: "T1",
			headline: "推进至 m-5",
			progressItems: [],
			diplomacySummary: "平稳",
			intelChecks: [],
			strategicJudgment: "已覆盖全量",
			advanceUpTo: [{ groupId: "g1", upToSourceId: "m-5" }],
		});
		const ovFinal = await service.getOverview(root);
		expect(ovFinal.cursors[0]?.lastReportedSourceId).toBe("m-5");
		expect(ovFinal.unreportedCount).toBe(0);

		// 连续生成 12 次 digest，.wenyou/digests.json 仅保留最近 10 条
		for (let i = 0; i < 12; i += 1) {
			await service.buildBootstrapDigest(root, { mode: "light" });
		}
		const savedDigests = JSON.parse(await readFile(join(root, ".wenyou", "digests.json"), "utf8")) as {
			digests: unknown[];
		};
		expect(savedDigests.digests.length).toBe(10);
	});

	it("0 Token 本地概况 getLocalStats（自动缓存与失效）及 globalSearch 四大源全景检索（含历史会话跳过 display=false）", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-local-search-"));
		tempDirs.push(root);
		const service = new WenyouService();
		await service.initCampaign(root, { worldTitle: "全景搜索世界", currentEra: "景平六年" });

		// 1. 放一份离线群聊文件到 00-群聊收集/，不调 pullQq 直接调 getLocalStats 也能 0 Token 自动入库并统计
		await writeFile(
			join(root, "00-群聊收集", "主群_group-main-500.txt"),
			[
				"2026-11-25 09:00:00 司历GM(10001)",
				"【裁定】北周清源城今春征收常平仓粮草八万石，并修筑济水北岸三座烽燧，南楚水师因春汛水浅滞留广陵港，河朔一线维持均势。",
				"",
				"2026-11-25 09:05:00 青铜龟骰娘(10002)",
				".r 1d100 河阳侦察检定 = 14/65 困难成功",
				"",
				"2026-11-25 09:06:00 水群路人(10003)",
				"哈哈哈",
				"",
				"2026-11-26 10:00:00 燕王(10004)",
				"河东官盐三万引已运抵西凉商道，确认续签济水互市盟约。",
			].join("\n"),
			"utf8",
		);

		const stats1 = await service.getLocalStats(root);
		expect(stats1.totalEvidenceCount).toBe(4);
		expect(stats1.meaningfulEvidenceCount).toBe(3);
		expect(stats1.groups).toHaveLength(1);
		expect(stats1.groups[0]?.earliestTimestamp).toBe("2026-11-25 09:00:00");
		expect(stats1.groups[0]?.latestTimestamp).toBe("2026-11-26 10:00:00");
		expect(stats1.topSpeakers.find((s) => s.sender === "司历GM")?.roleHint).toBe("gm_candidate");
		expect(stats1.topSpeakers.find((s) => s.sender === "青铜龟骰娘")?.roleHint).toBe("dice_candidate");
		expect(stats1.topBulletins.length).toBeGreaterThanOrEqual(1);
		expect(stats1.topBulletins[0]?.sender).toBe("司历GM");
		expect(existsSync(join(root, ".wenyou", "local-index.json"))).toBe(true);

		// 第二次命中缓存返回相同 updatedAt；写入新证据后自动失效刷新
		const statsCached = await service.getLocalStats(root);
		expect(statsCached.updatedAt).toBe(stats1.updatedAt);

		await ingestExternalMessages(root, [
			{
				sourceId: "qq-500-extra",
				groupId: "group-main-500",
				groupName: "主群",
				role: "main",
				sender: "西凉使节",
				timestamp: "2026-11-26 11:00:00",
				text: "西凉商队已验收入库官盐三万引。",
			},
		]);
		const statsRefreshed = await service.getLocalStats(root);
		expect(statsRefreshed.totalEvidenceCount).toBe(5);

		// 2. 准备简报、台账、设定文档、国策文档与模拟历史会话 jsonl
		await service.publishBriefing({
			cwd: root,
			title: "河东官盐与济水简报",
			turnLabel: "景平六年春",
			headline: "官盐三万引已稳固西凉盟约",
			progressItems: [{ title: "官盐交付", detail: "商道畅通", status: "settled", sourceRefs: ["qq-500-extra"] }],
			diplomacySummary: "西凉保持中立偏友。",
			intelChecks: [],
			strategicJudgment: "继续固守济水。",
			ledgerUpdates: [
				{ category: "treaty", faction: "西凉", summary: "河东官盐互市履约完成", sourceRefs: ["qq-500-extra"] },
			],
		});
		await writeFile(
			join(root, "01-设定与国力实册", "北周国力实册.md"),
			"---\ntitle: 北周国力实册\n---\n\n河东官盐岁入十万引，清源城常平仓储备八万石。",
			"utf8",
		);
		await service.writePolicyDocx({
			cwd: root,
			title: "河东官盐转运疏",
			actor: "北周",
			turnLabel: "景平六年春",
			content: "今春调拨河东官盐三万引驰援西凉互市，同时加强济水北岸烽燧巡防。",
		});

		const sessionDir = join(root, ".test-sessions");
		await mkdir(sessionDir, { recursive: true });
		const sessionFile = join(sessionDir, "sess-1.jsonl");
		await writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-11-26T08:00:00Z", cwd: root }),
				JSON.stringify({ type: "session_info", id: "e0", parentId: null, timestamp: "2026-11-26T08:00:01Z", name: "河东官盐复盘对话" }),
				JSON.stringify({
					type: "custom_message",
					id: "e1",
					parentId: "e0",
					timestamp: "2026-11-26T08:00:02Z",
					customType: "wenyou-workspace-status",
					content: "绝密隐藏令牌HIDDEN_INTERNAL_ONLY不应被搜到",
					display: false,
				}),
				JSON.stringify({
					type: "message",
					id: "e2",
					parentId: "e1",
					timestamp: "2026-11-26T08:01:00Z",
					message: { role: "user", content: "请帮我复核河东官盐与西凉互市的细节。", timestamp: Date.parse("2026-11-26T08:01:00Z") },
				}),
				JSON.stringify({
					type: "message",
					id: "e3",
					parentId: "e2",
					timestamp: "2026-11-26T08:01:20Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "根据群聊原文，河东官盐三万引已由西凉使节验收。" }],
						timestamp: Date.parse("2026-11-26T08:01:20Z"),
					},
				}),
			].join("\n"),
			"utf8",
		);
		const mockSessions: SessionInfo[] = [
			{
				id: "sess-1",
				path: sessionFile,
				cwd: root,
				name: "河东官盐复盘对话",
				created: new Date("2026-11-26T08:00:00Z"),
				modified: new Date("2026-11-26T08:01:20Z"),
				messageCount: 2,
				firstMessage: "请帮我复核河东官盐与西凉互市的细节。",
				allMessagesText: "",
			},
		];

		// 3. 全景搜索 "河东 官盐"（空格多词 AND 匹配）应一次性命中全部 6 类对象！
		const allRes = await service.globalSearch(root, {
			query: "河东 官盐",
			scope: "all",
			listSessions: async () => mockSessions,
		});
		const categories = new Set(allRes.hits.map((h) => h.category));
		expect(categories.has("evidence")).toBe(true);
		expect(categories.has("briefing")).toBe(true);
		expect(categories.has("ledger")).toBe(true);
		expect(categories.has("canon")).toBe(true);
		expect(categories.has("policy")).toBe(true);
		expect(categories.has("session")).toBe(true);

		const ledgerHit = allRes.hits.find((h) => h.category === "ledger");
		expect(ledgerHit?.sourceId).toBe("qq-500-extra");

		const sessionHit = allRes.hits.find((h) => h.category === "session");
		expect(sessionHit?.sessionId).toBe("sess-1");
		expect(sessionHit?.sessionFile).toBe(sessionFile);
		expect(sessionHit?.title).toBe("河东官盐复盘对话");

		// 4. 严禁检索 display === false 的内部隐藏注入消息、toolResult 大行、其他工作区碰撞会话与 private 子目录
		const hiddenSearch = await service.globalSearch(root, {
			query: "HIDDEN_INTERNAL_ONLY",
			scope: "sessions",
			listSessions: async () => mockSessions,
		});
		expect(hiddenSearch.totalMatched).toBe(0);
		expect(hiddenSearch.hits).toHaveLength(0);

		// High #4 安全与边界守卫：private/ 子目录与跨工作区碰撞会话、toolResult 行绝不被检出
		await mkdir(join(root, "01-设定与国力实册", "private"), { recursive: true });
		await writeFile(
			join(root, "01-设定与国力实册", "private", "gm-secret.md"),
			"# 裁判底牌\n\nSECRET_PRIVATE_CANON_TOKEN",
			"utf8",
		);
		const privateCanonRes = await service.globalSearch(root, {
			query: "SECRET_PRIVATE_CANON_TOKEN",
			scope: "canon_policy",
		});
		expect(privateCanonRes.totalMatched).toBe(0);

		const foreignSessionFile = join(sessionDir, "sess-foreign.jsonl");
		await writeFile(
			foreignSessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "sess-foreign", timestamp: "2026-11-26T09:00:00Z", cwd: `${root}-other` }),
				JSON.stringify({
					type: "message",
					id: "fe1",
					parentId: null,
					timestamp: "2026-11-26T09:01:00Z",
					message: { role: "user", content: "FOREIGN_WORKSPACE_ONLY_TOKEN" },
				}),
			].join("\n"),
			"utf8",
		);
		const toolResultSessionFile = join(sessionDir, "sess-tool.jsonl");
		await writeFile(
			toolResultSessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "sess-tool", timestamp: "2026-11-26T09:00:00Z", cwd: root }),
				JSON.stringify({
					type: "message",
					id: "te1",
					parentId: null,
					timestamp: "2026-11-26T09:01:00Z",
					message: { role: "toolResult", content: [{ type: "text", text: "TOOL_RESULT_NOISE_TOKEN" }] },
				}),
			].join("\n"),
			"utf8",
		);
		const extraMockSessions: SessionInfo[] = [
			...mockSessions,
			{
				id: "sess-foreign",
				path: foreignSessionFile,
				cwd: `${root}-other`,
				name: "他仓碰撞会话",
				created: new Date("2026-11-26T09:00:00Z"),
				modified: new Date("2026-11-26T09:01:00Z"),
				messageCount: 1,
				firstMessage: "FOREIGN_WORKSPACE_ONLY_TOKEN",
				allMessagesText: "",
			},
			{
				id: "sess-tool",
				path: toolResultSessionFile,
				cwd: root,
				name: "工具输出会话",
				created: new Date("2026-11-26T09:00:00Z"),
				modified: new Date("2026-11-26T09:01:00Z"),
				messageCount: 1,
				firstMessage: "",
				allMessagesText: "",
			},
		];
		const foreignSearch = await service.globalSearch(root, {
			query: "FOREIGN_WORKSPACE_ONLY_TOKEN",
			scope: "sessions",
			listSessions: async () => extraMockSessions,
		});
		expect(foreignSearch.totalMatched).toBe(0);
		const toolResultSearch = await service.globalSearch(root, {
			query: "TOOL_RESULT_NOISE_TOKEN",
			scope: "sessions",
			listSessions: async () => extraMockSessions,
		});
		expect(toolResultSearch.totalMatched).toBe(0);

		// 5. evidence 过滤水群（excludeNoise=true）排除 "哈哈哈"
		const withNoise = await service.globalSearch(root, { query: "哈哈哈", scope: "evidence", excludeNoise: false });
		expect(withNoise.totalMatched).toBe(1);
		const withoutNoise = await service.globalSearch(root, { query: "哈哈哈", scope: "evidence", excludeNoise: true });
		expect(withoutNoise.totalMatched).toBe(0);

		// 6. readLightweightStatusLine 不读取 evidence.jsonl，仅依赖 manifest + cursors + briefings 目录名且 <= 80 字
		await rm(join(root, ".wenyou", "evidence.jsonl"), { force: true });
		const lightLine = await service.readLightweightStatusLine(root);
		expect(lightLine).toBeTruthy();
		expect(lightLine!.length).toBeLessThanOrEqual(80);
		expect(lightLine).not.toContain("\n");
		expect(lightLine).toContain("全景搜索世界");
		expect(lightLine).toContain("briefing-001");
	});
});
