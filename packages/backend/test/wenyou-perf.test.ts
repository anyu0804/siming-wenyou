import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { WENYOU_ACTIVE_SANDBOX_FILE } from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";
import { buildBurgGrid } from "../src/wenyou/burg-grid";
import * as digest from "../src/wenyou/chat-digest";
import { evidenceSnapshot } from "../src/wenyou/evidence-store";
import { listMapSnapshots, saveMapSnapshot } from "../src/wenyou/map-state";
import {
	evidenceJsonlPath,
	ingestExternalMessages,
	loadCursors,
	loadEvidenceRecords,
	lookupSourceContext,
	pullQqGroupsIncremental,
	saveCursors,
	saveEvidenceRecords,
	searchEvidenceWithStats,
} from "../src/wenyou/qq-ingest";
import { WenyouService } from "../src/wenyou/service";
import * as vault from "../src/wenyou/vault-paths";

const io = vi.hoisted(() => ({
	afterRead: undefined as undefined | (() => Promise<void>),
	cursorWrites: 0,
	exportReads: 0,
	sessionReads: 0,
	sessionOpens: 0,
	yields: 0,
	archiveRewrites: 0,
	appended: [] as string[],
}));
const reads = vi.hoisted(() => ({ evidence: 0, briefing: 0, cursors: 0, map: 0 }));
vi.mock("node:timers/promises", async (importOriginal) => {
	const timers = await importOriginal<typeof import("node:timers/promises")>();
	return {
		...timers,
		setImmediate: (...args: Parameters<typeof timers.setImmediate>) => {
			io.yields++;
			return timers.setImmediate(...args);
		},
	};
});
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...fs,
		open: async (...args: Parameters<typeof fs.open>) => {
			if (String(args[0]).includes("session-fixture-")) io.sessionOpens++;
			return fs.open(...args);
		},
		appendFile: async (...args: Parameters<typeof fs.appendFile>) => {
			if (String(args[0]).endsWith("evidence.jsonl")) io.appended.push(String(args[1]));
			await fs.appendFile(...args);
		},
		rename: async (...args: Parameters<typeof fs.rename>) => {
			if (String(args[1]).endsWith("evidence.jsonl")) io.archiveRewrites++;
			if (String(args[1]).endsWith("cursors.json")) io.cursorWrites++;
			await fs.rename(...args);
		},
		readFile: async (...args: Parameters<typeof fs.readFile>) => {
			const file = String(args[0]);
			if (file.includes("00-群聊收集")) io.exportReads++;
			if (file.includes("session-fixture-")) io.sessionReads++;
			if (file.endsWith("evidence.jsonl")) reads.evidence++;
			if (file.endsWith("cursors.json")) reads.cursors++;
			if (file.endsWith("briefing.json")) reads.briefing++;
			if (file.endsWith("grid.json")) reads.map++;
			const result = await fs.readFile(...args);
			if (file.endsWith("evidence.jsonl") && io.afterRead) {
				const hook = io.afterRead;
				io.afterRead = undefined;
				await hook();
			}
			return result;
		},
	};
});

const dirs: string[] = [];
async function workspace() {
	const cwd = await mkdtemp(join(import.meta.dirname, ".wenyou-perf-"));
	dirs.push(cwd);
	await new WenyouService().initCampaign(cwd);
	return cwd;
}

