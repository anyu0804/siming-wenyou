import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { cleanPathText, resolvePathTarget as resolveBackendPathTarget } from "@percho/backend";
import { type APP_CHANNELS, environmentEntityRef } from "@percho/shared";
import type { Shell } from "electron";

export { cleanPathText };

/** Native file actions must never interpret a remote UI reference as a local path. */
export function localDirectory(cwd: string | null): string | null {
	if (!cwd?.trim()) return null;
	const reference = environmentEntityRef(cwd);
	if (reference.environment.kind !== "local") throw new Error("Remote paths cannot be opened by the desktop");
	return reference.id;
}

// 先检查原文和解码结果，避免 URL 回退或路径归一化抹掉远程主机、双斜杠或 Windows ADS 流后缀。
function assertLocalPath(path: string): void {
	if (/^[\\/]{2}/.test(path) || (/^file:/i.test(path) && !/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(path))) {
		throw new Error("Remote file paths are not allowed");
	}
	if (process.platform === "win32" && !/^file:/i.test(path)) {
		const body = /^[A-Za-z]:/.test(path) ? path.slice(2) : path;
		if (body.includes(":")) throw new Error("Alternate data streams are not allowed");
	}
}

function decodePercentSafe(text: string): string {
	if (!text.includes("%")) return text;
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/** 解析成绝对路径（在 backend 规则基础上同步兼容 Windows `~\` 家目录展开与空串 cwd）。 */
export function resolvePathTarget(raw: string, cwd: string | null): string {
	const cleaned = cleanPathText(raw);
	if (!cleaned) throw new Error(`Empty path: ${JSON.stringify(raw)}`);
	assertLocalPath(cleaned);
	assertLocalPath(decodePercentSafe(cleaned).trimStart());
	if (cwd) assertLocalPath(cwd.trimStart());
	let resolved: string;
	if (cleaned.startsWith("~\\")) {
		const rest = decodePercentSafe(cleaned.slice(2)).replace(/\\/g, "/");
		resolved = normalize(rest ? join(homedir(), rest) : homedir());
	} else {
		resolved = resolveBackendPathTarget(raw, cwd?.trim() ? cwd : null);
	}
	assertLocalPath(resolved);
	return resolved;
}

/** 解析 + 存在性检查；不存在抛错（handler 把错误消息透到 toast detail）。 */
export function resolveExistingPath(raw: string, cwd: string | null): string {
	const resolved = resolvePathTarget(raw, cwd);
	if (!existsSync(resolved)) throw new Error(`Path not found: ${resolved}`);
	return resolved;
}

const CHAT_OPEN_EXTENSIONS = new Set([
	".md", ".markdown", ".txt", ".log", ".json", ".jsonc", ".yaml", ".yml", ".toml",
	".csv", ".tsv", ".xml", ".sql", ".css", ".scss", ".ts", ".tsx", ".rs", ".go",
	".c", ".h", ".cpp", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf", ".docx", ".xlsx", ".pptx",
]);

function localRealPath(path: string): string {
	const real = realpathSync(path);
	assertLocalPath(real);
	return real;
}

/** 旧菜单省略 source；聊天链接只打开工作区内的目录和指定文档，其他普通文件仅定位。 */
export async function openLocalPath(
	{ target, cwd, source = "user" }: typeof APP_CHANNELS.openPath.args,
	shell: Pick<Shell, "openPath" | "showItemInFolder">,
): Promise<void> {
	const base = localDirectory(cwd);
	if (source !== "chat" && source !== "user") throw new Error("Invalid file action source");
	let resolved: string;
	if (source === "chat") {
		if (!base || !isAbsolute(base)) throw new Error("A local working directory is required");
		assertLocalPath(base.trimStart());
		const candidate = resolvePathTarget(target, base);
		if (!existsSync(base)) throw new Error("Working directory not found");
		const root = localRealPath(base);
		if (!statSync(root).isDirectory()) throw new Error("Invalid working directory");
		if (!existsSync(candidate)) throw new Error(`Path not found: ${candidate}`);
		resolved = localRealPath(candidate);
		// node:path.relative 在 Windows 上按不区分大小写的盘符及路径段比较。
		const rel = relative(root, resolved);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new Error("Path outside the working directory");
		}

		const entry = statSync(resolved);
		if (!entry.isDirectory()) {
			if (!entry.isFile()) throw new Error("Unsupported file type");
			if (!CHAT_OPEN_EXTENSIONS.has(extname(resolved).toLowerCase())) {
				shell.showItemInFolder(resolved);
				return;
			}
		}
	} else {
		resolved = resolveExistingPath(target, base);
	}
	const error = await shell.openPath(resolved);
	if (error) throw new Error(error);
}
