import { randomUUID } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { copyFile, mkdir, open, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import {
	assertPathInsideWorkspace,
	createExecutionHandlers,
	decodeChatTextBuffer,
	inferGroupMeta,
	isPrivateVaultPath,
	normalizeVaultPath,
	type PiBackend,
	parseChatExport,
	resolveRealPathInsideWorkspace,
	retargetPolicyDocxFont,
} from "@percho/backend";
import { IpcChannels, WENYOU_CHANNELS, WENYOU_DESKTOP_CHANNELS } from "@percho/shared";
import { app, BrowserWindow, dialog, shell } from "electron";
import { registerAllowedAssetWorkspace } from "../wenyou-protocol";
import { probeLocalSandbox } from "../wenyou-sandbox-probe";
import { createWorldDirectory, defaultWorldsRootDir, ensureDemoCampaign } from "../wenyou-world-dir";
import { registerInvokeHandlers } from "./invoke";
import { sendToRenderer } from "./send";

const ALLOWED_IMPORT_MAP_EXTS = new Set([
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
	".json",
	".map",
]);

const AUTO_SAVED_SANDBOX_REL_PATH = "05-沙盘与图集/active-sandbox.json";
const CHAT_EXPORT_LIMIT_BYTES = 64 * 1024 * 1024;
const CHAT_PREVIEW_COUNT = 4;
const CHAT_COUNT_LIMIT_BYTES = 512 * 1024;

function truncateCodePoints(value: string, limit: number, suffix = ""): string {
	if (value.length <= limit) return value;
	let count = 0;
	let result = "";
	for (const point of value) {
		if (count === limit) return result + suffix;
		result += point;
		count++;
	}
	return value;
}

// A large JSON export may end mid-record in the bounded preview buffer. Only
// show complete objects from the messages array, never count partial lines.
function chatPreviewText(bytes: Buffer, ext: string, truncated: boolean): string {
	const text = decodeChatTextBuffer(bytes, { truncated });
	if (truncated && ext === ".json") {
		const start = /(?:^\s*|"(?:messages|records)"\s*:\s*)\[/.exec(text);
		if (start) {
			const body = text.slice(start.index + start[0].length);
			const last = [...body.matchAll(/}\s*,\s*(?=\{|$)/g)].at(-1);
			if (last) return "[" + body.slice(0, last.index + 1) + "]";
		}
	}
	return text;
}

async function chooseChatExports(): Promise<string[]> {
	const window = BrowserWindow.getAllWindows()[0];
	const options: Electron.OpenDialogOptions = {
		title: "选择已导出的 QQ 群聊记录",
		filters: [{ name: "聊天导出文件", extensions: ["txt", "json", "jsonl"] }],
		properties: ["openFile", "multiSelections"],
	};
	const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
	return result.canceled ? [] : result.filePaths;
}

function stripControlChars(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; i += 1) {
		const code = input.charCodeAt(i);
		out += code < 32 ? "-" : input[i];
	}
	return out;
}

/** 清洗另存为 `.docx` 的默认文件名：去除跨平台非法路径字符、保留合法中英文并兜底保留名 */
export function sanitizeDocxFileName(rawName: string | undefined, fallback = "国策文书.docx"): string {
	const trimmed = (rawName ?? "").trim();
	const withoutExt = trimmed.replace(/\.docx$/i, "");
	const cleaned = stripControlChars(withoutExt)
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s*-\s*/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[\s.-]+|[\s.-]+$/g, "")
		.slice(0, 100)
		.replace(/[\s.]+$/g, "");
	if (!cleaned) return fallback;
	const safeStem = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned) ? `${cleaned}-doc` : cleaned;
	return `${safeStem}.docx`;
}

function sanitizeImportedStem(rawStem: string): string {
	const cleaned = rawStem
		.trim()
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/^\.+|\.+$/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.slice(0, 80);
	if (!cleaned) return "imported-map";
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return `${cleaned}-map`;
	return cleaned;
}