afterEach(async () => {
	io.afterRead = undefined;
	vi.restoreAllMocks();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function record(i: number) {
	return {
		sourceId: `msg-${i}`,
		groupId: `group-${i % 4}`,
		groupName: `群组${i % 4}`,
		sender: `成员${i % 31}`,
		timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
		text: `【公告】北港粮仓第${i}批补给已运抵，请核对入库数量。`,
		fingerprint: `fp-${i}`,
		lineIndex: i,
	};
}

function sessionLine(text: string, timestamp: number) {
	return JSON.stringify({
		type: "message",
		message: { role: "user", content: [{ type: "text", text }], timestamp },
	});
}

it("reuses 50 actual JSONL sessions, yields on cold parse and invalidates only one edit", async () => {
	const cwd = await workspace();
	const service = new WenyouService();
	const dir = join(cwd, "sessions");
	await mkdir(dir);
	const manager = SessionManager.create(cwd, dir);
	vi.spyOn(SessionManager, "create").mockReturnValue(manager);
	const epoch = Date.UTC(2026, 0, 1);
	const paths = Array.from({ length: 50 }, (_, index) => join(dir, `session-fixture-${index}.jsonl`));
	await Promise.all(
		paths.map((path, index) => {
			const time = epoch + index * 100_000;
			const lines = [
				JSON.stringify({ type: "session", version: 3, cwd, id: `case-${index}`, timestamp: new Date(time) }),
				JSON.stringify({ type: "session_info", name: `议事记录 ${index}` }),
				...Array.from({ length: 400 }, (_, row) =>
					sessionLine(row ? `北港第 ${row} 批抵达` : "Cargo", time + row),
				),
			];
			return writeFile(path, lines.join("\n"));
		}),
	);
	const search = (query: string) => service.globalSearch(cwd, { scope: "sessions", query });
	const initial = io.sessionReads;
	const yieldsBefore = io.yields;
	let last = performance.now();
	let maxLag = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		maxLag = Math.max(maxLag, now - last);
		last = now;
	}, 2);
	const cold = await search("cargo 北港").finally(() => clearInterval(timer));
	expect(cold.totalMatched).toBe(50);
	expect(io.yields - yieldsBefore).toBeGreaterThanOrEqual(50);
	expect(cold.hits.map((hit) => hit.sessionId)).toEqual(paths.map((_, index) => `case-${49 - index}`));
	expect(io.sessionReads - initial).toBe(50);
	const parse = vi.spyOn(JSON, "parse");
	const start = performance.now();
	const warm = await search("北港 399");
	const elapsed = performance.now() - start;
	const parsedLines = parse.mock.calls.filter(([raw]) => raw.includes('"type":"message"'));
	parse.mockRestore();
	expect(warm.totalMatched).toBe(50);
	expect(parsedLines).toHaveLength(0);
	expect(io.sessionReads - initial).toBe(50);
	console.log(`50 sessions warm=${elapsed.toFixed(2)}ms cold max interval=${maxLag.toFixed(2)}ms`);
	await writeFile(paths[0]!, `\n${sessionLine("专属更新", epoch + 9_000_000)}`, { flag: "a" });
	expect((await search("专属更新")).hits.map((hit) => hit.sessionId)).toEqual(["case-0"]);
	expect(io.sessionReads - initial).toBe(51);
}, 30_000);

it("bounds oversized session tails and supersedes only older searches in the same workspace", async () => {
	const cwd = await workspace();
	const service = new WenyouService();
	const path = join(cwd, "session-fixture-large.jsonl");
	const modified = new Date();
	const sessions = [
		{
			path,
			id: "large",
			cwd,
			created: modified,
			modified,
			messageCount: 2,
			firstMessage: "",
			allMessagesText: "",
		},
	];
	await writeFile(
		path,
		[sessionLine("旧记录", 1), " ".repeat(8 * 1024 * 1024), sessionLine("尾部", 2)].join("\n"),
	);
	const initial = io.sessionOpens;
	const readsBefore = io.sessionReads;
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const stale = service.globalSearch(cwd, {
		query: "尾部",
		scope: "sessions",
		listSessions: async () => {
			await wait;
			return sessions;
		},
	});
	await service.globalSearch(cwd, { query: "最新", scope: "sessions", listSessions: async () => [] });
	release();
	expect((await stale).hits).toEqual([]);
	expect(io.sessionOpens).toBe(initial);
	const search = (query: string) =>
		service.globalSearch(cwd, { query, scope: "sessions", listSessions: async () => sessions });
	expect((await search("尾部")).totalMatched).toBe(1);
	expect((await search("旧记录")).totalMatched).toBe(0);
	expect(io.sessionOpens - initial).toBe(1);
	expect(io.sessionReads).toBe(readsBefore);
});

