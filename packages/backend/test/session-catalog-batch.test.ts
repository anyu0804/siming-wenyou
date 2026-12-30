import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionCatalog } from "../src/session/catalog";

let root: string, indexPath: string, catalog: SessionCatalog;
const id = (n: number) => `session-${String(n).padStart(3, "0")}`;
const file = (n: number) => join(root, "sessions", "project", `${id(n)}.jsonl`);
function writeSession(n: number, name = id(n)) {
	const header = { type: "session", id: id(n), cwd: root, timestamp: "2025-01-01T00:00:00Z" };
	const info = { type: "session_info", name };
	const message = { type: "message", message: { role: "user", content: "hello", timestamp: n + 1 } };
	return writeFile(file(n), [header, info, message].map((entry) => JSON.stringify(entry)).join("\n"));
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "percho-catalog-batch-"));
	const sessionsDir = join(root, "sessions");
	await mkdir(join(sessionsDir, "project"), { recursive: true });
	indexPath = join(root, "index.db");
	catalog = new SessionCatalog({ sessionsDir, indexPath });
});

afterEach(async () => {
	await catalog.dispose();
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

it("indexes multiple batches in WAL mode and preserves the archive overlay across updates and deletions", async () => {
	const numbers = Array.from({ length: 120 }, (_, i) => i);
	await Promise.all(numbers.map((n) => writeSession(n)));
	await catalog.refresh();
	const db = new DatabaseSync(indexPath, { readOnly: true });
	try {
		expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
	} finally {
		db.close();
	}
	const first = await catalog.query({ sort: "name", limit: 100 });
	expect(first).toMatchObject({ complete: true, errors: 0, total: 120 });
	expect(first.nextCursor).toBeTruthy();
	const next = await catalog.query({ sort: "name", limit: 100, cursor: first.nextCursor, refresh: true });
	expect(next.revision).toBe(first.revision);
	expect([...first.sessions, ...next.sessions]).toMatchObject(
		numbers.map((n) => ({
			sessionId: id(n),
			sessionFile: file(n),
			name: id(n),
			cwd: root,
			messageCount: 1,
			modifiedAt: n + 1,
		})),
	);

	const archive = { archivedAt: 1234, archiveRevision: 7, archiveCleanupPending: true };
	await catalog.setArchiveOverlay([{ path: file(119), ...archive }]);
	await catalog.setArchive({ path: file(1), archivedAt: 123, archiveRevision: 2 });
	await Promise.all(numbers.slice(0, 70).map((n) => rm(file(n))));
	await writeSession(88, "active changed");
	await writeSession(119, "archived changed");
	const active = await catalog.query({ refresh: true, limit: 100 });
	expect(active).toMatchObject({ complete: true, errors: 0, total: 49 });
	expect(active.sessions.map((s) => s.sessionId).sort()).toEqual(numbers.slice(70, 119).map(id));
	expect(active.sessions.find((s) => s.sessionId === id(88))?.name).toBe("active changed");
	const archived = await catalog.query({ archived: true, sort: "archived" });
	expect(archived.sessions).toMatchObject([
		{ sessionId: id(119), name: "archived changed", ...archive },
		{ sessionId: id(1), archivedAt: 123, archiveRevision: 2 },
	]);
	await catalog.setArchiveOverlay([]);
	const restored = await catalog.query({ refresh: true, limit: 100 });
	expect(restored.total).toBe(50);
	expect(restored.sessions.find((s) => s.sessionId === id(119))).toMatchObject({
		name: "archived changed",
		archivedAt: undefined,
		archiveRevision: undefined,
	});
	expect((await catalog.query({ archived: true })).sessions).toHaveLength(0);
}, 15000);

it("rolls back the entire batch when SQLite rejects the second write", async () => {
	await Promise.all([writeSession(1), writeSession(2)]);
	await catalog.refresh();
	const before = await catalog.query({ sort: "name" });
	expect(before.sessions).toHaveLength(2);
	const db = new DatabaseSync(indexPath);
	try {
		db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON sessions
			WHEN EXISTS (SELECT 1 FROM sessions WHERE name = 'updated')
			BEGIN SELECT RAISE(ABORT, 'second write rejected'); END`);
		await Promise.all([writeSession(1, "updated"), writeSession(2, "updated")]);
		await expect(catalog.refresh()).rejects.toThrow(/second write rejected/);
		const failed = await catalog.query({ sort: "name" });
		expect(failed.sessions).toEqual(before.sessions);
		expect(failed.revision).toBe(before.revision);
		db.exec("DROP TRIGGER reject_second");
	} finally {
		db.close();
	}
	const recovered = await catalog.query({ refresh: true });
	expect(recovered.complete).toBe(true);
	expect(recovered.sessions.map((s) => s.name)).toEqual(["updated", "updated"]);
});

it("keeps both stale rows until their deletion batch commits", async () => {
	await Promise.all([writeSession(1), writeSession(2)]);
	await catalog.refresh();
	const before = await catalog.query({});
	expect(before.total).toBe(2);
	await Promise.all([rm(file(1)), rm(file(2))]);
	const db = new DatabaseSync(indexPath);
	try {
		db.exec(`CREATE TRIGGER reject_last BEFORE DELETE ON sessions
			WHEN (SELECT count(*) FROM sessions) = 1
			BEGIN SELECT RAISE(ABORT, 'last delete rejected'); END`);
		await expect(catalog.refresh()).rejects.toThrow(/last delete rejected/);
		const failed = await catalog.query({});
		expect(failed.sessions).toEqual(before.sessions);
		expect(failed.revision).toBe(before.revision);
		db.exec("DROP TRIGGER reject_last");
	} finally {
		db.close();
	}
	expect(await catalog.query({ refresh: true })).toMatchObject({ complete: true, total: 0, sessions: [] });
});

it("recovers from a corrupted WAL database by clearing stale -wal and -shm sidecars", async () => {
	await writeSession(1, "before-corrupt");
	await catalog.refresh();
	await catalog.dispose();

	await writeFile(indexPath, "not a sqlite database");
	await writeFile(`${indexPath}-wal`, Buffer.alloc(4096, 0xab));
	await writeFile(`${indexPath}-shm`, Buffer.alloc(4096, 0xcd));

	catalog = new SessionCatalog({ sessionsDir: join(root, "sessions"), indexPath });
	await catalog.refresh();
	const recovered = await catalog.query({});
	expect(recovered).toMatchObject({ complete: true, errors: 0, total: 1 });
	expect(recovered.sessions[0]?.name).toBe("before-corrupt");
});
