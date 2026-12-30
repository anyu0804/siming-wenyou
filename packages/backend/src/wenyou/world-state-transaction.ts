import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { invalidateArtifact } from "./artifact-store";
import { assertRealTargetInsideWorkspace } from "./vault-paths";

const files = {
	state: "world-state.json",
	manifest: "manifest.json",
	ledger: "02-局势简报与台账/rolling-ledger.json",
} as const;

export type WorldFileKey = keyof typeof files;
export const WORLD_FILE_JOURNAL = ".wenyou-world-write-pending.json";
type Image = { key: WorldFileKey; before: string | null; after: string };
type Journal = { version: 1; files: Image[] };

async function checkedFile(cwd: string, key: WorldFileKey): Promise<string> {
	return (await assertRealTargetInsideWorkspace(cwd, files[key])).absPath;
}
export type WorldFileWrite = { key: WorldFileKey; content: string };

export function isMissingWorldFile(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function readBytes(path: string): Promise<Buffer | null> {
	try {
		const info = await lstat(path);
		if (!info.isFile()) throw new Error(`不是普通存档文件：${path}`);
		return await readFile(path);
	} catch (error) {
		if (isMissingWorldFile(error)) return null;
		throw error;
	}
}

async function syncDirectory(dir: string): Promise<void> {
	if (process.platform === "win32") return;
	const handle = await open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function durableReplace(path: string, bytes: Buffer): Promise<void> {
	const dir = dirname(path);
	await mkdir(dir, { recursive: true });
	const temp = `${path}.tmp-${randomUUID()}`;
	try {
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(bytes);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
		invalidateArtifact(path);
		await syncDirectory(dir);
	} finally {
		await rm(temp, { force: true }).catch(() => undefined);
	}
}

async function removeJournal(path: string): Promise<void> {
	await unlink(path);
	// The unlink is the commit point: do not report a post-commit flush error as
	// a failed settlement. Prior image writes have already been flushed.
	await syncDirectory(dirname(path)).catch(() => undefined);
}

function decodeImage(value: unknown): value is string {
	return typeof value === "string" && Buffer.from(value, "base64").toString("base64") === value;
}

function parseJournal(raw: Buffer): Journal {
	const value = JSON.parse(raw.toString("utf8")) as Partial<Journal> | null;
	if (!value || value.version !== 1 || !Array.isArray(value.files) || value.files.length === 0) {
		throw new Error("世界存档恢复日志格式无效");
	}
	const seen = new Set<WorldFileKey>();
	for (const image of value.files) {
		if (
			!image ||
			!Object.hasOwn(files, image.key) ||
			seen.has(image.key) ||
			(image.before !== null && !decodeImage(image.before)) ||
			!decodeImage(image.after)
		) {
			throw new Error("世界存档恢复日志中的文件记录无效");
		}
		seen.add(image.key);
	}
	return { version: 1, files: value.files };
}

function checkAgainstKnownImages(cwd: string, image: Image, bytes: Buffer | null) {
	const current = bytes?.toString("base64") ?? null;
	if (current !== image.before && current !== image.after) {
		throw new Error(`世界存档有并发修改，已停止自动恢复：${join(cwd, files[image.key])}`);
	}
	return current;
}

async function recoverWorldFiles(cwd: string): Promise<void> {
	const journalPath = join(cwd, WORLD_FILE_JOURNAL);
	const raw = await readBytes(journalPath);
	if (!raw) return;
	const journal = parseJournal(raw);

	// Check all images before touching anything. A manually edited file is never
	// silently overwritten by recovery, even if the other files are recoverable.
	for (const image of journal.files) {
		checkAgainstKnownImages(cwd, image, await readBytes(await checkedFile(cwd, image.key)));
	}
	for (const image of [...journal.files].reverse()) {
		const path = await checkedFile(cwd, image.key);
		const current = checkAgainstKnownImages(cwd, image, await readBytes(path));
		if (current === image.before) continue;
		if (image.before === null) {
			await unlink(path);
			invalidateArtifact(path);
			await syncDirectory(dirname(path));
		} else {
			await durableReplace(path, Buffer.from(image.before, "base64"));
		}
	}
	await removeJournal(journalPath);
}

/** Serialize disk transactions across service instances, including crash recovery. */
export async function withWorldFileLock<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
	const resolved = await realpath(cwd);
	let compromised: Error | undefined;
	const release = await lockfile.lock(resolved, {
		lockfilePath: join(resolved, ".wenyou-world-write.lock"),
		realpath: false,
		retries: { retries: 8, minTimeout: 25, maxTimeout: 200 },
		onCompromised: (error) => {
			compromised = error;
		},
	});
	try {
		await recoverWorldFiles(resolved);
		if (compromised) throw compromised;
		return await operation();
	} finally {
		// Do not fail a committed write just because cleanup failed. proper-lockfile
		// expires a stale lock after a crash.
		await release().catch(() => undefined);
	}
}

/** Roll back any interrupted disk transaction before rendering the world. */
export async function recoverPendingWorldFiles(cwd: string): Promise<void> {
	try {
		await lstat(join(cwd, WORLD_FILE_JOURNAL));
	} catch (error) {
		if (isMissingWorldFile(error)) return;
		throw error;
	}
	await withWorldFileLock(cwd, async () => undefined);
}

/** Must run inside withWorldFileLock. Single-file and multi-file writers share the recovery path. */
export async function commitWorldFiles(cwd: string, writes: readonly WorldFileWrite[]): Promise<void> {
	const journalPath = join(cwd, WORLD_FILE_JOURNAL);
	if (await readBytes(journalPath)) throw new Error("世界存档还有待恢复的写入，不能提交新事务");
	const images: Image[] = [];
	for (const { key, content } of writes) {
		const before = (await readBytes(await checkedFile(cwd, key)))?.toString("base64") ?? null;
		const after = Buffer.from(content, "utf8").toString("base64");
		if (before !== after) images.push({ key, before, after });
	}
	if (images.length === 0) return;

	try {
		await durableReplace(
			journalPath,
			Buffer.from(JSON.stringify({ version: 1, files: images } satisfies Journal)),
		);
		for (const image of images) {
			const path = await checkedFile(cwd, image.key);
			const current = (await readBytes(path))?.toString("base64") ?? null;
			if (current !== image.before) throw new Error(`世界存档有并发修改，未覆盖：${path}`);
			await durableReplace(path, Buffer.from(image.after, "base64"));
		}
		await removeJournal(journalPath);
	} catch (error) {
		try {
			await recoverWorldFiles(cwd);
		} catch (recoveryError) {
			throw new AggregateError(
				[error, recoveryError],
				"世界存档写入未完成；自动回滚受阻，请保留恢复日志并修复文件后再重试",
			);
		}
		throw error;
	}
}