it("skips ten unchanged exports and appends one line without a rewrite or cold snapshot", async () => {
	const cwd = await workspace();
	const paths = Array.from({ length: 10 }, (_, index) => join(cwd, "00-群聊收集", `batch-${index}.json`));
	for (const [index, path] of paths.entries()) {
		await writeFile(
			path,
			JSON.stringify(Array.from({ length: 5000 }, (_, row) => record(5000 * index + row))),
		);
	}
	const pull = () => pullQqGroupsIncremental(cwd, undefined, false);
	const first = await pull();
	expect(first.newlyIngested).toBe(50_000);
	const before = await evidenceSnapshot(cwd);
	const exportsBefore = io.exportReads;
	const rewrites = io.archiveRewrites;
	const archiveReads = reads.evidence;
	const appends = io.appended.length;
	const start = performance.now();
	const unchanged = await pull();
	const idleMs = performance.now() - start;
	expect(unchanged.cursors).toEqual(first.cursors);
	expect(unchanged.skippedDuplicates).toBe(50_000);
	expect(io.exportReads).toBe(exportsBefore);
	const appendStart = performance.now();
	await ingestExternalMessages(cwd, [record(50_000)]);
	const after = await evidenceSnapshot(cwd);
	console.log(
		`50k idle=${idleMs.toFixed(2)}ms append+read=${(performance.now() - appendStart).toFixed(2)}ms`,
	);
	expect(before.records).toHaveLength(50_000);
	expect(before.byGroup.get("group-0")).toHaveLength(12_500);
	expect(after.bySourceId.get("msg-50000")).toBe(after.byGroup.get("group-0")?.at(-1));
	expect(after.groupPosition[50_000]).toBe(12_500);
	expect(Object.isFrozen(after.records[50_000])).toBe(true);
	await writeFile(paths[0]!, JSON.stringify([record(0), record(50_001)]));
	const changed = await pull();
	expect(changed.totalEvidenceCount).toBe(50_002);
	expect((await evidenceSnapshot(cwd)).records.at(-1)?.sourceId).toBe("msg-50001");
	expect(io.exportReads - exportsBefore).toBe(1);
	expect(io.archiveRewrites).toBe(rewrites);
	expect(io.appended.slice(appends).map((line) => JSON.parse(line).sourceId)).toEqual([
		"msg-50000",
		"msg-50001",
	]);
	expect(reads.evidence).toBe(archiveReads);
}, 60_000);

it("does not advance partial multi-group marks and rescans on archive replacement or deletion", async () => {
	const cwd = await workspace();
	const file = evidenceJsonlPath(cwd);
	const source = join(cwd, "00-群聊收集", "groups.jsonl");
	await writeFile(source, [record(0), record(1)].map((row) => JSON.stringify(row)).join("\n"));
	expect((await pullQqGroupsIncremental(cwd, "group-0")).totalEvidenceCount).toBe(1);
	expect((await pullQqGroupsIncremental(cwd)).newlyIngested).toBe(1);
	const initial = io.exportReads;
	const filtered = await pullQqGroupsIncremental(cwd, "group-1");
	expect(filtered.skippedDuplicates).toBe(1);
	expect(filtered.unreportedMessages.map((item) => item.sourceId)).toEqual(["msg-1"]);
	expect(io.exportReads).toBe(initial);
	await writeFile(file, JSON.stringify(record(0)));
	expect((await pullQqGroupsIncremental(cwd)).newlyIngested).toBe(1);
	expect(
		(await readFile(file, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).sourceId),
	).toEqual(["msg-0", "msg-1"]);
	await rm(file);
	expect((await pullQqGroupsIncremental(cwd)).newlyIngested).toBe(2);
	expect(io.exportReads - initial).toBe(2);
});

