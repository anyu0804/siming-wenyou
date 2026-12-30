import dns from "node:dns";
import { once } from "node:events";
import http, { type RequestListener, type Server } from "node:http";
import https from "node:https";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertPublicUrl,
	FAKE_IP_CIDR,
	htmlToText,
	ipInCidr,
	isPublicIp,
	makeWebFetchTool,
	parseCidr,
} from "../src/tools/webfetch";
import { pinnedLookup } from "../src/tools/webfetch/ip-guard";

const PUBLIC_ADDR = [{ address: "1.2.3.4", family: 4 as const }];
const LOOPBACK = [{ address: "127.0.0.1", family: 4 as const }];

function stubDns(resolver: (hostname: string) => dns.LookupAddress[] | undefined) {
	const dnsAll: { lookup(host: string, options: dns.LookupAllOptions): Promise<dns.LookupAddress[]> } =
		dns.promises;
	return vi.spyOn(dnsAll, "lookup").mockImplementation(async (hostname, options) => {
		if (!options.all) throw new Error("Expected all addresses");
		const result = resolver(hostname);
		if (!result) throw new Error(`ENOTFOUND ${hostname}`);
		return result;
	});
}

describe("isPublicIp", () => {
	it("公网 IPv4/IPv6 放行", () => {
		expect(isPublicIp("1.2.3.4")).toBe(true);
		expect(isPublicIp("8.8.8.8")).toBe(true);
		expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
		expect(isPublicIp("2001:4860:4860::8888")).toBe(true);
	});

	it("私网/保留段拦截", () => {
		expect(isPublicIp("10.0.0.1")).toBe(false);
		expect(isPublicIp("172.16.0.1")).toBe(false);
		expect(isPublicIp("172.31.255.255")).toBe(false);
		expect(isPublicIp("192.168.1.1")).toBe(false);
		expect(isPublicIp("127.0.0.1")).toBe(false);
		expect(isPublicIp("169.254.169.254")).toBe(false);
		expect(isPublicIp("100.64.0.1")).toBe(false);
		expect(isPublicIp("224.0.0.1")).toBe(false);
		expect(isPublicIp("0.0.0.0")).toBe(false);
		expect(isPublicIp("::1")).toBe(false);
		expect(isPublicIp("::")).toBe(false);
		expect(isPublicIp("fe80::1")).toBe(false);
		expect(isPublicIp("fd00::1")).toBe(false);
		expect(isPublicIp("::ffff:7f00:1")).toBe(false);
		expect(isPublicIp("::ffff:0:7f00:1")).toBe(false);
		expect(isPublicIp("::ffff:102:304")).toBe(true);
		expect(isPublicIp("::ffff:0:c612:2d")).toBe(true); // 198.18.0.45 非私网（保留段由 FAKE_IP_CIDR 单独放行）
	});

	it("IPv6 组播与内嵌 v4 的转换形式", () => {
		expect(isPublicIp("ff02::1")).toBe(false); // ff00::/8 组播
		expect(isPublicIp("64:ff9b::7f00:1")).toBe(false); // NAT64 内嵌 127.0.0.1
		expect(isPublicIp("64:ff9b::127.0.0.1")).toBe(false); // 点分形式
		expect(isPublicIp("64:ff9b::102:304")).toBe(true); // NAT64 内嵌公网 v4
		expect(isPublicIp("::7f00:1")).toBe(false); // v4-compatible ::/96 = 127.0.0.1
		expect(isPublicIp("::102:304")).toBe(true); // v4-compatible 内嵌公网 v4
	});
});

