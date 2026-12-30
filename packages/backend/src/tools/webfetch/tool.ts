import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { type AgentToolResult, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { htmlToText } from "./html-to-text";
import { assertPublicUrl, type Cidr, FAKE_IP_CIDR, parseCidr, pinnedLookup } from "./ip-guard";

/**
 * 内置 webfetch 工具：抓取公开网页并返回可读文本（默认 30k 字符截断）。
 * 走 customTools 注册（每个会话可用），受权限门控 tool_call 钩子覆盖。
 * allowRanges 追加放行的 IPv4 CIDR（默认已放行 198.18.0.0/15 fake-ip 代理段）。
 */

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_RAW_BYTES = MAX_BYTES * 2;
const MAX_ENCODINGS = 3;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const DEFAULT_MAX_CHARS = 30_000;

const webFetchParams = Type.Object({
	url: Type.String({ description: "The http:// or https:// URL to fetch" }),
	maxChars: Type.Optional(
		Type.Integer({
			minimum: 1000,
			maximum: 200_000,
			default: DEFAULT_MAX_CHARS,
			description: "Maximum characters to return (default 30000)",
		}),
	),
});

/** webfetch 工具的结构化详情（tool_execution_end 的 result.details） */
export interface WebFetchDetails {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	/** 实际抓取的字节数（上限 2MB） */
	fetchedBytes: number;
	/** 返回文本的字节数（截断后） */
	bytes: number;
	truncated: boolean;
}

export interface WebFetchOptions {
	allowRanges?: string[];
}

interface FetchResult {
	text: string;
	finalUrl: string;
	status: number;
	contentType: string;
	/** 实际抓取的字节数（上限 MAX_BYTES） */
	bytes: number;
}

/** 只跟随真正的重定向状态码；300/304/305 等没有重定向语义，落到非 2xx 报错 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function getPublic(url: URL, signal: AbortSignal, allowRanges: Cidr[]): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		// 每跳使用独立连接，保留原始域名供 Host、SNI 和证书验证使用。
		const options: https.RequestOptions = {
			agent: false,
			lookup: pinnedLookup(allowRanges),
			signal,
			headers: { Host: url.host, "Accept-Encoding": "gzip, deflate, br" },
		};
		if (url.protocol === "https:") {
			if (!url.hostname.startsWith("[") && !isIP(url.hostname)) options.servername = url.hostname;
			https.get(url, options, resolve).once("error", reject);
		} else {
			http.get(url, options, resolve).once("error", reject);
		}
	});
}

/** 在解压后计数；限制编码层数与原始压缩流上限，达到上限时关闭解码器和上游 socket。 */
async function readBody(response: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
	const codings = (response.headers["content-encoding"] ?? "")
		.toLowerCase()
		.split(",")
		.map((c) => c.trim())
		.filter((c) => c !== "" && c !== "identity")
		.reverse();
	if (codings.length > MAX_ENCODINGS) {
		throw new Error(`webfetch: too many Content-Encoding layers (max ${MAX_ENCODINGS})`);
	}
	const decoders: Transform[] = [];
	try {
		for (const coding of codings) {
			switch (coding) {
				case "gzip":
				case "x-gzip":
					decoders.push(createGunzip());
					break;
				case "deflate":
					decoders.push(createInflate());
					break;
				case "br":
					decoders.push(createBrotliDecompress());
					break;
				default:
					throw new Error(`webfetch: unsupported Content-Encoding: ${coding}`);
			}
		}
	} catch (error) {
		for (const decoder of decoders) decoder.destroy();
		throw error;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	let rawTotal = 0;
	const limit = new Error("webfetch response byte limit reached");
	const rawLimit = new Error("webfetch: compressed response exceeded size limit");
	const rawLimiter =
		decoders.length > 0
			? [
					new Transform({
						transform(chunk: Buffer, _encoding, done) {
							rawTotal += chunk.length;
							if (rawTotal > MAX_RAW_BYTES) {
								done(rawLimit);
								return;
							}
							done(null, chunk);
						},
					}),
				]
			: [];
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			const part = chunk.subarray(0, MAX_BYTES - total);
			chunks.push(part);
			total += part.length;
			done(total >= MAX_BYTES ? limit : undefined);
		},
	});
	try {
		await pipeline([response, ...rawLimiter, ...decoders, sink], { signal });
	} catch (error) {
		if (error !== limit) throw error;
	}
	return Buffer.concat(chunks, total);
}

function decodeBody(body: Buffer, contentType: string): string {
	const charsetMatch = /charset=([\w-]+)/i.exec(contentType);
	let charset: string | undefined;
	if (charsetMatch) {
		try {
			new TextDecoder(charsetMatch[1]);
			charset = charsetMatch[1];
		} catch {
			// 未知编码回退 utf-8
		}
	}
	return new TextDecoder(charset).decode(body);
}