it("20,000 records + 150 documents reuse the same full parses across APIs", async () => {
	const cwd = await workspace();
	const service = new WenyouService();
	await service.upsertWorldState(cwd, {
		calendar: { baseYear: 1936 },
		entities: Array.from({ length: 20 }, (_, i) => ({
			id: `port-${i}`,
			name: `港口${i}号`,
			aliases: [`粮仓${i}号`],
			kind: "faction" as const,
			metrics: { grain: { value: 50, label: "存粮", unit: "石" } },
		})),
	});
	await saveEvidenceRecords(
		cwd,
		Array.from({ length: 20_000 }, (_, i) => record(i)),
	);
	const briefings = join(cwd, "02-局势简报与台账", "briefings");
	await mkdir(briefings, { recursive: true });
	await writeFile(join(briefings, "briefing.json"), JSON.stringify({ id: "b", headline: "北港" }));
	const roots = ["01-设定与国力实册", "03-国策与文书", "04-编年史与条约"];
	for (let i = 0; i < 150; i++) {
		const name = `港口${i % 20}号`;
		const body = `---\ntitle: ${name}\n---\n# 北港\n${(`${name} 民国25年（1936年），存粮50石。\n`).repeat(8)}`;
		await writeFile(join(cwd, roots[i % roots.length]!, `doc-${i}.md`), body);
	}

	const markdown = vi.spyOn(vault, "parseMarkdownWithFrontmatter");
	const build = vi.spyOn(digest, "buildChatDigest");
	// Keep the digest TTL independent of scheduler load. Timings use performance.now().
	vi.spyOn(Date, "now").mockReturnValue(Date.now());
	const initial = { ...reads };
	const ids = new Set<string>();
	const cases = {
		lookupSource: async () => {
			const hit = await service.lookupSource(cwd, "msg-10000", 2);
			expect(hit?.messages.map((r) => r.lineIndex)).toEqual([9992, 9996, 10000, 10004, 10008]);
		},
		getOverview: async () => {
			const view = await service.getOverview(cwd);
			expect([
				view.totalEvidenceCount,
				view.canonDocs.length,
				view.policies.length,
				view.briefings.length,
			]).toEqual([20000, 100, 50, 1]);
		},
		globalSearch: async () => {
			const found = await service.globalSearch(cwd, {
				query: "北港",
				limit: 60,
				listSessions: async () => [],
			});
			expect(found.totalMatched).toBe(20151);
			expect(found.hits).toHaveLength(60);
			expect(found.hits[0]?.category).toBe("briefing");
			expect(found.hits[21]?.sourceId).toBe("msg-19999");
		},
		previewThenBuild: async () => {
			const preview = await service.previewDigest(cwd);
			const result = await service.buildBootstrapDigest(cwd);
			expect(result.rawMessageCount).toBe(20000);
			expect(result.groupWatermarks).toEqual(preview.groupWatermarks);
			expect(result.digestId).toBeTruthy();
			expect(ids.has(result.digestId!)).toBe(false);
			ids.add(result.digestId!);
		},
		lintWorld: async () => {
			const report = await service.lintWorld(cwd);
			expect(report.scannedFiles).toBe(151);
			expect(report.issues).toEqual([]);
		},
	};
	for (const run of Object.values(cases)) await run();
	for (const [operation, run] of Object.entries(cases)) {
		const samples: number[] = [];
		for (let i = 0; i < 20; i++) {
			const start = performance.now();
			await run();
			samples.push(performance.now() - start);
		}
		samples.sort((a, b) => a - b);
		console.log(`${operation} p50=${samples[9]!.toFixed(2)}ms p95=${samples[18]!.toFixed(2)}ms`);
	}
	const counts = {
		evidenceReads: reads.evidence - initial.evidence,
		briefingReads: reads.briefing - initial.briefing,
		cursorReads: reads.cursors - initial.cursors,
		markdownParses: markdown.mock.calls.length,
		digestBuilds: build.mock.calls.length,
	};
	console.log(counts);
	expect(counts).toEqual({
		evidenceReads: 1,
		briefingReads: 1,
		cursorReads: 63,
		markdownParses: 150,
		digestBuilds: 1,
	});
	const stored = JSON.parse(await readFile(join(cwd, ".wenyou", "digests.json"), "utf8")).digests;
	expect(stored.map((d: { digestId: string }) => d.digestId)).toEqual([...ids].slice(-10));
	expect(stored.at(-1).groups[0].rawSourceIds).toHaveLength(5000);
}, 120_000);

it("shares one real workspace flight, isolates copies and detects restored-mtime edits and recreation", async () => {
	const cwd = await workspace();
	const file = evidenceJsonlPath(cwd);
	const stamp = new Date("2024-03-01T12:00:00Z");
	const rows = Array.from({ length: 31 }, (_, i) => record(i));
	rows[15]!.text = "center-A";
	await saveEvidenceRecords(cwd, rows);
	await utimes(file, stamp, stamp);
	const before = reads.evidence;
	const snapshots = await Promise.all(
		Array.from({ length: 12 }, (_, i) => evidenceSnapshot(i % 2 ? cwd : join(cwd, ".wenyou", ".."))),
	);
	expect(reads.evidence - before).toBe(1);
	expect(snapshots.every((v) => v === snapshots[0])).toBe(true);
	const copies = await loadEvidenceRecords(cwd);
	copies[15]!.text = "changed";
	const hit = await lookupSourceContext(cwd, "msg-15", 0);
	expect(hit?.messages[0]?.text).toBe("center-A");
	hit!.messages[0]!.text = "changed";
	const result = await searchEvidenceWithStats(cwd, { keyword: "center-A" });
	expect(result.totalMatched).toBe(1);
	result.records[0]!.text = "changed";
	await lookupSourceContext(cwd, "msg-15", 2, (all) => {
		all[15]!.text = "changed";
		return all.reverse();
	});
	expect((await loadEvidenceRecords(cwd))[15]?.text).toBe("center-A");

	const original = await readFile(file, "utf8");
	await writeFile(file, original.replace("center-A", "center-B"));
	await utimes(file, stamp, stamp);
	expect((await loadEvidenceRecords(cwd))[15]?.text).toBe("center-B");
	await rm(file);
	expect(await loadEvidenceRecords(cwd)).toEqual([]);
	await writeFile(file, original);
	await utimes(file, stamp, stamp);
	expect((await loadEvidenceRecords(cwd))[15]?.text).toBe("center-A");
});

