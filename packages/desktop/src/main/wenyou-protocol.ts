import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isPrivateVaultPath, normalizeVaultPath, resolveRealPathInsideWorkspace } from "@percho/backend";
import {
	isLoopbackOrPrivateLanHostname,
	WENYOU_ASSET_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
} from "@percho/shared";
import { app, nativeImage, net, protocol } from "electron";

const execFileAsync = promisify(execFile);
const PREVIEW_MAX_EDGE = 4096;
const PREVIEW_TIMEOUT_MS = 30_000;
const inflightPreviews = new Map<string, Promise<string | null>>();

export const WENYOU_ASSET_MIME_MAP: Readonly<Record<string, string>> = {
	".svg": "image/svg+xml; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".jfif": "image/jpeg",
	".webp": "image/webp",
	".avif": "image/avif",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".tif": "image/tiff",
	".tiff": "image/tiff",
};

export const WENYOU_SANDBOX_MIME_MAP: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
};

/** 随包文游技能目录：dev 态读 packages/desktop/resources/wenyou-skills，packaged 态读 resources/wenyou-skills */
export function wenyouSkillsDir(): string {
	return app.isPackaged
		? join(process.resourcesPath, "wenyou-skills")
		: join(__dirname, "../../resources/wenyou-skills");
}

/** 随包本机 NTQQ 只读 VFS 资源目录：dev 态读 packages/desktop/resources/ntqq-vfs，packaged 态读 resources/ntqq-vfs */
export function wenyouNtqqAssetsDir(): string {
	return app.isPackaged
		? join(process.resourcesPath, "ntqq-vfs")
		: join(__dirname, "../../resources/ntqq-vfs");
}

/** 随包内置 Pixi 动态沙盘构建产物目录：dev 态读 packages/desktop/resources/pixi-sandbox，packaged 态读 resources/pixi-sandbox */
export function wenyouSandboxDir(): string {
	return app.isPackaged
		? join(process.resourcesPath, "pixi-sandbox")
		: join(__dirname, "../../resources/pixi-sandbox");
}

export type WenyouFileFetcher = (fileUrl: string) => Promise<Response>;

export type WenyouAssetRequest = Pick<Request, "url" | "method"> & {
	headers?: Pick<Headers, "get">;
};

const allowedAssetWorkspaces = new Set<string>();