async function fetchPublic(startUrl: string, signal: AbortSignal, allowRanges: Cidr[]): Promise<FetchResult> {
	let target = startUrl;
	for (let hop = 0; ; hop++) {
		const url = await assertPublicUrl(target, allowRanges, signal);
		const response = await getPublic(url, signal, allowRanges);
		try {
			const status = response.statusCode ?? 0;
			if (REDIRECT_STATUSES.has(status)) {
				const location = response.headers.location;
				if (!location) {
					throw new Error(`webfetch: redirect without Location from ${url.href} (status ${status})`);
				}
				if (hop >= MAX_REDIRECTS) {
					throw new Error(`webfetch: too many redirects (max ${MAX_REDIRECTS})`);
				}
				target = new URL(location, url).href;
				continue;
			}
			if (status < 200 || status >= 300) {
				throw new Error(`webfetch: HTTP ${status} ${response.statusMessage} for ${url.href}`);
			}
			const contentType = response.headers["content-type"] ?? "";
			const body = await readBody(response, signal);
			return {
				text: decodeBody(body, contentType),
				finalUrl: url.href,
				status,
				contentType,
				bytes: body.length,
			};
		} finally {
			response.destroy();
		}
	}
}

/** 可按文本处理的内容类型；其余（PDF/图片/压缩包等）不解码，避免乱码灌进上下文 */
const TEXTUAL_CONTENT_TYPE =
	/^text\/|application\/(json|[\w.+-]*\+json|xml|[\w.+-]*\+xml|xhtml\+xml|javascript|x-javascript|ecmascript|yaml|x-yaml|x-www-form-urlencoded)/i;

/** github.com 的 blob 文件页重写到 raw 源（内容等价、噪音为零）；去查询串/锚点。
 *  ref 含斜杠（feature/x 类分支）时按 GitHub 同款贪心规则交给 raw 服务端解析。
 *  repo 根页不重写：HTML 抓取能同时拿到 README 与 stars/forks 等元数据。 */
function rewriteUrl(url: string): string {
	const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/(.+?)(?:[?#].*)?$/.exec(url);
	if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}`;
	return url;
}

export function makeWebFetchTool(options: WebFetchOptions = {}): ToolDefinition<typeof webFetchParams> {
	const allowRanges = [FAKE_IP_CIDR, ...(options.allowRanges ?? []).map(parseCidr)];
	// defineTool：官方 1.0.4 的类型收窄入口（execute 参数由 TParams 推导）
	return defineTool({
		name: "webfetch",
		// 只读取网页，不修改环境；但目标是开放世界（公网）
		annotations: { readOnlyHint: true, openWorldHint: true },
		label: "Web Fetch",
		description:
			"Fetch a public web page (http/https) and return its readable text content as markdown, with navigation/footer boilerplate stripped. Use for documentation, articles, and other public pages. GitHub file (blob) pages are fetched as raw source. Refuses private or internal addresses. Truncates content to maxChars characters. Binary content (PDF, images, archives) is not extracted.",
		promptSnippet: "webfetch({url})",
		parameters: webFetchParams,
		execute: async (_toolCallId, params, signal): Promise<AgentToolResult<WebFetchDetails>> => {
			const maxChars = params.maxChars ?? DEFAULT_MAX_CHARS;
			const timeout = AbortSignal.timeout(TIMEOUT_MS);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			let fetched: FetchResult;
			try {
				fetched = await fetchPublic(rewriteUrl(params.url), combined, allowRanges);
			} catch (err) {
				// Node 请求和 pipeline 超时也会抛 AbortError，按原始 signal 区分用户取消。
				if (
					combined.aborted ||
					(err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))
				) {
					throw new Error(
						signal?.aborted ? "webfetch aborted by user" : `webfetch timed out after ${TIMEOUT_MS / 1000}s`,
					);
				}
				throw err;
			}
			if (fetched.contentType && !TEXTUAL_CONTENT_TYPE.test(fetched.contentType)) {
				return {
					content: [
						{
							type: "text",
							text: `(binary content: ${fetched.contentType}, ${fetched.bytes} bytes fetched — not extracted; if you need this file, download it with bash and inspect it locally)`,
						},
					],
					details: {
						url: params.url,
						finalUrl: fetched.finalUrl,
						status: fetched.status,
						contentType: fetched.contentType,
						fetchedBytes: fetched.bytes,
						bytes: 0,
						truncated: false,
					},
				};
			}
			const isHtml = /text\/html|application\/xhtml\+xml/i.test(fetched.contentType);
			let text = isHtml ? htmlToText(fetched.text) : fetched.text;
			let truncated = false;
			if (text.length > maxChars) {
				text = `${text.slice(0, maxChars)}\n\n[truncated: ${maxChars} of ${text.length} characters]`;
				truncated = true;
			}
			return {
				content: [{ type: "text", text: text || "(empty page)" }],
				details: {
					url: params.url,
					finalUrl: fetched.finalUrl,
					status: fetched.status,
					contentType: fetched.contentType,
					fetchedBytes: fetched.bytes,
					bytes: Buffer.byteLength(text, "utf8"),
					truncated,
				},
			};
		},
	});
}