it("shares real-path aliases and evicts cold workspaces without losing their data", async () => {
	const root = await workspace();
	const cwd = join(root, "primary");
	const alias = join(root, "alias");
	await saveEvidenceRecords(cwd, [record(0)]);
	await symlink(cwd, alias, process.platform === "win32" ? "junction" : "dir");
	const first = await evidenceSnapshot(cwd);
	expect(await evidenceSnapshot(alias)).toBe(first);
	for (let i = 1; i <= 8; i++) {
		const other = join(root, `workspace-${i}`);
		await saveEvidenceRecords(other, [record(i)]);
		expect((await evidenceSnapshot(other)).records[0]?.sourceId).toBe(`msg-${i}`);
	}
	const reloaded = await evidenceSnapshot(alias);
	expect(reloaded.version).not.toBe(first.version);
	expect(reloaded.records).toEqual(first.records);
	await saveEvidenceRecords(alias, [record(9)]);
	expect((await evidenceSnapshot(cwd)).records[0]?.sourceId).toBe("msg-9");
});

it.each(["external", "in-app"])("rejects the old read after an %s atomic replacement", async (kind) => {
	const cwd = await workspace();
	const path = evidenceJsonlPath(cwd);
	await saveEvidenceRecords(cwd, [record(1)]);
	let newest = 0;
	io.afterRead = async () => {
		if (kind === "external") {
			await writeFile(path + ".next", JSON.stringify(record(2)) + "\n");
			await rename(path + ".next", path);
		} else {
			await saveEvidenceRecords(cwd, [record(2)]);
		}
		const snapshot = await evidenceSnapshot(cwd);
		expect(snapshot.records[0]?.sourceId).toBe("msg-2");
		newest = snapshot.version;
	};
	const first = await evidenceSnapshot(cwd);
	expect(first.records[0]?.sourceId).toBe("msg-2");
	expect((await evidenceSnapshot(cwd)).version).toBe(newest);
});

it("serializes automatic ingestion with other instances and preserves the reported prefix on backfill", async () => {
	const cwd = await workspace();
	const one = new WenyouService();
	const two = new WenyouService();
	await writeFile(join(cwd, "00-群聊收集", "batch.json"), JSON.stringify([record(8), record(12)]));
	await Promise.all([
		one.getLocalStats(cwd),
		two.pullQq(cwd, undefined, undefined, { skipNtqq: true }),
		ingestExternalMessages(cwd, [record(16)]),
		ingestExternalMessages(cwd, [record(20)]),
	]);
	expect((await loadEvidenceRecords(cwd)).map((r) => r.sourceId)).toEqual([
		"msg-8",
		"msg-12",
		"msg-16",
		"msg-20",
	]);
	const cursors = await loadCursors(cwd);
	cursors["group-0"]!.lastReportedSourceId = "msg-12";
	await saveCursors(cwd, cursors);
	await ingestExternalMessages(cwd, [record(4)]);
	expect((await one.lookupSource(cwd, "msg-8", 1))?.messages.map((r) => r.sourceId)).toEqual([
		"msg-4",
		"msg-8",
		"msg-12",
	]);
	const stats = await one.getLocalStats(cwd);
	const writes = io.cursorWrites;
	const unchanged = await pullQqGroupsIncremental(cwd);
	expect(unchanged.newlyIngested).toBe(0);
	expect(unchanged.unreportedMessages.map((r) => r.sourceId)).toEqual(["msg-16", "msg-20"]);
	expect(unchanged.cursors[0]?.lastReportedSourceId).toBe("msg-12");
	expect(io.cursorWrites).toBe(writes);
	expect((await two.getLocalStats(cwd)).updatedAt).toBe(stats.updatedAt);
	const pair = await Promise.all([one.buildBootstrapDigest(cwd), two.buildBootstrapDigest(cwd)]);
	const { digests } = JSON.parse(await readFile(join(cwd, ".wenyou", "digests.json"), "utf8"));
	expect(digests.map((d: { digestId: string }) => d.digestId).sort()).toEqual(
		pair.map((d) => d.digestId).sort(),
	);
});