function normalizeWorkspaceRegistryKey(realRoot: string): string {
	const cleaned = resolve(realRoot).replace(/[\\/]+$/, "");
	return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

/**
 * 拦截把战役内部私有目录（`<campaign>/private`、`<campaign>/.wenyou` 及其子目录）直接作为 `cwd` 传入的绕过尝试。
 */
export function isPrivateWorkspaceRoot(realRoot: string): boolean {
	const base = basename(realRoot).toLowerCase();
	if (base === "private" || base === ".wenyou") return true;

	let prev = realRoot;
	let cursor = dirname(realRoot);
	while (cursor && cursor !== prev) {
		if (existsSync(join(cursor, "manifest.json")) || existsSync(join(cursor, ".wenyou"))) {
			const rel = normalizeVaultPath(relative(cursor, realRoot));
			if (rel && isPrivateVaultPath(rel)) return true;
		}
		prev = cursor;
		cursor = dirname(cursor);
	}
	return false;
}

/** 判断指定真实根目录是否为合法文游战役目录（存在 `manifest.json` 或 `.wenyou` 目录） */
export function isWenyouCampaignRoot(realRoot: string): boolean {
	return existsSync(join(realRoot, "manifest.json")) || existsSync(join(realRoot, ".wenyou"));
}

const MAX_REGISTERED_ASSET_WORKSPACES = 256;

/**
 * 登记允许经 `wenyou-asset://` 读取的合法工作区：
 * 默认必须同时满足「存在目录」「非私有/内部目录」「本身是合法文游战役目录（manifest.json 或 .wenyou）」；
 * 仅在显式用户交互授权路径（`allowNonCampaign: true`）下才允许登记非战役目录。
 */
export function registerAllowedAssetWorkspace(
	cwd: string | null | undefined,
	options?: { allowNonCampaign?: boolean },
): string | null {
	const trimmed = cwd?.trim();
	if (!trimmed) return null;
	let realRoot: string;
	try {
		realRoot = realpathSync(resolve(trimmed));
		if (!statSync(realRoot).isDirectory()) return null;
	} catch {
		return null;
	}
	if (isPrivateWorkspaceRoot(realRoot)) {
		return null;
	}
	if (!options?.allowNonCampaign && !isWenyouCampaignRoot(realRoot)) {
		return null;
	}
	const key = normalizeWorkspaceRegistryKey(realRoot);
	if (!allowedAssetWorkspaces.has(key) && allowedAssetWorkspaces.size >= MAX_REGISTERED_ASSET_WORKSPACES) {
		const oldest = allowedAssetWorkspaces.values().next().value;
		if (oldest) allowedAssetWorkspaces.delete(oldest);
	}
	allowedAssetWorkspaces.add(key);
	return realRoot;
}

/** 校验指定 `realRoot` 是否已登记为允许访问的 `wenyou-asset://` 工作区 */
export function isRegisteredAssetWorkspace(realRoot: string): boolean {
	if (!realRoot) return false;
	let canonical = realRoot;
	try {
		canonical = realpathSync(resolve(realRoot));
	} catch {
		canonical = resolve(realRoot);
	}
	return allowedAssetWorkspaces.has(normalizeWorkspaceRegistryKey(canonical));
}

/** 清空已登记的资产工作区白名单（供单测隔离使用） */
export function clearRegisteredAssetWorkspaces(): void {
	allowedAssetWorkspaces.clear();
}

export function isAllowedCorsOrigin(origin: string): boolean {
	if (origin === "file://" || origin.startsWith("file://")) {
		return true;
	}
	try {
		const parsed = new URL(origin);
		if (parsed.protocol === `${WENYOU_SANDBOX_PROTOCOL}:`) {
			return parsed.hostname.toLowerCase() === "app" && !parsed.port && !parsed.username && !parsed.password;
		}
		if (parsed.protocol === "app:" || parsed.protocol === "file:") {
			return true;
		}
		if (
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			!parsed.username &&
			!parsed.password &&
			isLoopbackOrPrivateLanHostname(parsed.hostname)
		) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function resolveCorsOriginHeader(request: WenyouAssetRequest): string | null {
	const rawOrigin = request.headers?.get?.("Origin") ?? request.headers?.get?.("origin");
	if (rawOrigin === null || rawOrigin === undefined || rawOrigin.trim() === "") {
		return `${WENYOU_SANDBOX_PROTOCOL}://app`;
	}
	const trimmed = rawOrigin.trim();
	return isAllowedCorsOrigin(trimmed) ? trimmed : null;
}

const WPF_RESIZE_SCRIPT =
	"$ErrorActionPreference='Stop'; Add-Type -AssemblyName PresentationCore,WindowsBase; " +
	"$fs=[IO.File]::OpenRead($env:SRC); try { " +
	"$dec=[Windows.Media.Imaging.BitmapDecoder]::Create($fs,[Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile,[Windows.Media.Imaging.BitmapCacheOption]::None); " +
	"$f=$dec.Frames[0]; $maxSide=[Math]::Max($f.PixelWidth,$f.PixelHeight); " +
	"$scale=if($maxSide -gt 4096){4096.0/$maxSide}else{1.0}; " +
	"$tb=New-Object Windows.Media.Imaging.TransformedBitmap($f,(New-Object Windows.Media.ScaleTransform($scale,$scale))); " +
	"$enc=New-Object Windows.Media.Imaging.JpegBitmapEncoder; $enc.QualityLevel=88; " +
	"$enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($tb)); " +
	"$out=[IO.File]::Create($env:DST); try { $enc.Save($out) } finally { $out.Close() } " +
	"} finally { $fs.Close() }";

/**
 * 读取光栅图片前 32 字节魔数，仅允许校准为白名单安全光栅图片 MIME（严禁识别或升格为任何 HTML/JS/文本类型），
 * 防止玩家误改图片后缀名（如实际 JPEG/BMP 改为 .png）配合 `X-Content-Type-Options: nosniff` 被解码器拒收。
 */
export async function detectRasterMimeFromHeader(filePath: string, fallbackMime: string): Promise<string> {
	if (fallbackMime.startsWith("image/svg+xml")) {
		return fallbackMime;
	}
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(filePath, "r");
		const buf = Buffer.alloc(32);
		const { bytesRead } = await handle.read(buf, 0, 32, 0);
		if (bytesRead >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
			return "image/png";
		}
		if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
			return "image/jpeg";
		}
		if (bytesRead >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
			return "image/gif";
		}
		if (bytesRead >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
			return "image/bmp";
		}
		if (bytesRead >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
			return "image/webp";
		}
		if (
			bytesRead >= 4 &&
			((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
				(buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
		) {
			return "image/tiff";
		}
		if (bytesRead >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
			const brand = buf.toString("ascii", 8, 12);
			if (brand === "avif" || brand === "avis") {
				return "image/avif";
			}
		}
		return fallbackMime;
	} catch {
		return fallbackMime;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function generatePreviewViaSystemDecoder(realTarget: string, tmpOutPath: string): Promise<boolean> {
	if (process.platform === "win32") {
		const env = { ...process.env, SRC: realTarget, DST: tmpOutPath };
		for (const shellExe of ["pwsh", "powershell"] as const) {
			try {
				await execFileAsync(shellExe, ["-NoProfile", "-NonInteractive", "-Command", WPF_RESIZE_SCRIPT], {
					env,
					timeout: PREVIEW_TIMEOUT_MS,
					windowsHide: true,
				});
				if (existsSync(tmpOutPath) && (await stat(tmpOutPath)).size > 0) {
					return true;
				}
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code === "ENOENT") continue;
				break;
			}
		}
		return false;
	}
	if (process.platform === "darwin") {
		try {
			await execFileAsync(
				"/usr/bin/sips",
				["-Z", String(PREVIEW_MAX_EDGE), "-s", "format", "jpeg", "--out", tmpOutPath, realTarget],
				{ timeout: PREVIEW_TIMEOUT_MS },
			);
			return existsSync(tmpOutPath) && (await stat(tmpOutPath)).size > 0;
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * 为超大尺寸光栅图（或 TIFF 等浏览器不可直解格式）生成最长边 `<= 4096` 的磁盘缓存预览图：
 * 1) 先试 Electron `nativeImage.createFromPath`；
 * 2) 超出 Chromium 位图上限时，Windows 回退 `.NET WPF PresentationCore` 流式缩放器，macOS 回退 `sips`。
 */
export async function getOrCreateMapPreview(
	realTarget: string,
	size: number,
	mtimeMs: number,
): Promise<string | null> {
	const cacheDir = join(tmpdir(), "siming-map-previews");
	const key = createHash("sha256").update(`${realTarget}:${size}:${mtimeMs}`).digest("hex").slice(0, 24);
	const cachePath = join(cacheDir, `${key}.jpg`);

	if (existsSync(cachePath)) {
		try {
			const cached = await stat(cachePath);
			if (cached.isFile() && cached.size > 0) return cachePath;
		} catch {
			// 缓存损坏或被清理，重新生成
		}
	}

	const existingJob = inflightPreviews.get(cachePath);
	if (existingJob) return existingJob;

	const job = (async (): Promise<string | null> => {
		const tmpOutPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
		try {
			await mkdir(cacheDir, { recursive: true });
			let generated = false;

			// 1) 优先尝试 Electron nativeImage（单测 mock 未提供时静默跳过）
			try {
				const img = nativeImage?.createFromPath?.(realTarget);
				if (img && !img.isEmpty()) {
					const dims = img.getSize();
					if (dims.width > 0 && dims.height > 0) {
						const resized =
							dims.width > PREVIEW_MAX_EDGE || dims.height > PREVIEW_MAX_EDGE
								? dims.width >= dims.height
									? img.resize({ width: PREVIEW_MAX_EDGE, quality: "best" })
									: img.resize({ height: PREVIEW_MAX_EDGE, quality: "best" })
								: img;
						const jpeg = resized.toJPEG(88);
						if (jpeg && jpeg.length > 0) {
							await writeFile(tmpOutPath, jpeg);
							generated = true;
						}
					}
				}
			} catch {
				// nativeImage 失败时继续走系统级解码器兜底
			}

			// 2) 回退系统级流式解码缩放器（绕过 Chromium 1 GiB 位图上限）
			if (!generated) {
				generated = await generatePreviewViaSystemDecoder(realTarget, tmpOutPath);
			}

			if (!generated || !existsSync(tmpOutPath)) return null;
			const outStat = await stat(tmpOutPath);
			if (!outStat.isFile() || outStat.size <= 0) return null;

			try {
				await rename(tmpOutPath, cachePath);
			} catch {
				if (existsSync(cachePath) && (await stat(cachePath)).size > 0) {
					await unlink(tmpOutPath).catch(() => undefined);
					return cachePath;
				}
				return null;
			}
			return cachePath;
		} catch {
			return null;
		} finally {
			if (existsSync(tmpOutPath)) {
				await unlink(tmpOutPath).catch(() => undefined);
			}
			inflightPreviews.delete(cachePath);
		}
	})();

	inflightPreviews.set(cachePath, job);
	return job;
}

/**
 * 处理单次 `wenyou-asset://vault?cwd=<encoded>&path=<encoded>` 请求（纯逻辑可单测）：
 * 1. 仅放行 GET / HEAD，严格校验 `wenyou-asset:` 协议与 `vault` 主机；
 * 2. 路径归一与 pre-check 拒绝 `..` 及 `private/` / `.wenyou/`；
 * 3. 拦截 `cwd` 直接指向私有目录/内部目录的绕过尝试；
 * 4. `realpath` 解析后复检目标落在工作区内、真实相对路径不命中 `private/` / `.wenyou/`、扩展名合法且为常规文件；
 * 5. 支持 `?preview=1` 超大图系统级降采样缓存兜底与文件头魔数 MIME 校准；
 * 6. 运行态默认采用 Node 原生文件流直传（避免 `net.fetch(file://)` 大文件缓冲问题），显式传入 `fetchFile` 时兼容单测注入。
 */
export async function handleWenyouAssetRequest(
	request: WenyouAssetRequest,
	fetchFile?: WenyouFileFetcher,
): Promise<Response> {
	const method = (request.method || "GET").toUpperCase();
	if (method !== "GET" && method !== "HEAD") {
		return new Response("method not allowed", { status: 405 });
	}
	try {
		const url = new URL(request.url);
		if (url.protocol !== `${WENYOU_ASSET_PROTOCOL}:`) {
			return new Response("invalid asset protocol", { status: 400 });
		}
		if (url.hostname.toLowerCase() !== "vault") {
			return new Response("invalid asset host", { status: 403 });
		}
		const cwd = url.searchParams.get("cwd")?.trim();
		const rawPath = url.searchParams.get("path")?.trim();
		if (!cwd || !rawPath) {
			return new Response("missing cwd or path", { status: 400 });
		}
		const normalized = normalizeVaultPath(rawPath);
		if (!normalized || normalized.split("/").includes("..") || isPrivateVaultPath(normalized)) {
			return new Response("forbidden asset path", { status: 403 });
		}
		const ext = extname(normalized).toLowerCase();
		const mime = WENYOU_ASSET_MIME_MAP[ext];
		if (!mime) {
			return new Response("unsupported asset extension", { status: 400 });
		}

		const realRoot = await realpath(resolve(cwd));
		if (
			isPrivateWorkspaceRoot(realRoot) ||
			(!isRegisteredAssetWorkspace(realRoot) && !isWenyouCampaignRoot(realRoot))
		) {
			return new Response("forbidden asset workspace", { status: 403 });
		}

		const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
		const realRel = normalizeVaultPath(relative(realRoot, realTarget));
		if (!realRel || realRel.split("/").includes("..") || isPrivateVaultPath(realRel)) {
			return new Response("forbidden asset path", { status: 403 });
		}
		const realExt = extname(realTarget).toLowerCase();
		const realMime = WENYOU_ASSET_MIME_MAP[realExt];
		if (!realMime) {
			return new Response("unsupported asset extension", { status: 403 });
		}
		const info = await stat(realTarget);
		if (!info.isFile()) {
			return new Response("asset is not a file", { status: 403 });
		}

		const corsOrigin = resolveCorsOriginHeader(request);
		const wantsPreview = url.searchParams.get("preview") === "1";
		const isRaster = realExt !== ".svg";

		let servePath = realTarget;
		let serveSize = info.size;
		let serveMime = realMime;
		let isPreviewResponse = false;

		if (wantsPreview && isRaster) {
			const previewPath = await getOrCreateMapPreview(realTarget, info.size, info.mtimeMs);
			if (!previewPath) {
				const errHeaders = new Headers({
					"Vary": "Origin",
					"X-Content-Type-Options": "nosniff",
					"Cache-Control": "no-cache",
				});
				if (corsOrigin) errHeaders.set("Access-Control-Allow-Origin", corsOrigin);
				return new Response("map preview unavailable", { status: 422, headers: errHeaders });
			}
			const previewInfo = await stat(previewPath);
			servePath = previewPath;
			serveSize = previewInfo.size;
			serveMime = "image/jpeg";
			isPreviewResponse = true;
		} else if (info.size > 0 && isRaster) {
			serveMime = await detectRasterMimeFromHeader(realTarget, realMime);
		}

		const headers = new Headers({
			"Content-Type": serveMime,
			"Vary": "Origin",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-cache",
			"Content-Length": String(serveSize),
		});
		if (isPreviewResponse) {
			headers.set("X-Siming-Map-Preview", "1");
		}
		if (corsOrigin) {
			headers.set("Access-Control-Allow-Origin", corsOrigin);
		}

		if (method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}

		if (fetchFile) {
			const upstream = await fetchFile(pathToFileURL(servePath).toString());
			return new Response(upstream.body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers,
			});
		}

		const stream = Readable.toWeb(createReadStream(servePath)) as unknown as ReadableStream;
		return new Response(stream, { status: 200, headers });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return new Response("asset not found", { status: 404 });
		return new Response(error instanceof Error ? error.message : "asset access denied", { status: 403 });
	}
}

function hasRawTraversalSegment(rawUrl: string): boolean {
	const schemeEnd = rawUrl.indexOf("://");
	if (schemeEnd === -1) return false;
	const afterScheme = rawUrl.slice(schemeEnd + 3);
	const slashIdx = afterScheme.indexOf("/");
	if (slashIdx === -1) return false;
	let rawPath = afterScheme.slice(slashIdx);
	const queryIdx = rawPath.search(/[?#]/);
	if (queryIdx !== -1) rawPath = rawPath.slice(0, queryIdx);
	if (rawPath.includes("\\") || /%5c/i.test(rawPath) || /%00/.test(rawPath)) return true;
	return rawPath.split("/").some((seg) => {
		const lower = seg.toLowerCase();
		return lower === ".." || lower === "%2e%2e" || lower === "%2e." || lower === ".%2e";
	});
}

/**
 * 处理单次 `wenyou-sandbox://app/<pathname>` 请求（纯逻辑可单测）：
 * 1. 仅放行 GET / HEAD，主机限定 `app`；
 * 2. 拦截原始与解码后的 `..`、反斜杠与空字节，默认 `/` 重写为 `index.html`；
 * 3. 经 `realpath(rootDir)` 与 `realpath(candidate)` 二次校验严防符号链接越界，校验 `stat.isFile()`；
 * 4. 显式映射静态资源 MIME（含 `.js`/`.mjs` -> `text/javascript; charset=utf-8`）并附 `X-Content-Type-Options: nosniff`。
 */
export async function handleWenyouSandboxRequest(
	request: Pick<Request, "url" | "method">,
	rootDir: string = wenyouSandboxDir(),
	fetchFile: WenyouFileFetcher = (fileUrl) => net.fetch(fileUrl),
): Promise<Response> {
	const method = (request.method || "GET").toUpperCase();
	if (method !== "GET" && method !== "HEAD") {
		return new Response("method not allowed", { status: 405 });
	}
	if (hasRawTraversalSegment(request.url)) {
		return new Response("forbidden sandbox path", { status: 403 });
	}
	try {
		const url = new URL(request.url);
		if (url.protocol !== `${WENYOU_SANDBOX_PROTOCOL}:`) {
			return new Response("invalid sandbox protocol", { status: 400 });
		}
		if (url.hostname && url.hostname.toLowerCase() !== "app") {
			return new Response("unknown sandbox host", { status: 404 });
		}
		let decodedPathname: string;
		try {
			decodedPathname = decodeURIComponent(url.pathname || "/");
		} catch {
			return new Response("invalid pathname encoding", { status: 400 });
		}
		if (decodedPathname.includes("\0") || decodedPathname.includes("\\")) {
			return new Response("forbidden sandbox path", { status: 403 });
		}
		const trimmed = decodedPathname.replace(/^\/+/, "");
		const relCandidate = !trimmed || trimmed.endsWith("/") ? `${trimmed}index.html` : trimmed;
		const segments = relCandidate.split("/").filter(Boolean);
		if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
			return new Response("forbidden sandbox path", { status: 403 });
		}

		const realRoot = await realpath(resolve(rootDir));
		const candidate = resolve(realRoot, segments.join("/"));
		const preRel = relative(realRoot, candidate);
		if (!preRel || preRel === ".." || preRel.startsWith("..") || isAbsolute(preRel)) {
			return new Response("forbidden sandbox path", { status: 403 });
		}

		const realTarget = await realpath(candidate);
		const realRel = relative(realRoot, realTarget).replace(/\\/g, "/");
		if (!realRel || realRel === ".." || realRel.startsWith("../") || isAbsolute(realRel)) {
			return new Response("forbidden sandbox path", { status: 403 });
		}

		const info = await stat(realTarget);
		if (!info.isFile()) {
			return new Response("sandbox asset is not a file", { status: 403 });
		}

		const ext = extname(realTarget).toLowerCase();
		const mime = WENYOU_SANDBOX_MIME_MAP[ext] ?? "application/octet-stream";
		const headers = new Headers({
			"Content-Type": mime,
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-cache",
			"Content-Length": String(info.size),
		});

		if (method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}

		const upstream = await fetchFile(pathToFileURL(realTarget).toString());
		return new Response(upstream.body, {
			status: upstream.status,
			statusText: upstream.statusText,
			headers,
		});
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return new Response("sandbox asset not found", { status: 404 });
		return new Response(error instanceof Error ? error.message : "sandbox access denied", { status: 403 });
	}
}

/** 注册受工作区 realpath 与私有目录隔离保护的 `wenyou-asset://` 协议 */
export function registerWenyouAssetProtocolHandler(): void {
	protocol.handle(WENYOU_ASSET_PROTOCOL, (request) => handleWenyouAssetRequest(request));
}

/** 注册内置 Pixi 沙盘静态资源 `wenyou-sandbox://` 协议 */
export function registerWenyouSandboxProtocolHandler(): void {
	protocol.handle(WENYOU_SANDBOX_PROTOCOL, (request) => handleWenyouSandboxRequest(request));
}
