import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeTrace } from "../src/session/trace-encoding";
import { traceIO } from "../src/session/trace-io";
import { TRACE_LIMITS } from "../src/session/trace-policy";
import { SessionTraces } from "../src/session/traces";

const dirs: string[] = [];

async function tmpDir(prefix = "siming-trace-bounded-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("SessionTraces bounded storage, retention, backpressure & isolation", () => {
	it("exposes default 8 GiB disk limit, 30-day retention, 8 MiB buffer, and 2s close timeout", () => {
		expect(TRACE_LIMITS.maxDiskBytes).toBe(8 * 1024 * 1024 * 1024);
		expect(TRACE_LIMITS.retentionMs).toBe(30 * 24 * 60 * 60 * 1000);
		expect(TRACE_LIMITS.maxBufferBytes).toBe(8 * 1024 * 1024);
		expect(TRACE_LIMITS.closeTimeoutMs).toBe(2000);
	});

	it("bounds oversized single events without allocating giant lines", () => {
		const encoded = encodeTrace({ type: "message_update", huge: "x".repeat(100_000) }, 12345, 512);
		expect(encoded.length).toBeLessThanOrEqual(512);
		const parsed = JSON.parse(encoded.toString("utf8").trim()) as Record<string, unknown>;
		expect(parsed).toMatchObject({
			ts: 12345,
			type: "trace_gap",
			_truncated: true,
			originalType: "message_update",
			reason: "event_limit",
		});
	});

	it("reclaims oldest trace segments across sessions to stay within global disk budget", async () => {
		const root = await tmpDir();
		const dirA = join(root, "sessions", "proj-a");
		const dirB = join(root, "sessions", "proj-b");
		let clock = 1_000_000;
		const traces = new SessionTraces({
			agentDir: root,
			now: () => clock,
			limits: {
				maxDiskBytes: 2500,
				segmentBytes: 600,
				batchBytes: 4096,
				flushIntervalMs: 60_000,
			},
		});
		try {
			await traces.start("old-session", dirA);
			for (let i = 0; i < 6; i++) {
				clock += 100;
				traces.recordCustom("old-session", "step", { i, pad: "a".repeat(120) });
			}
			await traces.stop("old-session");

			await traces.start("new-session", dirB);
			for (let i = 0; i < 12; i++) {
				clock += 100;
				traces.recordCustom("new-session", "step", { i, pad: "b".repeat(120) });
			}
			await traces.stop("new-session");

			const stats = traces.snapshot();
			expect(stats.inventory).toBe("ready");
			expect(stats.diskBytes).toBeLessThanOrEqual(2500);
			// Oldest files from proj-a should have been reclaimed to make room for newer proj-b data
			const remainingA = await readdir(join(dirA, "traces")).catch(() => []);
			const remainingB = await readdir(join(dirB, "traces")).catch(() => []);
			expect(remainingB.length).toBeGreaterThan(0);
			let totalBytes = 0;
			for (const [d, files] of [
				[join(dirA, "traces"), remainingA],
				[join(dirB, "traces"), remainingB],
			] as const) {
				for (const f of files) totalBytes += (await stat(join(d, f))).size;
			}
			expect(totalBytes).toBeLessThanOrEqual(2500);
		} finally {
			await traces.disposeAll();
		}
	});

	it("expires segments older than retentionMs during background maintenance", async () => {
		const root = await tmpDir();
		const projDir = join(root, "sessions", "proj-exp");
		const traceDir = join(projDir, "traces");
		await mkdir(traceDir, { recursive: true });
		const dayMs = 24 * 60 * 60 * 1000;
		const oldStart = 1_700_000_000_000;
		const freshStart = oldStart + 29 * dayMs;
		const now = oldStart + 31 * dayMs;

		await writeFile(
			join(traceDir, "trace-old.seg1.jsonl"),
			`${JSON.stringify({ ts: oldStart, type: "trace_custom", kind: "trace_segment", data: { startedAt: oldStart } })}\n{"ts":${oldStart},"type":"agent_start"}\n`,
		);
		await writeFile(
			join(traceDir, "trace-fresh.seg1.jsonl"),
			`${JSON.stringify({ ts: freshStart, type: "trace_custom", kind: "trace_segment", data: { startedAt: freshStart } })}\n{"ts":${freshStart},"type":"agent_start"}\n`,
		);

		const traces = new SessionTraces({
			agentDir: root,
			now: () => now,
			limits: {
				retentionMs: 30 * dayMs,
				maintenanceIntervalMs: 1000,
				flushIntervalMs: 60_000,
			},
		});
		try {
			traces.initialize();
			await vi.waitFor(
				async () => {
					const files = await readdir(traceDir);
					expect(files).toEqual(["trace-fresh.seg1.jsonl"]);
				},
				{ timeout: 3000 },
			);
		} finally {
			await traces.disposeAll();
		}
	});

	it("drops oldest buffered events under memory backpressure and records execution-scoped trace_gap", async () => {
		const dir = await tmpDir();
		const traces = new SessionTraces({
			limits: {
				maxBufferBytes: 2400,
				batchBytes: 64 * 1024,
				flushIntervalMs: 60_000,
			},
		});
		try {
			await traces.start("bp", dir);
			for (let i = 0; i < 40; i++) {
				traces.recordCustom("bp", "burst", { i, pad: "z".repeat(80) });
			}
			await traces.stop("bp");

			expect(traces.snapshot().droppedEvents).toBeGreaterThan(0);
			const files = await readdir(join(dir, "traces"));
			const all = (await Promise.all(files.map((f) => readFile(join(dir, "traces", f), "utf8"))))
				.join("")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(
				all.some(
					(entry) =>
						entry.type === "trace_gap" && entry.scope === "execution" && entry.reason === "diagnostic_loss",
				),
			).toBe(true);
			expect(all.some((entry) => entry.kind === "burst" && (entry.data as { i?: number })?.i === 39)).toBe(
				true,
			);
			expect(all.some((entry) => entry.kind === "burst" && (entry.data as { i?: number })?.i === 0)).toBe(
				false,
			);
		} finally {
			await traces.disposeAll();
		}
	});

	it("isolates stalled disk I/O with closeTimeoutMs and keeps late owner stops from closing reopened sessions", async () => {
		const dir = await tmpDir();
		let releaseAppend!: () => void;
		const appendBlocked = new Promise<void>((resolve) => {
			releaseAppend = resolve;
		});
		let blockFirst = true;
		const traces = new SessionTraces({
			limits: { closeTimeoutMs: 60, flushIntervalMs: 60_000 },
			io: {
				append: async (file, data) => {
					if (blockFirst) {
						blockFirst = false;
						await appendBlocked;
					}
					return traceIO.append(file, data);
				},
			},
		});
		const owner1 = { instance: 1 };
		const owner2 = { instance: 2 };
		try {
			await traces.start("same-id", dir, owner1);
			traces.recordCustom("same-id", "first", { v: 1 }, owner1);
			const stopStart = Date.now();
			await traces.stop("same-id", owner1);
			expect(Date.now() - stopStart).toBeLessThan(1500);
			expect(traces.snapshot().closeTimeouts).toBeGreaterThanOrEqual(1);

			// Reopen with same id but distinct owner instance
			await traces.start("same-id", dir, owner2);
			releaseAppend();
			// Late stop from owner1 must not close owner2
			await traces.stop("same-id", owner1);
			traces.recordCustom("same-id", "second", { v: 2 }, owner2);
			await traces.stop("same-id", owner2);

			const content = await readFile(join(dir, "traces", "trace-same-id.jsonl"), "utf8");
			expect(content).toContain('"kind":"second"');
		} finally {
			releaseAppend();
			await traces.disposeAll();
		}
	});
});