/** 校验并将工作区内的地图或快照文件移入系统回收站（严禁物理 unlink 硬删） */
export async function trashMapAssetDialogInWorkspace({
	cwd,
	relPath,
	silent = false,
}: {
	cwd: string;
	relPath: string;
	silent?: boolean;
}): Promise<{ trashed: boolean; relPath: string }> {
	const normalized = normalizeVaultPath(relPath);
	if (!normalized || normalized.split("/").includes("..") || isPrivateVaultPath(normalized)) {
		throw new Error("仅允许删除工作区内非私有目录的地图或快照文件");
	}
	const ext = extname(normalized).toLowerCase();
	if (!ALLOWED_IMPORT_MAP_EXTS.has(ext)) {
		throw new Error(`不支持删除该扩展名的文件：${ext || "(无)"}`);
	}

	const allowSilent = silent === true && normalized === AUTO_SAVED_SANDBOX_REL_PATH;
	const realRoot = await realpath(resolve(cwd));
	let realTarget: string;
	try {
		realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
	} catch (error) {
		if (allowSilent && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { trashed: false, relPath: normalized };
		}
		throw error;
	}
	const realRel = normalizeVaultPath(relative(realRoot, realTarget));
	if (
		!realRel ||
		realRel.split("/").includes("..") ||
		isPrivateVaultPath(realRel) ||
		!ALLOWED_IMPORT_MAP_EXTS.has(extname(realTarget).toLowerCase())
	) {
		throw new Error("目标地图文件越界或位于受限目录");
	}
	const info = await stat(realTarget);
	if (!info.isFile()) {
		throw new Error("目标路径不是普通文件，无法移入回收站");
	}

	if (!(allowSilent && realRel === AUTO_SAVED_SANDBOX_REL_PATH)) {
		const window = BrowserWindow.getAllWindows()[0];
		const options: Electron.MessageBoxOptions = {
			type: "warning",
			buttons: ["移入回收站", "取消"],
			defaultId: 0,
			cancelId: 1,
			noLink: true,
			title: "删除地图文件",
			message: `确认删除地图「${basename(realTarget)}」？`,
			detail: "文件将移入系统回收站（废纸篓），需要时仍可从回收站恢复。",
		};
		const { response } = window
			? await dialog.showMessageBox(window, options)
			: await dialog.showMessageBox(options);
		if (response !== 0) {
			return { trashed: false, relPath: realRel };
		}
	}

	await shell.trashItem(realTarget);
	sendToRenderer(IpcChannels.WenyouCanvasEvent, {
		kind: "workspace_changed",
		cwd,
		reason: "map_file_trashed",
	});
	return { trashed: true, relPath: realRel };
}

