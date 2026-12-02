import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWenyouAssetUrl } from "@percho/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: { isPackaged: false },
	net: { fetch: vi.fn() },
	protocol: { handle: vi.fn() },
}));

import {
	clearRegisteredAssetWorkspaces,
	handleWenyouAssetRequest,
	handleWenyouSandboxRequest,
	isAllowedCorsOrigin,
	isRegisteredAssetWorkspace,
	registerAllowedAssetWorkspace,
} from "./wenyou-protocol";

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wenyou-protocol-test-"));
	tempDirs.push(dir);
	await mkdir(join(dir, "05-沙盘与图集"), { recursive: true });
	await mkdir(join(dir, "private"), { recursive: true });
	await mkdir(join(dir, ".wenyou"), { recursive: true });
	return dir;
}

const localFileFetcher = async (fileUrl: string): Promise<Response> => {
	const data = await readFile(fileURLToPath(fileUrl));
	// 故意模拟 Windows 注册表返回错误 MIME，验证协议层是否强制覆写
	return new Response(new Uint8Array(data), {
		status: 200,
		headers: { "Content-Type": "text/plain" },
	});
};

afterEach(async () => {
	clearRegisteredAssetWorkspaces();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("wenyou-protocol (wenyou-asset://)", () => {
	it("为 .svg/.png/.webp 显式覆写标准 MIME 与安全响应头并支持带 v 版本参数的 URL", async () => {
		const cwd = await makeTempWorkspace();
		const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
		const pngBody = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const webpBody = Buffer.from("RIFF\x00\x00\x00\x00WEBP");

		await writeFile(join(cwd, "05-沙盘与图集", "campaign.svg"), svgBody, "utf8");
		await writeFile(join(cwd, "05-沙盘与图集", "front.png"), pngBody);
		await writeFile(join(cwd, "05-沙盘与图集", "theater.webp"), webpBody);

		const svgRes = await handleWenyouAssetRequest(
			{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/campaign.svg", 1700000001), method: "GET" },
			localFileFetcher,
		);
		expect(svgRes.status).toBe(200);
		expect(svgRes.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
		expect(svgRes.headers.get("access-control-allow-origin")).toBe("wenyou-sandbox://app");
		expect(svgRes.headers.get("vary")).toBe("Origin");
		expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(svgRes.headers.get("cache-control")).toBe("no-cache");
		expect(await svgRes.text()).toBe(svgBody);

		const pngRes = await handleWenyouAssetRequest(
			{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/front.png", 1700000002), method: "HEAD" },
			localFileFetcher,
		);
		expect(pngRes.status).toBe(200);
		expect(pngRes.headers.get("content-type")).toBe("image/png");
		expect(pngRes.headers.get("access-control-allow-origin")).toBe("wenyou-sandbox://app");
		expect(pngRes.headers.get("vary")).toBe("Origin");
		expect(pngRes.headers.get("content-length")).toBe(String(pngBody.length));
		expect(await pngRes.text()).toBe("");

		const webpRes = await handleWenyouAssetRequest(
			{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/theater.webp"), method: "GET" },
			localFileFetcher,
		);
		expect(webpRes.status).toBe(200);
		expect(webpRes.headers.get("content-type")).toBe("image/webp");
	});

	it("未传自定义 fetchFile 时走 Node 原生文件流读取，并通过文件头魔数校准错误后缀的 MIME", async () => {
		const cwd = await makeTempWorkspace();
		// 实际为 JPEG 魔数，但玩家误改为 .png 后缀
		const fakePngButJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
		await writeFile(join(cwd, "05-沙盘与图集", "renamed-as-png.png"), fakePngButJpeg);
		// 即使内容含 <script> 标签，魔数检测也不得将其识别为 HTML/JS
		await writeFile(join(cwd, "05-沙盘与图集", "weird.png"), Buffer.from("<script>alert(1)</script>"));
		// 支持 .jfif / .avif / .tif 扩展名
		await writeFile(join(cwd, "05-沙盘与图集", "photo.jfif"), fakePngButJpeg);

		const streamRes = await handleWenyouAssetRequest({
			url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/renamed-as-png.png"),
			method: "GET",
		});
		expect(streamRes.status).toBe(200);
		expect(streamRes.headers.get("content-type")).toBe("image/jpeg");
		expect(streamRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(Buffer.from(await streamRes.arrayBuffer())).toEqual(fakePngButJpeg);

		const weirdRes = await handleWenyouAssetRequest({
			url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/weird.png"),
			method: "GET",
		});
		expect(weirdRes.status).toBe(200);
		expect(weirdRes.headers.get("content-type")).toBe("image/png");

		const jfifRes = await handleWenyouAssetRequest({
			url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/photo.jfif"),
			method: "HEAD",
		});
		expect(jfifRes.status).toBe(200);
		expect(jfifRes.headers.get("content-type")).toBe("image/jpeg");
	});

	it("支持 ?preview=1 参数生成并缓存 JPEG 预览图（损坏图片返回 422 而非重传坏流）", async () => {
		const cwd = await makeTempWorkspace();
		// 1x1 合法 PNG 字节流
		const valid1x1Png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0YQAAAAASUVORK5CYII=",
			"base64",
		);
		await writeFile(join(cwd, "05-沙盘与图集", "valid-large.png"), valid1x1Png);
		await writeFile(join(cwd, "05-沙盘与图集", "corrupt.png"), Buffer.from("not-an-image"));

		const corruptRes = await handleWenyouAssetRequest({
			url: `${buildWenyouAssetUrl(cwd, "05-沙盘与图集/corrupt.png")}&preview=1`,
			method: "GET",
		});
		expect(corruptRes.status).toBe(422);

		if (process.platform === "win32" || process.platform === "darwin") {
			const previewRes = await handleWenyouAssetRequest({
				url: `${buildWenyouAssetUrl(cwd, "05-沙盘与图集/valid-large.png")}&preview=1`,
				method: "GET",
			});
			expect(previewRes.status).toBe(200);
			expect(previewRes.headers.get("content-type")).toBe("image/jpeg");
			expect(previewRes.headers.get("x-siming-map-preview")).toBe("1");
			const bytes = Buffer.from(await previewRes.arrayBuffer());
			expect(bytes[0]).toBe(0xff);
			expect(bytes[1]).toBe(0xd8);
		}
	});

	it("仅放行 GET / HEAD，拒绝 POST/DELETE", async () => {
		const cwd = await makeTempWorkspace();
		const res = await handleWenyouAssetRequest(
			{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/a.png"), method: "POST" },
			localFileFetcher,
		);
		expect(res.status).toBe(405);
	});

	it("拦截路径穿越、private/.wenyou 目录、非图片后缀、目录伪装与不存在文件", async () => {
		const cwd = await makeTempWorkspace();
		await writeFile(join(cwd, "private", "secret.png"), Buffer.from("secret"));
		await writeFile(join(cwd, ".wenyou", "internal.png"), Buffer.from("internal"));
		await writeFile(join(cwd, "05-沙盘与图集", "notes.json"), "{}");
		await mkdir(join(cwd, "05-沙盘与图集", "dir-as-image.png"), { recursive: true });

		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, "../outside.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, "private/secret.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, ".wenyou/internal.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/notes.json"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(400);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/dir-as-image.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/missing.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(404);
	});

	it("阻断工作区内指向 private/ 或工作区外的符号链接绕过", async () => {
		const cwd = await makeTempWorkspace();
		const outsideDir = await mkdtemp(join(tmpdir(), "wenyou-protocol-outside-"));
		tempDirs.push(outsideDir);

		const privateImg = join(cwd, "private", "gm-secret.png");
		const outsideImg = join(outsideDir, "outside.png");
		await writeFile(privateImg, Buffer.from("gm-only"));
		await writeFile(outsideImg, Buffer.from("outside"));

		const linkToPrivate = join(cwd, "05-沙盘与图集", "leak-private.png");
		const linkToOutside = join(cwd, "05-沙盘与图集", "leak-outside.png");
		let symlinkCreated = false;
		try {
			await symlink(privateImg, linkToPrivate, "file");
			await symlink(outsideImg, linkToOutside, "file");
			symlinkCreated = true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw error;
		}

		if (symlinkCreated) {
			expect(
				(
					await handleWenyouAssetRequest(
						{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/leak-private.png"), method: "GET" },
						localFileFetcher,
					)
				).status,
			).toBe(403);
			expect(
				(
					await handleWenyouAssetRequest(
						{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/leak-outside.png"), method: "GET" },
						localFileFetcher,
					)
				).status,
			).toBe(403);
		} else {
			// Windows 非提权环境下用目录联结（junction）验证同类 realpath 越界拦截
			const junctionToPrivate = join(cwd, "05-沙盘与图集", "priv-junction");
			await symlink(join(cwd, "private"), junctionToPrivate, "junction");
			expect(
				(
					await handleWenyouAssetRequest(
						{ url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/priv-junction/gm-secret.png"), method: "GET" },
						localFileFetcher,
					)
				).status,
			).toBe(403);
		}
	});

	it("校验协议与主机名、收口工作区白名单（拦截非战役普通目录与 private/.wenyou）并仅对回环/局域网与内置源回显 CORS Origin", async () => {
		const cwd = await makeTempWorkspace();
		const worldCampaign = await mkdtemp(join(tmpdir(), "wenyou-world-any-"));
		tempDirs.push(worldCampaign);
		await mkdir(join(worldCampaign, "05-沙盘与图集"), { recursive: true });
		await mkdir(join(worldCampaign, "private", "nested"), { recursive: true });
		await mkdir(join(worldCampaign, ".wenyou"), { recursive: true });
		await writeFile(join(worldCampaign, "manifest.json"), '{"worldId":"w1"}', "utf8");
		await writeFile(join(worldCampaign, "05-沙盘与图集", "map.png"), Buffer.from("png-data"));
		await writeFile(join(worldCampaign, "private", "secret.png"), Buffer.from("secret"));
		await writeFile(join(worldCampaign, "private", "nested", "deep.png"), Buffer.from("deep"));
		await writeFile(join(worldCampaign, ".wenyou", "internal.png"), Buffer.from("internal"));
		await writeFile(join(cwd, "05-沙盘与图集", "ok.png"), Buffer.from("ok-png"));

		// 未登记且无 manifest.json / .wenyou 的普通非战役目录（如桌面/系统目录）必须返回 403 forbidden asset workspace
		const nonCampaignDir = await mkdtemp(join(tmpdir(), "wenyou-plain-non-campaign-"));
		tempDirs.push(nonCampaignDir);
		await writeFile(join(nonCampaignDir, "desktop-photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		expect(isRegisteredAssetWorkspace(nonCampaignDir)).toBe(false);
		const plainBlockedRes = await handleWenyouAssetRequest(
			{ url: buildWenyouAssetUrl(nonCampaignDir, "desktop-photo.png"), method: "GET" },
			localFileFetcher,
		);
		expect(plainBlockedRes.status).toBe(403);
		expect(await plainBlockedRes.text()).toContain("forbidden asset workspace");

		// 私有目录与未显式授权的非战役普通目录默认一律拒绝登记
		expect(registerAllowedAssetWorkspace(join(worldCampaign, "private"))).toBeNull();
		expect(registerAllowedAssetWorkspace(join(worldCampaign, ".wenyou"))).toBeNull();
		expect(registerAllowedAssetWorkspace(nonCampaignDir)).toBeNull();
		expect(isRegisteredAssetWorkspace(nonCampaignDir)).toBe(false);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(nonCampaignDir, "desktop-photo.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(403);

		// 仅显式传入 allowNonCampaign: true（用户交互授权路径）时才可登记非战役目录
		expect(registerAllowedAssetWorkspace(nonCampaignDir, { allowNonCampaign: true })).not.toBeNull();
		expect(isRegisteredAssetWorkspace(nonCampaignDir)).toBe(true);
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(nonCampaignDir, "desktop-photo.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(200);

		// 合法战役目录（存在 manifest.json 或 .wenyou）无需重复登记即可读取非受限图片
		expect(
			(
				await handleWenyouAssetRequest(
					{ url: buildWenyouAssetUrl(worldCampaign, "05-沙盘与图集/map.png"), method: "GET" },
					localFileFetcher,
				)
			).status,
		).toBe(200);

		// 非法协议与非法 host 拦截
		expect(
			(
				await handleWenyouAssetRequest(
					{
						url: `http://vault?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent("05-沙盘与图集/ok.png")}`,
						method: "GET",
					},
					localFileFetcher,
				)
			).status,
		).toBe(400);
		expect(
			(
				await handleWenyouAssetRequest(
					{
						url: `wenyou-asset://evil?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent("05-沙盘与图集/ok.png")}`,
						method: "GET",
					},
					localFileFetcher,
				)
			).status,
		).toBe(403);

		// 将 private / .wenyou / private/nested 直接作为 cwd 传入时一律 403
		for (const [badCwd, rel] of [
			[join(worldCampaign, "private"), "secret.png"],
			[join(worldCampaign, ".wenyou"), "internal.png"],
			[join(worldCampaign, "private", "nested"), "deep.png"],
		] as const) {
			const res = await handleWenyouAssetRequest(
				{ url: buildWenyouAssetUrl(badCwd, rel), method: "GET" },
				localFileFetcher,
			);
			expect(res.status).toBe(403);
			expect(await res.text()).toContain("forbidden asset workspace");
		}

		// CORS Origin 校验：放行 wenyou-sandbox://app、app://、file://，以及回环与私有局域网 http(s)
		for (const allowedOrigin of [
			"wenyou-sandbox://app",
			"app://wenyou",
			"file://",
			"http://127.0.0.1:5173",
			"http://localhost:5174",
			"http://[::1]:5173",
			"http://10.0.0.5:5173",
			"http://172.16.0.8:5173",
			"http://192.168.1.50:5173",
			"http://169.254.1.2:5173",
			"https://sandbox.example.local:8443",
		]) {
			expect(isAllowedCorsOrigin(allowedOrigin)).toBe(true);
			const res = await handleWenyouAssetRequest(
				{
					url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/ok.png"),
					method: "HEAD",
					headers: new Headers({ Origin: allowedOrigin }),
				},
				localFileFetcher,
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
			expect(res.headers.get("vary")).toBe("Origin");
		}

		// 公网域名、公网 IP、非法 Origin 协议或非 app 的 sandbox host 不回显 ACAO
		for (const disallowedOrigin of [
			"https://evil.example",
			"http://8.8.8.8:5173",
			"http://172.32.0.1:5173",
			"http://evil.local.example:5173",
			"wenyou-sandbox://evil",
			"ftp://192.168.1.50",
			"javascript:alert(1)",
		]) {
			expect(isAllowedCorsOrigin(disallowedOrigin)).toBe(false);
			const badRes = await handleWenyouAssetRequest(
				{
					url: buildWenyouAssetUrl(cwd, "05-沙盘与图集/ok.png"),
					method: "HEAD",
					headers: new Headers({ Origin: disallowedOrigin }),
				},
				localFileFetcher,
			);
			expect(badRes.status).toBe(200);
			expect(badRes.headers.get("access-control-allow-origin")).toBeNull();
			expect(badRes.headers.get("vary")).toBe("Origin");
		}
	});
});

describe("wenyou-protocol (wenyou-sandbox://)", () => {
	async function makeTempSandboxRoot(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "wenyou-sandbox-proto-"));
		tempDirs.push(dir);
		await mkdir(join(dir, "assets"), { recursive: true });
		await writeFile(join(dir, "index.html"), "<!doctype html><html><body>sandbox</body></html>", "utf8");
		await writeFile(join(dir, "assets", "main.js"), "console.log('ok');", "utf8");
		await writeFile(join(dir, "assets", "worker.mjs"), "export const x = 1;", "utf8");
		await writeFile(join(dir, "assets", "style.css"), "body{margin:0}", "utf8");
		await writeFile(join(dir, "assets", "font.woff2"), Buffer.from("wOF2"));
		await writeFile(join(dir, "assets", "main.js.map"), '{"version":3}', "utf8");
		return dir;
	}

	it("将根路径重写为 index.html 并为 JS/MJS/CSS/WOFF2/MAP 等显式设置 MIME 与 nosniff", async () => {
		const root = await makeTempSandboxRoot();

		const rootRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/", method: "GET" },
			root,
			localFileFetcher,
		);
		expect(rootRes.status).toBe(200);
		expect(rootRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await rootRes.text()).toContain("sandbox");

		const jsRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/assets/main.js", method: "GET" },
			root,
			localFileFetcher,
		);
		expect(jsRes.status).toBe(200);
		expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");

		const mjsRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/assets/worker.mjs", method: "HEAD" },
			root,
			localFileFetcher,
		);
		expect(mjsRes.status).toBe(200);
		expect(mjsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(await mjsRes.text()).toBe("");

		const cssRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/assets/style.css", method: "GET" },
			root,
			localFileFetcher,
		);
		expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");

		const fontRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/assets/font.woff2", method: "GET" },
			root,
			localFileFetcher,
		);
		expect(fontRes.headers.get("content-type")).toBe("font/woff2");

		const mapRes = await handleWenyouSandboxRequest(
			{ url: "wenyou-sandbox://app/assets/main.js.map", method: "GET" },
			root,
			localFileFetcher,
		);
		expect(mapRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
	});

	it("仅放行 GET/HEAD，拦截非法主机、路径穿越、越界符号链接与缺失文件", async () => {
		const root = await makeTempSandboxRoot();
		const outside = await mkdtemp(join(tmpdir(), "wenyou-sandbox-outside-"));
		tempDirs.push(outside);
		await writeFile(join(outside, "secret.txt"), "top-secret", "utf8");

		expect(
			(await handleWenyouSandboxRequest({ url: "wenyou-sandbox://app/index.html", method: "POST" }, root, localFileFetcher))
				.status,
		).toBe(405);
		expect(
			(await handleWenyouSandboxRequest({ url: "wenyou-sandbox://evil/index.html", method: "GET" }, root, localFileFetcher))
				.status,
		).toBe(404);
		expect(
			(
				await handleWenyouSandboxRequest(
					{ url: "wenyou-sandbox://app/../secret.txt", method: "GET" },
					root,
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouSandboxRequest(
					{ url: "wenyou-sandbox://app/assets/%2e%2e/%2e%2e/secret.txt", method: "GET" },
					root,
					localFileFetcher,
				)
			).status,
		).toBe(403);
		expect(
			(
				await handleWenyouSandboxRequest(
					{ url: "wenyou-sandbox://app/assets/missing.js", method: "GET" },
					root,
					localFileFetcher,
				)
			).status,
		).toBe(404);

		// 验证符号链接或目录联结越界拦截
		const linkPath = join(root, "assets", "escape.txt");
		let fileLinkCreated = false;
		try {
			await symlink(join(outside, "secret.txt"), linkPath, "file");
			fileLinkCreated = true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== "EPERM" && code !== "EACCES") throw error;
		}
		if (fileLinkCreated) {
			expect(
				(
					await handleWenyouSandboxRequest(
						{ url: "wenyou-sandbox://app/assets/escape.txt", method: "GET" },
						root,
						localFileFetcher,
					)
				).status,
			).toBe(403);
		} else {
			const junctionPath = join(root, "assets", "escape-dir");
			await symlink(outside, junctionPath, "junction");
			expect(
				(
					await handleWenyouSandboxRequest(
						{ url: "wenyou-sandbox://app/assets/escape-dir/secret.txt", method: "GET" },
						root,
						localFileFetcher,
					)
				).status,
			).toBe(403);
		}
	});
});
