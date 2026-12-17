import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	PendingRulingItem,
	RollingLedgerEntry,
	SituationBriefing,
	WenyouCanvasEvent,
} from "@percho/shared";
import { afterEach, describe, expect, it } from "vitest";
import { WenyouService } from "../src/wenyou/service";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeBriefing(
	id: string,
	createdAt: string,
	partial: Partial<SituationBriefing> = {},
): SituationBriefing {
	return {
		id,
		title: `${id} 局势书`,
		turnLabel: "景平六年春",
		createdAt,
		headline: "核心结论",
		progressItems: [],
		diplomacySummary: "",
		intelChecks: [],
		strategicJudgment: "",
		coveredSourceIds: [],
		markdownPath: "",
		jsonPath: `02-局势简报与台账/briefings/${id}.json`,
		...partial,
	};
}

async function setupCampaign(events: WenyouCanvasEvent[]): Promise<{ root: string; service: WenyouService }> {
	const root = await mkdtemp(join(tmpdir(), "wenyou-pending-"));
	tempDirs.push(root);
	const service = new WenyouService((ev) => events.push(ev));
	await service.initCampaign(root, { worldTitle: "待裁定测试战役", currentEra: "景平六年春" });
	return { root, service };
}

async function writeBriefingFile(root: string, briefing: SituationBriefing): Promise<void> {
	const dir = join(root, "02-局势简报与台账", "briefings");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, `${briefing.id}.json`), `${JSON.stringify(briefing, null, 2)}\n`, "utf8");
}

async function writeLedgerFile(root: string, entries: RollingLedgerEntry[]): Promise<void> {
	await writeFile(
		join(root, "02-局势简报与台账", "rolling-ledger.json"),
		`${JSON.stringify({ version: 1, entries }, null, 2)}\n`,
		"utf8",
	);
}

