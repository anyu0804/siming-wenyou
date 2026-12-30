import { readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { buildWenyouAssetUrl, type MapAssetItem } from "@percho/shared";
import { walkRelativeFiles } from "./artifact-store";
import { isPrivateVaultPath, normalizeVaultPath, resolveRealPathInsideWorkspace } from "./vault-paths";

const MAP_IMAGE_EXTS = new Set([
	".svg",
	".png",
	".jpg",
	".jpeg",
	".jfif",
	".webp",
	".avif",
	".gif",
	".bmp",
	".tif",
	".tiff",
]);

export async function listMapAssets(cwd: string): Promise<MapAssetItem[]> {
	const searchRoots = ["05-沙盘与图集", "maps", "assets/maps", "01-设定与国力实册"];
	const items: MapAssetItem[] = [];
	const seen = new Set<string>();
	let realRoot: string | null = null;
	try {
		realRoot = await realpath(resolve(cwd));
	} catch {
		realRoot = null;
	}

	const pushMapItem = async (rel: string, abs: string) => {
		const normalized = normalizeVaultPath(rel);
		if (!normalized || seen.has(normalized) || isPrivateVaultPath(normalized)) return;
		const ext = extname(normalized).toLowerCase();
		if (!MAP_IMAGE_EXTS.has(ext)) return;
		seen.add(normalized);
		try {
			const info = await stat(abs);
			if (!info.isFile()) return;
			const name = basename(normalized, ext);
			const yearMatch = name.match(/(?:^|[-_\s])([^\-_]*?(?:年|春|夏|秋|冬|纪|回合|T\d+)[^\-_]*)/);
			items.push({
				id: normalized,
				name,
				relPath: normalized,
				assetUrl: buildWenyouAssetUrl(cwd, normalized, Math.trunc(info.mtimeMs)),
				ext,
				...(yearMatch?.[1] ? { yearLabel: yearMatch[1].trim() } : {}),
				sizeBytes: info.size,
				modifiedAt: info.mtimeMs,
			});
		} catch {
			// ignore unreadable or locked map image
		}
	};

	for (const root of searchRoots) {
		const files = await walkRelativeFiles(cwd, root);
		for (const rel of files) {
			await pushMapItem(rel, join(cwd, rel));
		}
	}

	// 补充扫描工作区根目录顶层直属图片（非递归，跳过符号链接越界、private 与 .wenyou）
	try {
		const rootEntries = await readdir(cwd, { withFileTypes: true });
		for (const entry of rootEntries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (
				entry.name === "private" ||
				entry.name === ".wenyou" ||
				entry.name === "node_modules" ||
				entry.name === ".git"
			) {
				continue;
			}
			if (entry.isDirectory()) continue;
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const ext = extname(entry.name).toLowerCase();
			if (!MAP_IMAGE_EXTS.has(ext)) continue;
			try {
				const realTarget = await resolveRealPathInsideWorkspace(cwd, entry.name);
				if (realRoot) {
					const realRel = normalizeVaultPath(relative(realRoot, realTarget));
					if (isPrivateVaultPath(realRel)) continue;
				}
				await pushMapItem(entry.name, realTarget);
			} catch {
				// 跳过越界符号链接或不可读文件
			}
		}
	} catch {
		// ignore unreadable workspace root
	}

	const bucketOf = (relPath: string): number => {
		if (relPath.startsWith("05-沙盘与图集/")) return 0;
		if (relPath.startsWith("maps/") || relPath.startsWith("assets/maps/")) return 1;
		if (relPath.startsWith("01-设定与国力实册/")) return 2;
		return 3;
	};
	return items.sort((a, b) => {
		const diff = bucketOf(a.relPath) - bucketOf(b.relPath);
		return diff !== 0 ? diff : a.relPath.localeCompare(b.relPath);
	});
}
