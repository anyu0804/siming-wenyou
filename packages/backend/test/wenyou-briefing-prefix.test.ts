import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestExternalMessages, loadEvidenceRecords } from "../src/wenyou/qq-ingest";
import { WenyouService } from "../src/wenyou/service";

describe("publishBriefing advances only the proven contiguous prefix", () => {
	let cwd: string;
	let service: WenyouService;

	beforeEach(async () => {
		cwd = await mkdtemp(join(tmpdir(), "wenyou-briefing-prefix-"));
		service = new WenyouService();
		await service.initCampaign(cwd);
		await ingestExternalMessages(
			cwd,
			Array.from({ length: 4 }, (_, i) => ({
				sourceId: `msg-${i + 1}`,
				groupId: "g1",
				groupName: "主群",
				sender: "史官",
				timestamp: `2026-11-${26 + i} 10:00:00`,
				text: `第 ${i + 1} 条消息`,
			})),
		);
	});

	afterEach(async () => {
		await rm(cwd, { recursive: true, force: true });
	});

	it("国策及局势书隐藏账号但保留人口、出处与原档", async () => {
		const senderId = "900012345";
		const id = "test-src-privacy";
		await ingestExternalMessages(cwd, [
			{
				sourceId: id,
				groupId: "g1",
				groupName: "测试群",
				sender: "史官",
				senderId,
				timestamp: "2026-11-30 10:00:00",
				text: `账号 ${senderId}`,
			},
		]);
		const content = `发言人 ${senderId}，另有 QQ ID：900012346；人口880000。出处 [${id}]`;
		const result = await service.publishBriefing({
			...briefing("局势书"),
			headline: content,
			coveredSourceIds: [id],
		});
		for (const path of [result.briefing.markdownPath, result.briefing.jsonPath]) {
			const exported = await readFile(join(cwd, path), "utf8");
			expect(exported).not.toMatch(/900012345|900012346/);
			expect(exported).toContain("人口880000");
			expect(exported).toContain(id);
		}
		const policy = await service.writePolicyDocx({ cwd, title: "测试国策", content, author: senderId });
		if (!policy.ok) throw new Error(policy.error);
		if (!policy.artifact) throw new Error("缺少国策文件");
		const exported = await readFile(join(cwd, policy.artifact.markdownPath), "utf8");
		expect(exported).not.toMatch(/900012345|900012346/);
		expect(exported).toContain("人口880000");
		const canon = await service.writeCanonMarkdown(cwd, "04-编年史与条约/测试编年.md", content);
		const chronicle = await readFile(join(cwd, canon), "utf8");
		expect(chronicle).not.toMatch(/900012345|900012346/);
		expect(chronicle).toContain(id);
		await expect(service.writeCanonMarkdown(cwd, canon, "覆盖旧稿")).rejects.toThrow();
		expect(await readFile(join(cwd, canon), "utf8")).toBe(chronicle);
		expect((await loadEvidenceRecords(cwd)).find((record) => record.sourceId === id)).toMatchObject({
			senderId,
			text: `账号 ${senderId}`,
		});
	});

	function briefing(title: string) {
		return {
			cwd,
			title,
			turnLabel: "T1",
			headline: title,
			progressItems: [],
			diplomacySummary: "",
			intelChecks: [],
			strategicJudgment: "",
			sessionId: "test-session",
		};
	}

	it("keeps older unseen messages pending after a date-filtered raw pull", async () => {
		const filtered = await service.pullQq(cwd, "g1", "test-session", {
			since: "2026-11-28",
			skipNtqq: true,
		});
		expect(filtered.unreportedMessages.map((m) => m.sourceId)).toEqual(["msg-3", "msg-4"]);
		service.recordExposedPullWindow(cwd, filtered.unreportedMessages, "test-session");
		const first = await service.publishBriefing(briefing("只看后两日"));
		expect(first.advancedGroups).toEqual([]);
		expect(first.remainingUnreportedCount).toBe(4);

		const second = await service.publishBriefing(briefing("没有新拉取也不能扫完整积压"));
		expect(second.remainingUnreportedCount).toBe(4);

		const full = await service.pullQq(cwd, "g1", "test-session", { skipNtqq: true });
		service.recordExposedPullWindow(cwd, full.unreportedMessages, "test-session");
		const caughtUp = await service.publishBriefing(briefing("按完整原文补报"));
		expect(caughtUp.briefing.coveredRanges).toEqual([
			{ groupId: "g1", fromSourceId: "msg-1", toSourceId: "msg-4", count: 4 },
		]);
		expect(caughtUp.remainingUnreportedCount).toBe(0);
	});

	it("stops at gaps in explicit coverage and citations, but honors an intentional advanceUpTo", async () => {
		const sparse = await service.publishBriefing({
			...briefing("覆盖首尾但中间留空"),
			coveredSourceIds: ["msg-1", "msg-4"],
			progressItems: [{ title: "复盘", detail: "间隙后的引用", status: "settled", sourceRefs: ["msg-3"] }],
		});
		expect(sparse.briefing.coveredRanges).toEqual([
			{ groupId: "g1", fromSourceId: "msg-1", toSourceId: "msg-1", count: 1 },
		]);
		expect(sparse.remainingUnreportedCount).toBe(3);

		const intentional = await service.publishBriefing({
			...briefing("明确确认至第三条"),
			advanceUpTo: [{ groupId: "g1", upToSourceId: "msg-3" }],
		});
		expect(intentional.briefing.coveredRanges).toEqual([
			{ groupId: "g1", fromSourceId: "msg-2", toSourceId: "msg-3", count: 2 },
		]);
		expect(intentional.remainingUnreportedCount).toBe(1);
	});

	it("preserves a malformed ledger and leaves sources unreported when a briefing would append it", async () => {
		const ledger = join(cwd, "02-局势简报与台账", "rolling-ledger.json");
		await writeFile(ledger, '{"entries":[', "utf8");
		await expect(
			service.publishBriefing({
				...briefing("带台账更新"),
				coveredSourceIds: ["msg-1"],
				ledgerUpdates: [{ category: "fact", summary: "测试条目" }],
			}),
		).rejects.toThrow("已保留原文件");
		expect(await readFile(ledger, "utf8")).toBe('{"entries":[');
		expect(
			(await service.pullQq(cwd, "g1", "test-session", { skipNtqq: true })).unreportedMessages,
		).toHaveLength(4);
		expect((await service.getOverview(cwd)).briefings).toEqual([]);
	});
});