it("isolates digest scope, cursors, bindings, evidence, bounds, mode and character budget", async () => {
	const cwd = await workspace();
	const service = new WenyouService();
	const build = vi.spyOn(digest, "buildChatDigest");
	const scope = join(cwd, ".wenyou", "scenario-scope.json");
	const rows = [record(0), record(4), record(8)];
	rows[1]!.text = "【甲】该区域仓库已完成修建，等待下一次裁定。";
	rows[2]!.text = "【乙】外交使团已经出发，准备签署条约。";
	await ingestExternalMessages(cwd, rows);
	const setScope = (label: string) => writeFile(scope, JSON.stringify({ label, openingSourceId: "msg-0" }));
	await setScope("甲");
	const preview = await service.previewDigest(cwd);
	preview.groupWatermarks[0]!.groupName = "污染";
	const first = await service.buildBootstrapDigest(cwd);
	expect(first.groupWatermarks[0]?.groupName).toBe("群组0");
	expect(first.digestText).toContain("仓库");
	expect(first.digestText).not.toContain("外交使团");
	expect(build).toHaveBeenCalledTimes(1);
	await setScope("乙");
	const second = await service.buildBootstrapDigest(cwd);
	expect(second.digestText).toContain("外交使团");
	expect(second.digestText).not.toContain("仓库");
	expect(await service.lookupSource(cwd, "msg-4", 1, true)).toBeNull();
	expect((await service.searchSourcesWithStats(cwd, {}, true)).totalMatched).toBe(2);
	const cursors = await loadCursors(cwd);
	cursors["group-0"]!.lastReportedSourceId = "msg-0";
	await saveCursors(cwd, cursors);
	expect((await service.previewDigest(cwd)).rawMessageCount).toBe(1);
	vi.spyOn(service.ntqq, "getCampaignBindings").mockResolvedValue([
		{ groupId: "group-0", role: "main", groupName: "新群" },
	]);
	expect((await service.previewDigest(cwd)).groupWatermarks[0]?.groupName).toBe("新群");
	await saveEvidenceRecords(cwd, rows);
	await service.previewDigest(cwd);
	await service.previewDigest(cwd, { mode: "heavy" });
	await service.previewDigest(cwd, { mode: "heavy", maxChars: 1000 });
	await service.previewDigest(cwd, { mode: "heavy", maxChars: 1000, since: "2026-01-01" });
	const empty = await service.previewDigest(cwd, {
		mode: "heavy",
		maxChars: 1000,
		since: "2026-01-01",
		until: "2025-01-01",
	});
	expect(empty.rawMessageCount).toBe(0);
	expect(build).toHaveBeenCalledTimes(9);
});

