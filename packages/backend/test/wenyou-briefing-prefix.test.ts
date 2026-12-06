import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestExternalMessages } from "../src/wenyou/qq-ingest";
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