describe("待裁定信箱：自动聚合、手动登记与裁定覆盖", () => {
	it("getOverview 自动聚合局势书 pending_roll/blocked/未定案草案与台账未定案草案，稳定 ID 与排序正确", async () => {
		const events: WenyouCanvasEvent[] = [];
		const { root, service } = await setupCampaign(events);
		await writeBriefingFile(
			root,
			makeBriefing("briefing-001", "2026-11-01T10:00:00.000Z", {
				progressItems: [
					{ title: "已定案节点", detail: "无需裁定", status: "settled", sourceRefs: [] },
					{
						title: "南岸攻势侦察检定",
						detail: "等待掷骰 1d100",
						status: "pending_roll",
						sourceRefs: ["dice-r1"],
					},
					{ title: "粮道被劫", detail: "补给线受阻待确认", status: "blocked", sourceRefs: ["main-a1b2c3d4"] },
				],
				intelChecks: [
					{ claim: "敌方增兵二十万", reliability: "gm_fact", verdict: "已核实", sourceRefs: [] },
					{
						claim: "南楚密使到访",
						reliability: "unconfirmed_draft",
						verdict: "仅小群转述",
						sourceRefs: ["spy-99a8b7c6"],
					},
				],
			}),
		);
		await writeBriefingFile(
			root,
			makeBriefing("briefing-002", "2026-11-05T10:00:00.000Z", {
				intelChecks: [
					{
						claim: "西凉有意结盟",
						reliability: "unconfirmed_draft",
						verdict: "待查证",
						sourceRefs: ["qq-10001-42"],
					},
				],
			}),
		);
		await writeLedgerFile(root, [
			{
				id: "ledger-aaa11111",
				category: "unconfirmed_draft",
				tag: "[未定案草案]",
				faction: "北周",
				summary: "[未定案草案] 夜袭南岸方案尚在内阁争论",
				updatedAt: "2026-11-03T08:00:00.000Z",
				sourceRefs: ["main-a1b2c3d4"],
			},
			{
				id: "ledger-fact222",
				category: "fact",
				tag: "[fact]",
				summary: "既定事实不应进入待裁定",
				updatedAt: "2026-11-04T08:00:00.000Z",
				sourceRefs: [],
			},
		]);

		const overview = await service.getOverview(root);
		const rulings = overview.pendingRulings ?? [];
		const byId = new Map(rulings.map((r) => [r.id, r]));

		expect(rulings).toHaveLength(5);
		expect(byId.get("briefing-progress:briefing-001:1")).toMatchObject({
			origin: "briefing_progress",
			originLabel: "待掷骰",
			title: "南岸攻势侦察检定",
			status: "pending",
		});
		expect(byId.get("briefing-progress:briefing-001:2")).toMatchObject({
			origin: "briefing_progress",
			originLabel: "受阻",
			title: "粮道被劫",
			status: "pending",
		});
		expect(byId.get("briefing-intel:briefing-001:1")).toMatchObject({
			origin: "briefing_intel",
			originLabel: "未定案草案",
			title: "南楚密使到访",
			status: "pending",
		});
		expect(byId.get("briefing-intel:briefing-002:0")).toMatchObject({
			origin: "briefing_intel",
			originLabel: "未定案草案",
			title: "西凉有意结盟",
			status: "pending",
		});
		expect(byId.get("ledger:ledger-aaa11111")).toMatchObject({
			origin: "ledger_draft",
			originLabel: "台账草案",
			title: "夜袭南岸方案尚在内阁争论",
			detail: "[未定案草案] 夜袭南岸方案尚在内阁争论",
			faction: "北周",
			status: "pending",
		});
		expect(byId.has("ledger:ledger-fact222")).toBe(false);
		expect(byId.has("briefing-progress:briefing-001:0")).toBe(false);

		// 全部 pending：同状态按 createdAt 降序（台账 11-03 晚于简报 001 的 11-01，早于简报 002 的 11-05）
		expect(rulings.every((r) => r.status === "pending")).toBe(true);
		expect(rulings.map((r) => r.id).slice(0, 3)).toEqual([
			"briefing-intel:briefing-002:0",
			"ledger:ledger-aaa11111",
			"briefing-intel:briefing-001:1",
		]);
	});

	it("addPendingRuling 落盘 pending-rulings.json 并在 getOverview 中出现；空标题拒绝、出处去重", async () => {
		const events: WenyouCanvasEvent[] = [];
		const { root, service } = await setupCampaign(events);

		await expect(service.addPendingRuling(root, { title: "   " })).rejects.toThrow("待裁定事项标题不能为空");

		const created = await service.addPendingRuling(root, {
			title: "  河西骑兵是否叛逃  ",
			detail: "两群说法不一致",
			faction: "北周",
			turnLabel: "景平六年夏",
			sourceRefs: ["main-a1b2c3d4", "[main-a1b2c3d4]", "spy-99a8b7c6"],
		});
		expect(created).toMatchObject({
			origin: "manual",
			originLabel: "手动登记",
			title: "河西骑兵是否叛逃",
			detail: "两群说法不一致",
			faction: "北周",
			status: "pending",
		});
		expect(created.id).toMatch(/^manual:[0-9a-f-]{12}$/);
		expect(created.sourceRefs).toEqual(["main-a1b2c3d4", "spy-99a8b7c6"]);

		const storePath = join(root, "02-局势简报与台账", "pending-rulings.json");
		expect(existsSync(storePath)).toBe(true);
		const store = JSON.parse(await readFile(storePath, "utf8"));
		expect(store.version).toBe(1);
		expect(store.manualItems).toHaveLength(1);
		expect(store.manualItems[0]).toMatchObject({ id: created.id, title: "河西骑兵是否叛逃" });
		expect(events.some((e) => e.kind === "workspace_changed" && e.reason === "pending_ruling_added")).toBe(
			true,
		);

		const overview = await service.getOverview(root);
		expect((overview.pendingRulings ?? []).some((r) => r.id === created.id && r.origin === "manual")).toBe(
			true,
		);
	});

	it("updatePendingRuling 标为已裁定（带备注）、忽略、恢复待裁定；重启重读一致且不改写原始局势书与台账", async () => {
		const events: WenyouCanvasEvent[] = [];
		const { root, service } = await setupCampaign(events);
		const briefingJsonPath = join(root, "02-局势简报与台账", "briefings", "briefing-001.json");
		const ledgerPath = join(root, "02-局势简报与台账", "rolling-ledger.json");
		await writeBriefingFile(
			root,
			makeBriefing("briefing-001", "2026-11-01T10:00:00.000Z", {
				progressItems: [
					{ title: "南岸攻势侦察检定", detail: "等待掷骰", status: "pending_roll", sourceRefs: ["dice-r1"] },
				],
				intelChecks: [],
			}),
		);
		await writeLedgerFile(root, []);
		const briefingBefore = await readFile(briefingJsonPath, "utf8");
		const ledgerBefore = await readFile(ledgerPath, "utf8");
		const rollId = "briefing-progress:briefing-001:0";

		// 标为已裁定（带备注）
		const afterResolve = await service.updatePendingRuling(root, {
			id: rollId,
			status: "resolved",
			note: "已掷骰 18/65 成功",
		});
		const resolved = afterResolve.find((r) => r.id === rollId);
		expect(resolved?.status).toBe("resolved");
		expect(resolved?.resolutionNote).toBe("已掷骰 18/65 成功");
		expect(resolved?.resolvedAt).toBeTruthy();

		// 手动登记一条并忽略
		const created = await service.addPendingRuling(root, { title: "西凉密约真伪" });
		const afterDismiss = await service.updatePendingRuling(root, {
			id: created.id,
			status: "dismissed",
		});
		expect(afterDismiss.find((r) => r.id === created.id)).toMatchObject({ status: "dismissed" });

		// 全部处理完毕后无 pending 残留；已处理条目按 createdAt 降序排列
		const statuses = afterDismiss.map((r) => r.status);
		expect(new Set(statuses)).toEqual(new Set(["resolved", "dismissed"]));
		expect(statuses).not.toContain("pending");

		// 恢复待裁定
		const afterRestore = await service.updatePendingRuling(root, { id: rollId, status: "pending" });
		const restored = afterRestore.find((r) => r.id === rollId);
		expect(restored).toMatchObject({ status: "pending" });
		expect(restored?.resolutionNote).toBeUndefined();
		expect(restored?.resolvedAt).toBeUndefined();

		const manualRestored = await service.updatePendingRuling(root, {
			id: created.id,
			status: "pending",
		});
		expect(manualRestored.find((r) => r.id === created.id)?.status).toBe("pending");
		expect(events.some((e) => e.kind === "workspace_changed" && e.reason === "pending_ruling_updated")).toBe(
			true,
		);

		// 重启（新服务实例）重读：状态一致
		const rebooted = new WenyouService();
		const overviewReboot = await rebooted.getOverview(root);
		const rulings = overviewReboot.pendingRulings ?? [];
		expect(rulings).toHaveLength(2);
		expect(rulings.every((r) => r.status === "pending")).toBe(true);
		expect(rulings.map((r) => r.id).sort()).toEqual([created.id, rollId].sort());

		// 原始局势书与 rolling-ledger.json 逐字节未变
		expect(await readFile(briefingJsonPath, "utf8")).toBe(briefingBefore);
		expect(await readFile(ledgerPath, "utf8")).toBe(ledgerBefore);
	});

	it("损坏的 pending-rulings.json 安全回退为空结构，不阻断 getOverview", async () => {
		const events: WenyouCanvasEvent[] = [];
		const { root, service } = await setupCampaign(events);
		await writeFile(
			join(root, "02-局势简报与台账", "pending-rulings.json"),
			'{"version":1,"manualItems":[broken',
			"utf8",
		);
		const overview = await service.getOverview(root);
		expect(overview.pendingRulings).toEqual([] as PendingRulingItem[]);
		const created = await service.addPendingRuling(root, { title: "损坏后重新登记" });
		expect(created.status).toBe("pending");
	});
});