it("reuses documents across lint, overview and search while observing individual edits and missing files", async () => {
	const cwd = await workspace();
	const service = new WenyouService();
	const markdown = vi.spyOn(vault, "parseMarkdownWithFrontmatter");
	const rel = "01-设定与国力实册/port.md";
	const canon = join(cwd, rel);
	const policy = join(cwd, "03-国策与文书", "draft.md");
	const briefing = join(cwd, "02-局势简报与台账", "briefings", "briefing.json");
	const stamp = new Date("2024-01-01T00:00:00Z");
	const doc = "\uFEFF---\r\ntitle: 旧港\r\n---\r\n民国25年（1935年）";
	await writeFile(canon, doc);
	await writeFile(policy, "---\ntitle: 旧文\n---\n议案");
	await writeFile(briefing, JSON.stringify({ id: "b", headline: "旧报" }));
	await utimes(canon, stamp, stamp);
	await utimes(briefing, stamp, stamp);
	const view = await service.getOverview(cwd);
	expect(view.canonDocs[0]?.title).toBe("旧港");
	view.briefings[0]!.headline = "污染";
	const lint = await service.lintWorld(cwd);
	expect(lint.issues[0]).toMatchObject({
		relPath: rel,
		line: 4,
		column: 1,
		severity: "error",
		ruleId: "calendar_mismatch",
	});
	expect((await service.globalSearch(cwd, { query: "旧", listSessions: async () => [] })).totalMatched).toBe(
		3,
	);
	expect(markdown).toHaveBeenCalledTimes(2);
	await writeFile(canon, doc.replace("旧港", "新港").replace("1935", "1936"));
	await writeFile(briefing, JSON.stringify({ id: "b", headline: "新报" }));
	await utimes(canon, stamp, stamp);
	await utimes(briefing, stamp, stamp);
	await rm(policy);
	expect(await service.listPolicies(cwd)).toEqual([]);
	await writeFile(policy, "---\ntitle: 新文\n---\n议案");
	expect((await service.lintWorld(cwd)).issues).toEqual([]);
	const updated = await service.getOverview(cwd);
	expect(updated.canonDocs[0]?.title).toBe("新港");
	expect(updated.briefings[0]?.headline).toBe("新报");
	expect(updated.policies[0]?.title).toBe("新文");
	expect(markdown).toHaveBeenCalledTimes(4);
});

it("matches exhaustive nearest-burg distances including ties across cells and sparse outliers", () => {
	const points = [
		{ name: "first", x: 2, y: 0 },
		{ name: "second", x: -2, y: 0 },
		...Array.from({ length: 1024 }, (_, i) => ({
			name: `port-${i}`,
			x: ((i * 73) % 997) - 500,
			y: ((i * 131) % 983) + 20,
		})),
	];
	const nearest = buildBurgGrid(points);
	expect(nearest(0, 0)?.name).toBe("first");
	expect(buildBurgGrid([])(0, 0)).toBeUndefined();
	for (let i = 0; i < 200; i++) {
		const x = ((i * 137) % 1400) - 700;
		const y = ((i * 239) % 1800) - 400;
		const distances = points.map((p) => (p.x - x) ** 2 + (p.y - y) ** 2);
		const min = Math.min(...distances);
		expect(nearest(x, y)).toEqual({ name: points[distances.indexOf(min)]!.name, distancePx: Math.sqrt(min) });
	}
});

it("caches only map summaries and invalidates equal-size edits and autosaves", async () => {
	const cwd = await workspace();
	const content = (name: string) =>
		JSON.stringify({
			format: "wenyou-project",
			version: 4,
			activeMapId: "grid",
			theaters: [
				{
					version: 4,
					map: {
						mapId: "grid",
						name,
						source: "1|grid|2026|0|100|100|grid",
						states: [{ i: 1, name: "港口" }],
						heights: [30],
						statesByCell: [1],
						burgs: [{ i: 1, name: "城池", x: 10, y: 10, state: 1 }],
					},
					garrisons: [],
				},
			],
		});
	const file = join(cwd, "05-沙盘与图集", "grid.json");
	await writeFile(file, content("甲地"));
	const stamp = new Date("2024-03-01T00:00:00Z");
	await utimes(file, stamp, stamp);
	const initial = reads.map;
	const first = await listMapSnapshots(cwd);
	first[0]!.theaters[0]!.name = "污染";
	expect((await listMapSnapshots(cwd))[0]?.theaters[0]?.name).toBe("甲地");
	expect(reads.map - initial).toBe(1);
	const { size } = await stat(file);
	await writeFile(file, content("乙地"));
	await utimes(file, stamp, stamp);
	expect((await stat(file)).size).toBe(size);
	expect((await listMapSnapshots(cwd))[0]?.theaters[0]?.name).toBe("乙地");
	const active = await saveMapSnapshot(cwd, WENYOU_ACTIVE_SANDBOX_FILE, content("丙地"));
	const current = async () =>
		(await listMapSnapshots(cwd)).find((map) => map.id === active.id)?.theaters[0]?.name;
	expect(await current()).toBe("丙地");
	await saveMapSnapshot(cwd, WENYOU_ACTIVE_SANDBOX_FILE, content("丁地"));
	expect(await current()).toBe("丁地");
});