/** 文游领域 IPC：执行域全部委派 createExecutionHandlers，本机原生域处理导出对话框与目录定位 */
export function registerWenyouIpc(backend: PiBackend): void {
	let privatePreviewInFlight = false;
	let selectedChatExport: {
		id: string;
		files: Array<{ path: string; file: Stats }>;
		world?: { cwd: string; real: string; stat: Stats };
	} | null = null;
	const executionHandlers = createExecutionHandlers(backend);
	registerInvokeHandlers(WENYOU_CHANNELS, {
		...executionHandlers,
		wenyouInitCampaign: async (args) => {
			const overview = await executionHandlers.wenyouInitCampaign(args);
			registerAllowedAssetWorkspace(args.cwd);
			return overview;
		},
	});

	registerInvokeHandlers(WENYOU_DESKTOP_CHANNELS, {
		wenyouExportDocxDialog: async ({ cwd, relPath, defaultName, font }) => {
			const normalized = normalizeVaultPath(relPath);
			if (isPrivateVaultPath(normalized) || extname(normalized).toLowerCase() !== ".docx") {
				throw new Error("仅允许导出工作区内非私有目录的 .docx 文书文件");
			}
			const sourceReal = await resolveRealPathInsideWorkspace(cwd, normalized);
			const realRoot = await realpath(resolve(cwd));
			const realRel = normalizeVaultPath(relative(realRoot, sourceReal));
			if (
				!realRel ||
				realRel.split("/").includes("..") ||
				isPrivateVaultPath(realRel) ||
				extname(sourceReal).toLowerCase() !== ".docx"
			) {
				throw new Error("仅允许导出工作区内非私有目录的 .docx 文书文件");
			}
			const window = BrowserWindow.getAllWindows()[0];
			const fallbackName = sanitizeDocxFileName(basename(sourceReal), "国策文书.docx");
			const options: Electron.SaveDialogOptions = {
				defaultPath: sanitizeDocxFileName(defaultName, fallbackName),
				filters: [{ name: "Word Document (.docx)", extensions: ["docx"] }],
			};
			const result = window
				? await dialog.showSaveDialog(window, options)
				: await dialog.showSaveDialog(options);
			if (result.canceled || !result.filePath) return null;
			if (font === "simsun") {
				const handle = await open(sourceReal, "r");
				let raw: Buffer;
				try {
					const source = await handle.stat();
					if (!source.isFile() || source.size > 32 * 1024 * 1024) {
						throw new Error("宋体兼容导出仅支持不超过 32 MiB 的 Word 文件");
					}
					raw = await handle.readFile();
				} finally {
					await handle.close();
				}
				await writeFile(result.filePath, retargetPolicyDocxFont(raw, "simsun"));
			} else {
				await copyFile(sourceReal, result.filePath);
			}
			return result.filePath;
		},

		wenyouRevealFile: async ({ cwd, relPath }) => {
			const normalized = normalizeVaultPath(relPath);
			const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
			shell.showItemInFolder(realTarget);
		},

		wenyouGetDefaultWorldsDir: async () => defaultWorldsRootDir(),

		wenyouOpenDemoCampaign: async () => {
			const source = app.isPackaged
				? join(process.resourcesPath, "demo-campaign")
				: join(__dirname, "../../../../fixtures/demo-campaign");
			const cwd = await ensureDemoCampaign(source);
			registerAllowedAssetWorkspace(cwd);
			return cwd;
		},

		wenyouCreateWorldDir: async (args) => {
			const source = selectedChatExport;
			if (args?.chatExportId && source?.id !== args.chatExportId)
				throw new Error("请重新选择要导入的群聊文件");
			const created = await createWorldDirectory({
				worldTitle: args?.worldTitle,
				parentDir: args?.parentDir,
			});
			if (source && source.id === args?.chatExportId) {
				const real = await realpath(created.cwd);
				source.world = { cwd: created.cwd, real, stat: await stat(real) };
			}
			registerAllowedAssetWorkspace(created.cwd);
			return created;
		},

		wenyouPickChatExport: async (args) => {
			const paths = args === undefined ? await chooseChatExports() : args.files;
			if (!Array.isArray(paths)) throw new Error("请拖入本机聊天记录文件");
			if (!paths.length) return null;
			const files: Array<{ path: string; file: Stats }> = [];
			const previews: string[] = [];
			const messages: Array<{ sender: string; timestamp: string; text: string }> = [];
			let totalCount: number | undefined = 0;
			const names = new Set<string>();
			for (const path of new Set(paths)) {
				if (typeof path !== "string" || !isAbsolute(path)) throw new Error("请拖入本机聊天记录文件");
				const name = basename(path);
				if (!/\.(txt|jsonl?)$/i.test(name) || /^key[_-]?map\.json$/i.test(name))
					throw new Error("请选择 QQ 聊天记录文件（.txt / .json / .jsonl）");
				if (names.has(name.toLowerCase())) throw new Error("所选文件有重名，请改名后再选");
				names.add(name.toLowerCase());
				const input = await open(path, "r");
				try {
					const meta = await input.stat();
					if (!meta.isFile() || !meta.size) throw new Error("所选文件没有聊天内容");
					if (meta.size > CHAT_EXPORT_LIMIT_BYTES) throw new Error("有文件大于 64 MB，请分段导出后再选");
					const bytes = Buffer.alloc(meta.size <= CHAT_COUNT_LIMIT_BYTES ? meta.size : 8192);
					const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
					const ext = extname(name).toLowerCase();
					const truncated = bytesRead !== meta.size;
					const content = chatPreviewText(bytes.subarray(0, bytesRead), ext, truncated);
					const preview = truncateCodePoints(content.trim(), 1200);
					if (!preview || preview.includes("\0")) throw new Error("所选文件不是可读的群聊文本");
					const remaining = Math.min(
						CHAT_PREVIEW_COUNT - messages.length,
						Math.ceil(CHAT_PREVIEW_COUNT / paths.length),
					);
					if (truncated) totalCount = undefined;
					if (remaining > 0 || totalCount !== undefined) {
						const parsed = parseChatExport(content, ext, inferGroupMeta(name));
						// Count parsed records, before the importer's cross-file duplicate filtering.
						if (!parsed.length) totalCount = undefined;
						else if (totalCount !== undefined) totalCount += parsed.length;
						for (const { record } of parsed.slice(0, remaining)) {
							const { sender, timestamp, text } = record;
							messages.push({
								sender: truncateCodePoints(sender, 80),
								timestamp: truncateCodePoints(timestamp, 40),
								text: truncateCodePoints(text, 300, "…"),
							});
						}
					}
					files.push({ path, file: meta });
					if (previews.length < CHAT_PREVIEW_COUNT) {
						previews.push(paths.length === 1 ? preview : name + "\n" + truncateCodePoints(preview, 300));
					}
				} finally {
					await input.close();
				}
			}
			const id = randomUUID();
			selectedChatExport = { id, files };
			return {
				id,
				name: files.length === 1 ? basename(files[0]!.path) : files.length + " 个聊天记录文件",
				preview: previews.join("\n\n"),
				messages,
				...(totalCount !== undefined ? { totalCount } : {}),
			};
		},

		wenyouStageChatExport: async ({ cwd, id }) => {
			const source = selectedChatExport;
			if (!source || source.id !== id || source.world?.cwd !== cwd) {
				throw new Error("请重新选择要导入的群聊文件");
			}
			const dirName = "00-群聊收集";
			const realRoot = await realpath(resolve(cwd));
			const worldStat = await stat(realRoot);
			const directory = await resolveRealPathInsideWorkspace(cwd, dirName);
			if (
				realRoot !== source.world.real ||
				worldStat.dev !== source.world.stat.dev ||
				worldStat.ino !== source.world.stat.ino ||
				relative(realRoot, directory) !== dirName
			) {
				throw new Error("世界目录已变化，未导入文件");
			}
			const staged: string[] = [];
			try {
				for (const item of source.files) {
					const input = await open(item.path, "r");
					try {
						const sameFile = async () => {
							const current = await input.stat();
							return (
								current.isFile() &&
								current.dev === item.file.dev &&
								current.ino === item.file.ino &&
								current.size === item.file.size &&
								current.mtimeMs === item.file.mtimeMs &&
								current.ctimeMs === item.file.ctimeMs
							);
						};
						if (!(await sameFile())) throw new Error("文件在预览后发生变化，请重新选择");
						const target = join(directory, basename(item.path));
						const output = await open(target, "wx");
						staged.push(target);
						try {
							await pipeline(
								input.createReadStream({ autoClose: false, start: 0, end: item.file.size - 1 }),
								output.createWriteStream(),
							);
							if (!(await sameFile())) throw new Error("文件在导入时发生变化，请重新选择");
						} finally {
							await output.close();
						}
					} finally {
						await input.close();
					}
				}
				if (selectedChatExport === source) selectedChatExport = null;
			} catch (error) {
				await Promise.all(staged.map((target) => unlink(target)));
				throw error;
			}
		},

		wenyouNtqqGetStatus: async () => backend.wenyou.ntqq.getStatus(),

		wenyouNtqqSaveConfig: async (patch) => backend.wenyou.ntqq.saveConfig(patch),

		wenyouNtqqPickDbDir: async () => {
			const window = BrowserWindow.getAllWindows()[0];
			const options: Electron.OpenDialogOptions = {
				title: "选择本机 QQ 数据目录（nt_db / nt_qq / QQ号目录均可）",
				message: "选择本机 QQ 数据目录（nt_db / nt_qq / QQ号目录均可）",
				properties: ["openDirectory", "showHiddenFiles"],
			};
			const result = window
				? await dialog.showOpenDialog(window, options)
				: await dialog.showOpenDialog(options);
			return result.canceled ? null : (result.filePaths[0] ?? null);
		},

		wenyouNtqqPickKeyMap: async () => {
			const window = BrowserWindow.getAllWindows()[0];
			const options: Electron.OpenDialogOptions = {
				title: "选择 NTQQ 解密密钥文件（key_map.json）",
				message: "选择 NTQQ 解密密钥文件（key_map.json）",
				filters: [{ name: "JSON 文件", extensions: ["json"] }],
				properties: ["openFile", "showHiddenFiles"],
			};
			const result = window
				? await dialog.showOpenDialog(window, options)
				: await dialog.showOpenDialog(options);
			return result.canceled ? null : (result.filePaths[0] ?? null);
		},

		wenyouNtqqExtractKey: async (args) => backend.wenyou.ntqq.extractKey(args?.qqUin),

		wenyouNtqqListGroups: async (args) => backend.wenyou.ntqq.listGroups(args),

		wenyouNtqqPreviewPrivate: async (args, event) => {
			if (!event || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame) {
				throw new Error("只能在司命本机设置中查看私聊");
			}
			const window = BrowserWindow.fromWebContents(event.sender);
			if (!window?.isFocused() || privatePreviewInFlight) return null;
			const { peer, start, end } = args ?? {};
			if (
				typeof peer !== "string" ||
				!/^[1-9][0-9]{4,10}$/.test(peer) ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start <= 0 ||
				end <= start ||
				end - start > 604800 ||
				end > Math.floor(Date.now() / 1000) + 60
			) {
				throw new Error("请选择一个联系人及不超过七天的已过去时间");
			}
			privatePreviewInFlight = true;
			try {
				const time = (ts: number) => new Date(ts * 1000).toLocaleString();
				const { response } = await dialog.showMessageBox(window, {
					type: "question",
					title: "预览 QQ 私聊",
					message: "只在这台电脑查看这段私聊？",
					detail: `联系人 QQ：${peer}\n${time(start)} 至 ${time(end)}\n最多 60 条，不写入世界资料，不发送给模型。`,
					buttons: ["取消", "查看"],
					cancelId: 0,
					defaultId: 0,
				});
				if (response !== 1 || event.sender.isDestroyed()) return null;
				return await backend.wenyou.ntqq.previewPrivate({ peer, start, end });
			} finally {
				privatePreviewInFlight = false;
			}
		},

		wenyouNtqqGetCampaignBindings: async ({ cwd }) => backend.wenyou.ntqq.getCampaignBindings(cwd),

		wenyouNtqqSaveCampaignBindings: async ({ cwd, bindings }) =>
			backend.wenyou.ntqq.saveCampaignBindings(cwd, bindings),

		wenyouNtqqSyncCampaign: async ({ cwd, groupId, limit, force, since }) =>
			backend.wenyou.syncNtqqCampaign(cwd, { groupId, limit, force, since }),

		wenyouProbeSandbox: ({ url, timeoutMs }) => probeLocalSandbox(url, timeoutMs),

		wenyouImportMapFileDialog: async ({ cwd }) => {
			const window = BrowserWindow.getAllWindows()[0];
			const options: Electron.OpenDialogOptions = {
				title: "导入地图图片或沙盘快照到 05-沙盘与图集/",
				filters: [
					{
						name: "地图与沙盘文件",
						extensions: [
							"png",
							"jpg",
							"jpeg",
							"jfif",
							"webp",
							"avif",
							"svg",
							"gif",
							"bmp",
							"tif",
							"tiff",
							"json",
							"map",
						],
					},
					{ name: "沙盘工程与底图 (.json / .map)", extensions: ["json", "map"] },
					{
						name: "静态地图图片",
						extensions: ["png", "jpg", "jpeg", "jfif", "webp", "avif", "svg", "gif", "bmp", "tif", "tiff"],
					},
				],
				properties: ["openFile"],
			};
			const result = window
				? await dialog.showOpenDialog(window, options)
				: await dialog.showOpenDialog(options);
			if (result.canceled || !result.filePaths[0]) return null;

			const sourcePath = result.filePaths[0];
			const rawExt = extname(sourcePath);
			const ext = rawExt.toLowerCase();
			if (!ALLOWED_IMPORT_MAP_EXTS.has(ext)) {
				throw new Error(`不支持的地图文件扩展名：${ext || "(无)"}`);
			}

			const atlasDirRel = "05-沙盘与图集";
			const atlasDirAbs = assertPathInsideWorkspace(cwd, atlasDirRel);
			await mkdir(atlasDirAbs, { recursive: true });
			const realAtlasDir = await resolveRealPathInsideWorkspace(cwd, atlasDirRel);
			const realRoot = await realpath(resolve(cwd));
			const realAtlasRel = normalizeVaultPath(relative(realRoot, realAtlasDir));
			if (!realAtlasRel || realAtlasRel.split("/").includes("..") || isPrivateVaultPath(realAtlasRel)) {
				throw new Error("目标地图目录越界或位于受限目录");
			}

			const rawBaseName = basename(sourcePath);
			const rawStem = rawExt ? rawBaseName.slice(0, -rawExt.length) : rawBaseName;
			const baseStem = sanitizeImportedStem(rawStem);
			let candidateName = `${baseStem}${ext}`;
			let suffix = 2;
			while (existsSync(join(realAtlasDir, candidateName))) {
				candidateName = `${baseStem}-${suffix}${ext}`;
				suffix += 1;
			}

			const relPath = normalizeVaultPath(`${atlasDirRel}/${candidateName}`);
			if (isPrivateVaultPath(relPath)) {
				throw new Error("目标路径不允许写入受限目录");
			}
			assertPathInsideWorkspace(cwd, relPath);
			const destAbs = join(realAtlasDir, candidateName);
			await copyFile(sourcePath, destAbs);
			registerAllowedAssetWorkspace(cwd);
			sendToRenderer(IpcChannels.WenyouCanvasEvent, {
				kind: "workspace_changed",
				cwd,
				reason: "map_file_imported",
			});
			return { relPath, name: candidateName.slice(0, -ext.length) };
		},

		wenyouTrashMapAssetDialog: async ({ cwd, relPath, silent }) =>
			trashMapAssetDialogInWorkspace({ cwd, relPath, silent }),
	});
}
