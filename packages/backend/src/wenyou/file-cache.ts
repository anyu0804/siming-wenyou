import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

function normalize(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

export async function workspaceKey(cwd: string): Promise<string> {
	return normalize(await realpath(resolve(cwd)).catch(() => resolve(cwd)));
}

interface FileVersion {
	fingerprint: string;
	size: number;
	mtimeMs: number;
}

async function sample(path: string, size: number): Promise<string> {
	if (!size) return "";
	const file = await open(path, "r");
	try {
		const width = Math.min(512, size);
		const offsets = size <= 3 * width ? [0] : [0, Math.floor((size - width) / 2), size - width];
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(offsets.length === 1 ? size : width);
		for (const offset of offsets) {
			const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
			hash.update(buffer.subarray(0, bytesRead));
		}
		return hash.digest("hex");
	} finally {
		await file.close();
	}
}

async function version(path: string, sampled: boolean, maxBytes: number): Promise<FileVersion> {
	const info = await stat(path, { bigint: true });
	const size = Number(info.size);
	if (!info.isFile() || size > maxBytes) throw new Error("不是可读取的常规文件或文件过大");
	const signature = sampled ? await sample(path, size) : "";
	return {
		size,
		mtimeMs: Number(info.mtimeMs) + Number(info.mtimeNs % 1_000_000n) / 1e6,
		fingerprint: [info.dev, info.ino, size, info.mtimeNs, info.ctimeNs, signature].join(":"),
	};
}

export async function fileFingerprint(path: string): Promise<string> {
	try {
		return (await version(path, true, Infinity)).fingerprint;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		throw error;
	}
}

interface Entry<T> {
	fingerprint: string;
	variant: string;
	value: Promise<T>;
	cost: number;
}

/** Each generation owns its slot. Only the current slot can publish a completed read. */
export class ParsedFileCache<T> {
	private readonly entries = new Map<string, Entry<T>>();
	private bytes = 0;

	constructor(
		private readonly capacity: number,
		private readonly byteBudget: number,
		private readonly sampled = false,
		private readonly estimate?: (value: T) => number,
	) {}

	private drop(key: string) {
		const previous = this.entries.get(key);
		if (previous) this.bytes -= previous.cost;
		this.entries.delete(key);
	}

	invalidate(path: string): void {
		this.drop(normalize(resolve(path)));
		try {
			// The target may already be gone (rollback), but its parent still exists.
			this.drop(normalize(join(realpathSync.native(dirname(path)), basename(path))));
		} catch {
			// A removed directory cannot yield a cache hit.
		}
	}

	async read(
		path: string,
		parse: (raw: string, info: FileVersion) => T,
		options: { maxBytes?: number; variant?: string; realPath?: boolean } = {},
		attempt = 0,
	): Promise<T> {
		const target = options.realPath ? path : await realpath(path);
		const key = normalize(target);
		const variant = options.variant ?? "";
		const probe = () => version(target, this.sampled, options.maxBytes ?? Infinity);
		for (; attempt < 5; attempt++) {
			const observed = this.entries.get(key);
			let info: FileVersion;
			try {
				info = await probe();
			} catch (err) {
				if (observed === this.entries.get(key)) this.drop(key);
				throw err;
			}
			const current = this.entries.get(key);
			if (current && current.fingerprint === info.fingerprint && current.variant === variant) {
				this.entries.delete(key);
				this.entries.set(key, current);
				return current.value;
			}
			// A newer probe or explicit invalidation won while stat was in flight.
			if (observed !== current) continue;
			this.drop(key);
			const load = async (): Promise<T> => {
				const raw = await readFile(target, "utf8");
				if ((await probe()).fingerprint !== info.fingerprint || this.entries.get(key) !== slot) {
					// A rename during read must not put old bytes under the new version.
					if (this.entries.get(key) === slot) this.drop(key);
					return this.read(path, parse, options, attempt + 1);
				}
				const value = parse(raw, info);
				slot.cost = (this.estimate?.(value) ?? info.size * 4) + 256;
				this.bytes += slot.cost;
				for (const [oldest, entry] of this.entries) {
					if (this.entries.size <= this.capacity && this.bytes <= this.byteBudget) break;
					if (entry.cost) this.drop(oldest);
				}
				return value;
			};
			const slot: Entry<T> = { ...info, variant, cost: 0, value: load() };
			this.entries.set(key, slot);
			try {
				return await slot.value;
			} catch (err) {
				if (this.entries.get(key) === slot) this.drop(key);
				throw err;
			}
		}
		throw new Error("文件正在频繁变更，请稍后重试");
	}
}

export function workspaceQueue() {
	const tails = new Map<string, Promise<void>>();
	return async function enqueue<T>(cwd: string, task: () => Promise<T>): Promise<T> {
		// Reserve the queue position before the first await. Asynchronous realpath
		// calls can finish in reverse order for concurrent same-name saves.
		let key = normalize(resolve(cwd));
		try {
			key = normalize(realpathSync.native(cwd));
		} catch {
			// A new workspace may be created by the queued operation.
		}
		const next = (tails.get(key) ?? Promise.resolve()).then(task);
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		tails.set(key, tail);
		try {
			return await next;
		} finally {
			if (tails.get(key) === tail) tails.delete(key);
		}
	};
}
