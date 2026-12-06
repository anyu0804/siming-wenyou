import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WenyouService } from "../src/wenyou/service";
import { WORLD_FILE_JOURNAL } from "../src/wenyou/world-state-transaction";

const io = vi.hoisted(() => ({ rejectRenameTo: "" }));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		rename: async (from: string, to: string) => {
			if (io.rejectRenameTo && io.rejectRenameTo === to) {
				io.rejectRenameTo = "";
				throw new Error("simulated final rename failure");
			}
			return fs.rename(from, to);
		},
	};
});

const roots: string[] = [];
const filePaths = {
	state: "world-state.json",
	manifest: "manifest.json",
	ledger: "02-局势简报与台账/rolling-ledger.json",
} as const;

afterEach(async () => {
	io.rejectRenameTo = "";
	await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function setup() {
	const cwd = await mkdtemp(join(tmpdir(), "wenyou-world-journal-"));
	roots.push(cwd);
	const service = new WenyouService();
	await service.initCampaign(cwd);
	await service.upsertWorldState(cwd, {
		calendar: { currentTurn: 8 },
		entities: [{ id: "treasury", name: "国库", kind: "faction", metrics: { gold: { value: 12 } } }],
	});
	const paths = {
		state: join(cwd, filePaths.state),
		manifest: join(cwd, filePaths.manifest),
		ledger: join(cwd, filePaths.ledger),
		journal: join(cwd, WORLD_FILE_JOURNAL),
	};
	const operation = {
		cwd,
		newEra: "永宁元年",
		operations: [{ targetId: "treasury", metric: "gold", op: "add" as const, amount: 5 }],
	};
	return { cwd, service, paths, operation };
}

it("preserves a malformed world-state file instead of treating it as a new campaign", async () => {
	const { cwd, service, paths, operation } = await setup();
	const text = (await readFile(paths.state, "utf8")).trimEnd().slice(0, -1);
	await writeFile(paths.state, text);
	await expect(service.upsertWorldState(cwd, { calendar: { currentEra: "康平" } })).rejects.toThrow(
		/world-state\.json.*保留/,
	);
	await expect(service.settleWorldState(operation)).rejects.toThrow(/world-state\.json.*保留/);
	expect(await readFile(paths.state, "utf8")).toBe(text);
});

it("does not advance state when a damaged ledger is detected or the target is a directory", async () => {
	const { service, paths, operation } = await setup();
	const before = await readFile(paths.state);
	await writeFile(paths.ledger, '{"entries":[');
	await expect(service.settleWorldState(operation)).rejects.toThrow(/rolling-ledger\.json.*保留/);
	expect(await readFile(paths.ledger, "utf8")).toBe('{"entries":[');
	expect(await readFile(paths.state)).toEqual(before);

	await rm(paths.ledger);
	await mkdir(paths.ledger);
	await expect(service.settleWorldState(operation)).rejects.toThrow();
	expect(await readFile(paths.state)).toEqual(before);
});

it("rolls back exact state and manifest bytes after the last rename fails, and retry applies only once", async () => {
	const { cwd, service, paths, operation } = await setup();
	const original = await Promise.all(
		[paths.state, paths.manifest, paths.ledger].map((path) => readFile(path)),
	);
	io.rejectRenameTo = paths.ledger;
	await expect(service.settleWorldState(operation)).rejects.toThrow("simulated final rename failure");
	expect(
		await Promise.all([paths.state, paths.manifest, paths.ledger].map((path) => readFile(path))),
	).toEqual(original);
	await expect(readFile(paths.journal)).rejects.toHaveProperty("code", "ENOENT");

	const retried = await service.settleWorldState(operation);
	expect(retried.state.entities.treasury?.metrics.gold?.value).toBe(17);
	expect((await service.readManifest(cwd))?.currentEra).toBe("永宁元年");
	expect(await service.loadRollingLedger(cwd)).toHaveLength(1);
});

it("recovers an interrupted settlement when the next process first reads the world", async () => {
	const { cwd, paths, operation } = await setup();
	const before = await readFile(paths.state);
	const doc = JSON.parse(before.toString("utf8"));
	doc.entities.treasury.metrics.gold.value = 17;
	const after = Buffer.from(JSON.stringify(doc));
	await writeFile(
		paths.journal,
		JSON.stringify({
			version: 1,
			files: [{ key: "state", before: before.toString("base64"), after: after.toString("base64") }],
		}),
	);
	await writeFile(paths.state, after);

	const restarted = new WenyouService();
	expect((await restarted.getWorldState(cwd))?.entities.treasury?.metrics.gold?.value).toBe(12);
	expect(await readFile(paths.state)).toEqual(before);
	await expect(readFile(paths.journal)).rejects.toHaveProperty("code", "ENOENT");
	expect((await restarted.settleWorldState(operation)).state.entities.treasury?.metrics.gold?.value).toBe(17);
});

it("stops recovery without replacing a newer manual edit", async () => {
	const { cwd, paths, operation } = await setup();
	const before = await readFile(paths.state);
	await writeFile(
		paths.journal,
		JSON.stringify({
			version: 1,
			files: [
				{ key: "state", before: before.toString("base64"), after: Buffer.from("pending").toString("base64") },
			],
		}),
	);
	const edited = before.toString("utf8").replace('"value": 12', '"value": 99');
	expect(edited).not.toBe(before.toString("utf8"));
	await writeFile(paths.state, edited);

	const restarted = new WenyouService();
	await expect(restarted.settleWorldState(operation)).rejects.toThrow(/并发修改/);
	expect(await readFile(paths.state, "utf8")).toBe(edited);
	expect(await readFile(paths.journal, "utf8")).toContain('"version":1');
	expect(cwd).toBe(operation.cwd);
});
