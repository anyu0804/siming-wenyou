import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { type FileHandle, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const NTQQ_EXT_HEADER = 1024;
const NTQQ_PAGE_SIZE = 4096;
const NTQQ_SALT_SIZE = 16;
export const HEX_SALT_RE = /^[0-9a-f]{32}$/;
const HEX_KEY_RE = /^[0-9a-f]{64}$/;

function stripUtf8Bom(raw: string): string {
	return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

export function parseJsonWithBom<T>(raw: string): T {
	return JSON.parse(stripUtf8Bom(raw)) as T;
}

/** 纯只读读取 NTQQ 加密 SQLite 数据库偏移 1024 处的 16 字节盐值（小写 hex）；不足一页或不可读返回 null */
export async function readNtqqDbSaltHex(dbPath: string): Promise<string | null> {
	if (!dbPath || !existsSync(dbPath)) return null;
	let fh: FileHandle | null = null;
	try {
		fh = await open(dbPath, "r");
		const st = await fh.stat();
		if (st.size < NTQQ_EXT_HEADER + NTQQ_PAGE_SIZE) {
			return null;
		}
		const buf = Buffer.alloc(NTQQ_SALT_SIZE);
		let offset = 0;
		while (offset < NTQQ_SALT_SIZE) {
			const { bytesRead } = await fh.read(buf, offset, NTQQ_SALT_SIZE - offset, NTQQ_EXT_HEADER + offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		if (offset < NTQQ_SALT_SIZE) return null;
		return buf.toString("hex").toLowerCase();
	} catch {
		return null;
	} finally {
		if (fh) {
			await fh.close().catch(() => undefined);
		}
	}
}

/** 从解析后的 JSON 对象提取合法 hex 盐值-密钥表（兼容 { key_map: {...} } 与扁平 { salt: key }） */
export function parseKeyMapEntries(parsed: unknown): Record<string, string> {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const obj = parsed as Record<string, unknown>;
	let source: Record<string, unknown>;
	if ("key_map" in obj) {
		if (!obj.key_map || typeof obj.key_map !== "object" || Array.isArray(obj.key_map)) {
			return {};
		}
		source = obj.key_map as Record<string, unknown>;
	} else {
		source = obj;
	}
	const out: Record<string, string> = {};
	for (const [rawSalt, rawKey] of Object.entries(source)) {
		if (typeof rawKey !== "string") continue;
		const salt = rawSalt.trim().toLowerCase();
		const key = rawKey.trim().toLowerCase();
		if (HEX_SALT_RE.test(salt) && HEX_KEY_RE.test(key)) {
			out[salt] = key;
		}
	}
	return out;
}

/** 读取并解析本地 key_map.json（自动剥离 UTF-8 BOM，兼容嵌套与扁平结构，仅保留合法 hex 键值并转小写） */
export async function loadKeyMapEntries(filePath: string): Promise<Record<string, string>> {
	if (!filePath || !existsSync(filePath)) return {};
	try {
		const rawText = await readFile(filePath, "utf8");
		return parseKeyMapEntries(parseJsonWithBom<unknown>(rawText));
	} catch {
		return {};
	}
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
	await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
	await rename(tmp, filePath);
}