describe("ipInCidr / parseCidr", () => {
	it("CIDR 匹配与边界", () => {
		const cidr = parseCidr("10.0.0.0/8");
		expect(ipInCidr("10.1.2.3", cidr)).toBe(true);
		expect(ipInCidr("11.0.0.1", cidr)).toBe(false);
		expect(ipInCidr("::ffff:10.0.0.1", cidr)).toBe(true);
		expect(ipInCidr("0:0:0:0:0:ffff:a00:1", cidr)).toBe(true);
		expect(ipInCidr("2001:4860::1", cidr)).toBe(false);
	});

	it("fake-ip 段命中 198.18/15（含十六进制 v4-mapped 形式）", () => {
		expect(ipInCidr("198.18.0.45", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("::ffff:198.18.0.45", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("::ffff:0:c612:2d", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("198.19.255.255", FAKE_IP_CIDR)).toBe(true);
		expect(ipInCidr("198.20.0.1", FAKE_IP_CIDR)).toBe(false);
		expect(ipInCidr("127.0.0.1", FAKE_IP_CIDR)).toBe(false);
	});

	it("非法 CIDR 抛错", () => {
		expect(() => parseCidr("10.0.0.0/33")).toThrow(/Invalid/);
		expect(() => parseCidr("::1/64")).toThrow(/Invalid/);
		expect(() => parseCidr("10.0.0.0")).toThrow(/Invalid/);
	});
});

describe("htmlToText", () => {
	it("剥离 script/style/注释并折叠空白", () => {
		const html = `<html><head><style>body{color:red}</style></head><body>
			<!-- comment -->
			<script>alert(1)</script>
			<p>Hello   world</p>
		</body></html>`;
		expect(htmlToText(html)).toBe("Hello world");
	});

	it("链接转 [text](href)，代码块包反引号", () => {
		const html = `<p>See <a href="https://example.com">the docs</a>:</p>
			<pre><code>const a = 1;</code></pre>
			<p>inline <code>code()</code> here</p>`;
		const text = htmlToText(html);
		expect(text).toContain("[the docs](https://example.com)");
		expect(text).toContain("```\nconst a = 1;\n```");
		expect(text).toContain("`code()`");
	});

	it("实体解码", () => {
		expect(htmlToText("&lt;div&gt; &amp; &#39;quoted&#39; &nbsp; end")).toBe("<div> & 'quoted' end");
	});

	it("块级标签产生换行且标题/段落可见", () => {
		const text = htmlToText("<h1>Title</h1><p>First</p><p>Second</p>");
		expect(text).toContain("Title");
		expect(text).toContain("First\nSecond");
	});

	it("标题与列表转 markdown", () => {
		const text = htmlToText("<h2>Setup</h2><ul><li>First</li><li>Second</li></ul>");
		expect(text).toContain("## Setup");
		expect(text).toContain("- First\n- Second");
	});

	it("优先 main/article 主区域，剥离页面框架噪音", () => {
		const body = `<h1>Docs</h1><p>Real content</p><p>${"substantial paragraph content. ".repeat(8)}</p><footer>Page footer</footer>`;
		const html = `<html><body>
			<nav>Platform Solutions Enterprise</nav>
			<header>Site chrome</header>
			<main>${body}</main>
			<footer>Site footer links</footer>
		</body></html>`;
		const text = htmlToText(html);
		expect(text).toContain("Real content");
		expect(text).not.toContain("Platform Solutions");
		expect(text).not.toContain("Site chrome");
		expect(text).not.toContain("Site footer links");
		expect(text).not.toContain("Page footer");
	});

	it("无主区域时剥离 nav/footer 并保留正文", () => {
		expect(htmlToText("<body><nav>Menu</nav><p>Body text</p><footer>Links</footer></body>")).toBe(
			"Body text",
		);
	});

	it("空 main（SPA 壳）回退全文", () => {
		const html = '<body><main id="root"></main><p>fallback content here</p></body>';
		expect(htmlToText(html)).toContain("fallback content here");
	});

	it("移除 Skip to content 辅助链接", () => {
		expect(htmlToText('<a href="#content">Skip to content</a><p>Hi</p>')).toBe("Hi");
	});
});

describe("assertPublicUrl", () => {
	afterEach(() => vi.restoreAllMocks());

	it("拒绝非 http(s) 协议与带凭证 URL", async () => {
		await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow(/only supports http/);
		await expect(assertPublicUrl("https://user:pass@example.com/")).rejects.toThrow(/credentials/);
	});

	it("拒绝私网 IP 字面量（不查 DNS）", async () => {
		const lookup = vi.spyOn(dns.promises, "lookup");
		await expect(assertPublicUrl("http://127.0.0.1/x")).rejects.toThrow(/private address/);
		await expect(assertPublicUrl("http://192.168.1.1/")).rejects.toThrow(/private address/);
		expect(lookup).not.toHaveBeenCalled();
	});

	it("host 解析到私网地址时拦截", async () => {
		stubDns((host) => (host === "metadata.internal" ? [{ address: "10.0.0.2", family: 4 }] : PUBLIC_ADDR));
		await expect(assertPublicUrl("http://metadata.internal/")).rejects.toThrow(/non-public address/);
		await expect(assertPublicUrl("http://public.example.com/docs")).resolves.toBeInstanceOf(URL);
	});

	it("allowRanges 放行指定私网段（默认仍拦截）", async () => {
		stubDns(() => [{ address: "10.0.0.2", family: 4 }]);
		await expect(assertPublicUrl("http://example.com/")).rejects.toThrow(/non-public address/);
		await expect(assertPublicUrl("http://example.com/", [parseCidr("10.0.0.0/8")])).resolves.toBeInstanceOf(
			URL,
		);
		// 其他私网段不放行
		await expect(assertPublicUrl("http://example.com/", [FAKE_IP_CIDR])).rejects.toThrow(
			/non-public address/,
		);
	});

	it("解析失败报错", async () => {
		stubDns(() => undefined);
		await expect(assertPublicUrl("http://does-not-exist.example/")).rejects.toThrow(/Could not resolve/);
	});
});

describe("pinnedLookup", () => {
	afterEach(() => vi.restoreAllMocks());

	function lookup(all: boolean) {
		return new Promise((resolve, reject) => {
			pinnedLookup([FAKE_IP_CIDR])("public.example.com", { all }, (error, address, family) => {
				if (error) reject(error);
				else resolve({ address, family });
			});
		});
	}

	it("按 socket 请求返回单地址或整组已验证的 IPv4/IPv6 地址", async () => {
		const addresses = [
			{ address: "2606:4700:4700::1111", family: 6 },
			...PUBLIC_ADDR,
			{ address: "::ffff:198.18.0.45", family: 6 },
		];
		const dnsLookup = stubDns(() => addresses);
		await expect(lookup(false)).resolves.toEqual(addresses[0]);
		await expect(lookup(true)).resolves.toEqual({ address: addresses, family: undefined });
		expect(dnsLookup).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])("即使首选 IP 是公网，也拒绝混入回环地址的整组结果 (all=%s)", async (all) => {
		stubDns(() => [...PUBLIC_ADDR, { address: "::ffff:127.0.0.1", family: 6 }]);
		await expect(lookup(all)).rejects.toThrow(/Blocked URL/);
	});
});

describe("makeWebFetchTool", () => {
	const tool = makeWebFetchTool();
	const localTool = makeWebFetchTool({ allowRanges: ["127.0.0.1/32"] });
	let server: Server | undefined;

	async function serve(handler: RequestListener, host = "127.0.0.1") {
		server = http.createServer(handler);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing HTTP port");
		return `http://${host}:${address.port}`;
	}

	function fetchLocal(url: string, maxChars?: number, signal?: AbortSignal) {
		return localTool.execute("local", { url, maxChars }, signal, undefined, undefined as never);
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		if (server) {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
			server = undefined;
		}
	});

	it("DNS 重绑定：预检公网、建连回环时拒绝，真实本地服务零命中", async () => {
		let hits = 0;
		const origin = await serve((_req, res) => {
			hits++;
			res.end("private-canary");
		}, "localhost");
		let resolutions = 0;
		const lookup = stubDns((host) => {
			if (host !== "localhost") throw new Error(`Unexpected host: ${host}`);
			return ++resolutions === 1 ? PUBLIC_ADDR : LOOPBACK;
		});
		await expect(
			tool.execute("rebind", { url: `${origin}/secret` }, undefined, undefined, undefined as never),
		).rejects.toThrow(/Blocked URL.*non-public address/);
		expect(lookup).toHaveBeenCalledTimes(2);
		expect(hits).toBe(0);
	});

	it("抓取 HTML 页面并转为文本，放行的域名连接保留原始 Host", async () => {
		const lookup = stubDns(() => LOOPBACK);
		let host: string | undefined;
		const origin = await serve((req, res) => {
			host = req.headers.host;
			res.setHeader("content-type", "text/html; charset=utf-8");
			res.end("<html><body><h1>Docs</h1><p>Hello <a href='https://e.com'>link</a></p></body></html>");
		}, "public.example.com");
		const url = `${origin}/docs`;
		const result = await fetchLocal(url);
		expect(host).toBe(new URL(url).host);
		expect(lookup).toHaveBeenCalledTimes(2);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("Docs");
		expect(text).toContain("[link](https://e.com)");
		expect(result.details).toMatchObject({ url, status: 200 });
	});

	it("纯文本与 JSON 原样返回", async () => {
		const origin = await serve((_req, res) => {
			res.setHeader("content-type", "application/json");
			res.end('{"ok": true}');
		});
		const result = await fetchLocal(`${origin}/api`);
		expect((result.content[0] as { text: string }).text).toBe('{"ok": true}');
	});

	it.each([
		["gzip", gzipSync],
		["deflate", deflateSync],
		["br", brotliCompressSync],
	] as const)("解压 %s 后按字符集解析 HTML", async (coding, compress) => {
		const html = "<p>你好，世界</p>";
		const body = compress(Buffer.from(html));
		const origin = await serve((_req, res) => {
			res.writeHead(200, { "Content-Encoding": coding, "Content-Type": "text/html; charset=utf-8" });
			res.end(body);
		});
		const result = await fetchLocal(origin);
		expect(result.content[0]).toMatchObject({ text: "你好，世界" });
		expect(result.details).toMatchObject({ fetchedBytes: Buffer.byteLength(html) });
	});

	it("超过 maxChars 截断并标记", async () => {
		const origin = await serve((_req, res) => res.end("x".repeat(5000)));
		const result = await fetchLocal(origin, 1000);
		const text = (result.content[0] as { text: string }).text;
		expect(text.length).toBeLessThanOrEqual(1100);
		expect(text).toContain("[truncated:");
		expect(result.details).toMatchObject({ truncated: true });
	});

	it("跟随允许的相对重定向，每跳重新校验，拒绝跳向内网", async () => {
		const lookup = stubDns((host) => {
			if (host === "internal.example.com") return [{ address: "10.0.0.5", family: 4 }];
			return LOOPBACK;
		});
		const paths: string[] = [];
		const origin = await serve((req, res) => {
			paths.push(req.url ?? "");
			if (req.url === "/start") res.writeHead(302, { location: "https://internal.example.com/secret" });
			if (req.url === "/redirect") res.writeHead(307, { location: "/page" });
			res.end("landed");
		}, "public.example.com");
		await expect(fetchLocal(`${origin}/start`)).rejects.toThrow(/non-public address/);
		lookup.mockClear();
		const ok = await fetchLocal(`${origin}/redirect`);
		expect(lookup).toHaveBeenCalledTimes(4);
		expect(paths).toEqual(["/start", "/redirect", "/page"]);
		expect(ok.details).toMatchObject({ finalUrl: `${origin}/page` });
		expect((ok.content[0] as { text: string }).text).toBe("landed");
	});

	it("最多跟随五跳，超限时不请求第六跳的目标", async () => {
		let hits = 0;
		const origin = await serve((_req, res) => {
			hits++;
			res.writeHead(302, { location: "/again" });
			res.end();
		});
		await expect(fetchLocal(origin)).rejects.toThrow(/too many redirects.*5/);
		expect(hits).toBe(6);
	});

	it("非 2xx 抛错", async () => {
		const origin = await serve((_req, res) => res.writeHead(404).end("nope"));
		await expect(fetchLocal(`${origin}/missing`)).rejects.toThrow(/HTTP 404/);
	});

	it("二进制内容不解码，返回明确提示", async () => {
		const origin = await serve((_req, res) => {
			res.setHeader("content-type", "application/pdf");
			res.end(Buffer.from([0x25, 0x50, 0x44, 0x46]));
		});
		const result = await fetchLocal(`${origin}/f.pdf`);
		expect((result.content[0] as { text: string }).text).toContain("binary content: application/pdf");
		expect(result.details).toMatchObject({ fetchedBytes: 4, bytes: 0 });
	});

	it("超时（TimeoutError）给出友好错误", async () => {
		const deadline = new AbortController();
		const origin = await serve(() => deadline.abort(new DOMException("Timed out", "TimeoutError")));
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		await expect(fetchLocal(`${origin}/slow`)).rejects.toThrow(/timed out after 20s/);
		expect(timeout).toHaveBeenCalledWith(20_000);
	});

	it("用户中止（AbortError + 已中止 signal）给出友好错误", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			tool.execute(
				"id9",
				{ url: "https://public.example.com/x" },
				controller.signal,
				undefined,
				undefined as never,
			),
		).rejects.toThrow(/aborted by user/);
	});

	it("读取未结束的响应时也能中止，并关闭连接", async () => {
		const controller = new AbortController();
		let closed!: Promise<unknown>;
		const origin = await serve((_req, res) => {
			closed = once(res, "close");
			res.write("partial");
			setImmediate(() => controller.abort());
		});
		await expect(fetchLocal(origin, undefined, controller.signal)).rejects.toThrow(/aborted by user/);
		await closed;
	});

	it.each(["identity", "gzip"])("响应体超过 2MB 按解压后字节截断（%s）", async (encoding) => {
		const body = Buffer.alloc(3 * 1024 * 1024, "x");
		const origin = await serve((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain", "content-encoding": encoding });
			res.end(encoding === "gzip" ? gzipSync(body) : body);
		});
		const result = await fetchLocal(`${origin}/big`, 200_000);
		expect(result.details).toMatchObject({ fetchedBytes: 2 * 1024 * 1024, truncated: true });
	});

	it("重定向缺 Location 报错；304 不再当重定向", async () => {
		const origin = await serve((req, res) => res.writeHead(req.url === "/noloc" ? 302 : 304).end());
		await expect(fetchLocal(`${origin}/noloc`)).rejects.toThrow(/redirect without Location/);
		await expect(fetchLocal(`${origin}/cached`)).rejects.toThrow(/HTTP 304/);
	});

	it("GitHub blob 页重写为 raw 源地址，保留 HTTPS SNI 和原始输入", async () => {
		stubDns(() => PUBLIC_ADDR);
		const origin = await serve((_req, res) => res.end("# Guide\nhello"));
		const get = vi.spyOn(https, "get").mockImplementation((_url, _options, callback) =>
			http.get(origin, callback),
		);
		const blobUrl = "https://github.com/owner/repo/blob/main/docs/guide.md#L10";
		const result = await tool.execute("id13", { url: blobUrl }, undefined, undefined, undefined as never);
		expect(get).toHaveBeenCalledWith(
			expect.objectContaining({ href: "https://raw.githubusercontent.com/owner/repo/main/docs/guide.md" }),
			expect.objectContaining({
				servername: "raw.githubusercontent.com",
				headers: expect.objectContaining({ Host: "raw.githubusercontent.com" }),
				lookup: expect.any(Function),
				agent: false,
			}),
			expect.any(Function),
		);
		expect(result.details).toMatchObject({ url: blobUrl });
		expect((result.content[0] as { text: string }).text).toContain("# Guide");
	});

	it("拒绝超过 3 层的 Content-Encoding 嵌套放大攻击", async () => {
		const origin = await serve((_req, res) => {
			res.writeHead(200, {
				"content-type": "text/plain",
				"content-encoding": "gzip, gzip, gzip, gzip",
			});
			res.end("unused");
		});
		await expect(fetchLocal(`${origin}/stacked`)).rejects.toThrow(/too many Content-Encoding layers/i);
	});
});
