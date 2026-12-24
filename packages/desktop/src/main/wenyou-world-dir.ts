import { cp, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** 默认存放空白文游世界的本地根目录（位于用户目录 ~/.wenyou-pro/worlds，跨平台且不硬编码用户名） */
export function defaultWorldsRootDir(): string {
	return join(homedir(), ".wenyou-pro", "worlds");
}

const pendingDemoCopies = new Map<string, Promise<string>>();

/** 同一父目录的并发首次打开复用一个建档任务，避免看到未完成的副本后重复建档。 */
export async function ensureDemoCampaign(source: string, parent = defaultWorldsRootDir()): Promise<string> {
	const resolvedParent = resolve(parent);
	const key = process.platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent;
	const pending = pendingDemoCopies.get(key);
	if (pending) return pending;
	const copy = copyDemoCampaign(source, resolvedParent);
	pendingDemoCopies.set(key, copy);
	try {
		return await copy;
	} finally {
		pendingDemoCopies.delete(key);
	}
}

/** 只复制示例的公开资料。复用本机已完成的副本，保留玩家的裁定和沙盘改动。 */
async function copyDemoCampaign(source: string, parent: string): Promise<string> {
	const name = "沧澜纪元·河朔风云（示例）";
	await mkdir(parent, { recursive: true });
	for (let suffix = 1; suffix < 1000; suffix++) {
		const cwd = join(parent, suffix === 1 ? name : `${name}-${suffix}`);
		const marker = join(cwd, ".wenyou", "demo-origin");
		const existing = await lstat(cwd).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return null;
		});
		if (existing) {
			if (!existing.isDirectory() || existing.isSymbolicLink()) continue;
			if ((await readFile(marker, "utf8").catch(() => "")) === "canglan-era") {
				if (!(await lstat(join(cwd, "manifest.json")).catch(() => null))?.isFile()) {
					throw new Error("本地示例的世界档案缺失，请先检查示例目录。");
				}
				return cwd;
			}
			continue;
		}

		for (const file of ["manifest.json", ".wenyou/evidence.jsonl", ".wenyou/cursors.json"]) {
			if (!(await lstat(join(source, file)).catch(() => null))?.isFile()) {
				throw new Error("示例世界资源不完整，请检查安装文件。");
			}
		}
		// 独占创建，缺少完成标识的旧目录或同名世界永不覆盖。
		try {
			await mkdir(cwd);
		} catch (error) {
			// 其他进程若抢先占用该目录，继续寻找，不覆盖，也不向用户报 EEXIST。
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		for (const item of await readdir(source)) {
			await cp(join(source, item), join(cwd, item), {
				recursive: true,
				force: false,
				errorOnExist: true,
				filter: async (path) => {
					const rel = relative(source, path).split(sep).join("/");
					const entry = await lstat(path);
					if (entry.isDirectory()) {
						return rel === ".wenyou" || /^0[0-5]-[^/]+$/.test(rel) || rel === "02-局势简报与台账/briefings";
					}
					if (!entry.isFile()) return false;
					return (
						["manifest.json", "world-state.json", ".wenyou/evidence.jsonl", ".wenyou/cursors.json"].includes(
							rel,
						) || /^0[0-5]-[^/]+\/.+\.(?:md|txt|json|docx|svg)$/.test(rel)
					);
				},
			});
		}
		await writeFile(marker, "canglan-era", { flag: "wx" });
		return cwd;
	}
	throw new Error("未找到可用的示例世界存放位置。");
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function defaultWorldTitle(now: Date): string {
	const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
	return `新世界-${stamp}`;
}

/** 将世界名净化为跨平台安全目录名，保留中文字符并阻断路径穿越与 Windows 保留名 */
export function sanitizeWorldFolderName(rawTitle: string): string {
	const cleaned = rawTitle
		.trim()
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[.\-\s]+/, "")
		.slice(0, 64)
		.replace(/[.\-\s]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "wenyou-world";
	return cleaned.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i, "$1-world");
}

export interface CreateWorldDirOptions {
	worldTitle?: string;
	parentDir?: string;
	now?: Date;
}

export interface CreateWorldDirResult {
	cwd: string;
	worldTitle: string;
}

/**
 * 创建全新的空白文游世界目录（绝不覆盖已有目录：同名时自动追加 -2 / -3 后缀）。
 */
export async function createWorldDirectory(options?: CreateWorldDirOptions): Promise<CreateWorldDirResult> {
	const now = options?.now ?? new Date();
	const rawParent = options?.parentDir?.trim();
	let baseDir: string;

	if (rawParent) {
		if (!isAbsolute(rawParent)) {
			throw new Error("世界存放父目录必须是绝对路径");
		}
		baseDir = resolve(rawParent);
		const info = await stat(baseDir).catch(() => null);
		if (!info || !info.isDirectory()) {
			throw new Error("所选世界存放位置不存在或不是文件夹");
		}
	} else {
		baseDir = defaultWorldsRootDir();
		await mkdir(baseDir, { recursive: true });
	}

	const worldTitle = options?.worldTitle?.trim() || defaultWorldTitle(now);
	const baseFolder = sanitizeWorldFolderName(worldTitle);

	// 由文件系统独占分配目录。先检查再递归创建会让并发建档共用一个世界。
	for (let suffix = 1; suffix <= 999; suffix++) {
		const cwd = join(baseDir, suffix === 1 ? baseFolder : `${baseFolder}-${suffix}`);
		try {
			await mkdir(cwd);
			return { cwd, worldTitle };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new Error("同名世界目录过多，请换一个世界名称或存放目录");
}
