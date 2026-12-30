import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, get, request as requestRaw } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanConfigService } from "../src/lan/config";
import type { LanObserverBackend, LanWenyouProvider } from "../src/lan/server";
import { LanObserverServer } from "../src/lan/server";
import { createLanWenyouProvider } from "../src/lan/wenyou-adapter";
import { WenyouService } from "../src/wenyou/service";

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, readFile: vi.fn(fs.readFile) };
});

const token = Buffer.from("0123456789ab").toString("base64url");
const servers: LanObserverServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(servers.splice(0).map((server) => server.stop()));
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function backend(): LanObserverBackend {
	const session = {
		sessionId: "session-1",
		cwd: "/work",
		name: "LAN test",
		active: true,
		messageCount: 1,
		createdAt: 1,
		modifiedAt: 2,
	};
	return {
		querySessionCatalog: async () => ({ sessions: [session], revision: "1", complete: true, errors: 0 }),
		verifySessionCatalog: async (refs) =>
			refs.map((reference) =>
				reference.sessionId === session.sessionId || reference.sessionId === "hist-1"
					? { reference, status: "present" as const, meta: session }
					: { reference, status: "missing" as const },
			),
		getLoadedSessions: () => [{ meta: session } as never],
		getSessionMessages: async () =>
			[{ role: "assistant", text: "hello", thinking: "", tools: [], images: [], timestamp: 1 }] as never,
		getTodos: async () => [{ content: "ship", status: "in_progress" }],
		getStats: async () => ({ inputTokens: 1, outputTokens: 2, cost: 0.01 }),
		listActiveSessionRuntime: () => [{ sessionId: session.sessionId, streaming: true, compacting: false }],
		getPendingPermissionRequests: () => [],
		peekSessionMessages: async () => null,
		checkSessionWritable: () => "ok",
		prompt: async () => {},
		abort: async () => {},
		respondPermission: () => {},
		onEvent: () => () => {},
		onPermissionRequest: () => () => {},
		onPermissionResolved: () => () => {},
	};
}

async function start(
	port = 0,
	observer: LanObserverBackend = backend(),
	options: {
		auditPath?: string;
		remoteControl?: boolean;
		pingMs?: number;
		wenyou?: LanWenyouProvider;
	} = {},
): Promise<LanObserverServer> {
	const root = join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08");
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, "percho-lan-"));
	dirs.push(dir);
	const config = new LanConfigService(join(dir, "lan-observer.json"));
	// 配置层不接受 0；先申请测试专用端口，避免退回正式版默认的 7331。
	const lease = port === 0 ? createServer() : undefined;
	if (lease) {
		await new Promise<void>((resolve) => lease.listen(0, "127.0.0.1", resolve));
		port = (lease.address() as { port: number }).port;
	}
	await config.save({ enabled: true, port, token, remoteControl: options.remoteControl ?? false });
	if (lease) await new Promise<void>((resolve) => lease.close(() => resolve()));
	const server = new LanObserverServer(observer, config, {
		pageHtml: "<h1>observer</h1>",
		auditPath: options.auditPath,
		pingMs: options.pingMs,
		wenyou: options.wenyou,
	});
	servers.push(server);
	await server.start();
	return server;
}

function request(
	url: string,
	headers: Record<string, string | string[]> = {},
): Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> {
	return new Promise((resolve, reject) => {
		get(url, { headers }, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (text += chunk));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
		}).on("error", reject);
	});
}

/** POST JSON（Authorization: Bearer）。 */
function post(
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(body);
		const req = requestRaw(
			url,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(data),
					...headers,
				},
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => (text += chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
			},
		);
		req.on("error", reject);
		req.write(data);
		req.end();
	});
}

function sse(url: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = get(url, (res) => {
			let text = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				text += chunk;
				if (text.includes("event: hello") && text.includes("event: view")) {
					req.destroy();
					resolve(text);
				}
			});
		});
		req.on("error", reject);
	});
}

/** 收集 SSE 流直到 predicate 命中或超时；返回已收到的原始文本。 */
function sseCollect(url: string, predicate: (text: string) => boolean, timeoutMs = 3000): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			req.destroy();
			reject(new Error(`sseCollect timeout; received:\n${text}`));
		}, timeoutMs);
		let text = "";
		const req = get(url, (res) => {
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				text += chunk;
				if (predicate(text)) {
					clearTimeout(timer);
					req.destroy();
					resolve(text);
				}
			});
		});
		req.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
	});
}

describe("LanObserverServer", () => {
	it("checks only the emitting session during a burst and drops its projection on unload", async () => {
		const base = backend();
		const list = vi.fn(base.getLoadedSessions);
		const has = vi.fn((id: string) => id === "session-1");
		let emit!: Parameters<LanObserverBackend["onEvent"]>[0];
		const server = await start(0, {
			...base,
			getLoadedSessions: list,
			hasLoadedSession: has,
			onEvent: (handler) => {
				emit = handler;
				return () => {};
			},
		});
		expect(list).toHaveBeenCalledOnce(); // 启动对账仍需枚举
		const url = `http://127.0.0.1:${server.status().port}/api/snapshot?t=${token}`;
		const before = JSON.parse((await request(url)).text);
		list.mockClear();
		has.mockClear();
		for (let i = 0; i < 200; i++) {
			emit("session-1", {
				type: "message_update",
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
			} as never);
		}
		expect(has).toHaveBeenCalledTimes(200);
		expect(has).toHaveBeenCalledWith("session-1");
		expect(list).not.toHaveBeenCalled();
		const snapshot = JSON.parse((await request(url)).text);
		expect(snapshot.views).toHaveLength(1);
		expect(snapshot.snapshotSeq).toBeGreaterThan(before.snapshotSeq);
		has.mockReturnValue(false);
		emit("session-1", { type: "agent_start" });
		expect(JSON.parse((await request(url)).text).views).toHaveLength(0);
		expect(list).not.toHaveBeenCalled();
	});

	it("retains active projections when catalog verification is uncertain", async () => {
		const base = backend();
		let mode = "present";
		const observer: LanObserverBackend = {
			...base,
			verifySessionCatalog: async (refs) => {
				if (mode === "throw") throw new Error("offline");
				if (mode === "present") return base.verifySessionCatalog(refs);
				return refs.map((reference) => ({ reference, status: mode as "unknown" | "archived" }));
			},
		};
		const server = await start(0, observer);
		const url = `http://127.0.0.1:${server.status().port}/api/snapshot?t=${token}`;
		for (mode of ["unknown", "throw"]) {
			const snapshot = JSON.parse((await request(url)).text);
			expect(snapshot.views).toHaveLength(1);
		}
		mode = "archived";
		expect(JSON.parse((await request(url)).text).views).toHaveLength(0);
	});
	it("uses bounded cursor pages and rejects archived and ambiguous direct access", async () => {
		const base = backend();
		const queries: unknown[] = [];
		const refs: unknown[] = [];
		let peeks = 0;
		const observer: LanObserverBackend = {
			...base,
			querySessionCatalog: async (query) => {
				queries.push(query);
				if (query.cursor && query.cursor !== "next") throw new Error("stale cursor");
				return {
					sessions: [],
					nextCursor: query.cursor ? undefined : "next",
					complete: true,
					revision: "1",
					errors: 0,
				};
			},
			verifySessionCatalog: async (references) => {
				refs.push(references);
				return references.map((reference) =>
					reference.sessionId === "session-1"
						? {
								reference,
								status: "present" as const,
								meta: { sessionId: "session-1", cwd: "/work", active: true, messageCount: 0, createdAt: 1 },
							}
						: {
								reference,
								status: reference.sessionId === "archived" ? ("archived" as const) : ("ambiguous" as const),
							},
				);
			},
			peekSessionMessages: async () => {
				peeks++;
				return [];
			},
		};
		const server = await start(0, observer, { remoteControl: true });
		const url = `http://127.0.0.1:${server.status().port}`;
		const snapshot = JSON.parse((await request(`${url}/api/snapshot?t=${token}`)).text);
		expect(snapshot.list).toEqual([]);
		expect(snapshot.views).toHaveLength(1);
		expect(snapshot.nextCursor).toBe("next");
		expect((await request(`${url}/api/sessions?t=${token}&cursor=next`)).status).toBe(200);
		expect((await request(`${url}/api/sessions?t=${token}&cursor=bad`)).status).toBe(400);
		for (const id of ["archived", "ambiguous"]) {
			expect((await request(`${url}/api/sessions/${id}/transcript?t=${token}`)).status).toBe(404);
			expect(
				(await post(`${url}/api/sessions/${id}/abort`, {}, { Authorization: `Bearer ${token}` })).status,
			).toBe(404);
		}
		expect(peeks).toBe(0);
		expect(queries).toEqual(
			expect.arrayContaining([{ archived: false, sort: "modified", limit: 100, cursor: "next" }]),
		);
		expect(refs.every((ref) => (ref as unknown[]).length === 1)).toBe(true);
	});

	it("requires a valid token and serves snapshot plus SSE", async () => {
		const server = await start();
		const port = server.status().port;
		expect(port).not.toBeNull();
		await expect(request(`http://127.0.0.1:${port}/api/snapshot`)).resolves.toMatchObject({ status: 401 });
		await expect(request(`http://127.0.0.1:${port}/api/snapshot?t=bad`)).resolves.toMatchObject({
			status: 401,
		});
		await expect(request(`http://127.0.0.1:${port}/`)).resolves.toMatchObject({
			status: 200,
			text: "<h1>observer</h1>",
		});
		const snapshot = await request(`http://127.0.0.1:${port}/api/snapshot?t=${token}`);
		expect(snapshot.status).toBe(200);
		expect(JSON.parse(snapshot.text)).toMatchObject({
			list: [{ sessionId: "session-1" }],
			views: [{ sessionId: "session-1", assistantTail: "hello", agentActive: true }],
		});
		await expect(sse(`http://127.0.0.1:${port}/api/stream?t=${token}`)).resolves.toContain("event: view");
	});

	it("stream handshake carries retry hint and named ping heartbeat (client watchdog relies on it)", async () => {
		const server = await start(0, backend(), { pingMs: 50 });
		const port = server.status().port;
		const text = await sseCollect(
			`http://127.0.0.1:${port}/api/stream?t=${token}`,
			(received) => received.includes("retry: 1500") && received.includes("event: ping"),
		);
		expect(text).toContain("retry: 1500");
		// 心跳必须是命名事件帧：注释帧 `: ping` 不触发 EventSource 任何 JS 事件，客户端无法判活
		const ping = /event: ping\ndata: (.+)/.exec(text);
		expect(ping?.[1]).toBeTruthy();
		expect(JSON.parse(ping?.[1] ?? "{}")).toHaveProperty("serverTime");
	});

	it("drops unknown subagent events after one bounded seed attempt", async () => {
		let listCalls = 0;
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			querySessionCatalog: async () => {
				listCalls++;
				return { sessions: [], revision: "1", complete: false, errors: 0 };
			},
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		for (let index = 0; index < 200; index++) {
			eventHandler?.("subagent-session", {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
			} as never);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
		const pending = (server as unknown as { pendingEvents: Map<string, unknown[]> }).pendingEvents;
		expect(listCalls).toBeLessThanOrEqual(2);
		expect(pending.size).toBe(0);
	});

	it("retries an occupied expected port and releases its actual port on stop", async () => {
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", resolve));
		const port = (blocker.address() as { port: number }).port;
		const server = await start(port);
		expect(server.status().port).toBe(port + 1);
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
		const actualPort = server.status().port as number;
		await server.stop();
		servers.splice(servers.indexOf(server), 1);
		const replacement = createServer();
		await new Promise<void>((resolve) => replacement.listen(actualPort, "0.0.0.0", resolve));
		await new Promise<void>((resolve) => replacement.close(() => resolve()));
	});

	it("snapshot carries sanitized transcripts, remoteControl and snapshotSeq", async () => {
		const observer: LanObserverBackend = {
			...backend(),
			getSessionMessages: async () =>
				[
					{
						role: "user",
						text: "hi",
						thinking: "",
						tools: [],
						images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
						timestamp: 1,
						sourceText: "secret source",
					},
					{ role: "assistant", text: "hello", thinking: "", tools: [], images: [], timestamp: 2 },
				] as never,
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const res = await request(`http://127.0.0.1:${port}/api/snapshot?t=${token}`);
		const snapshot = JSON.parse(res.text);
		expect(snapshot.remoteControl).toBe(false);
		expect(typeof snapshot.snapshotSeq).toBe("number");
		expect(snapshot.transcripts).toHaveLength(1);
		const transcript = snapshot.transcripts[0];
		expect(transcript.sessionId).toBe("session-1");
		expect(transcript.truncated).toBe(false);
		// D6：快照携带服务端投影态（shared reducer 产物，含 in-flight 容器位）；sourceText 不出网
		const user = transcript.state.messages[0];
		expect(user.sourceText).toBeUndefined();
		expect(user.images[0].data).toBe("lan-image-stripped");
		expect(transcript.state.messages[1].text).toBe("hello");
		// runtime 快照 streaming=true → 种子投影 agentActive 同步为 true
		expect(transcript.state.agentActive).toBe(true);
	});

	it("relays sanitized event frames for known sessions with 50ms delta batching", async () => {
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const collected = sseCollect(
			`http://127.0.0.1:${port}/api/stream?t=${token}`,
			(text) => text.includes("event: event") && text.includes("agent_start"),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// 连续 3 个同 contentIndex 的 text_delta 应合并为一帧
		for (const delta of ["你", "好", "呀"]) {
			eventHandler?.("session-1", {
				type: "message_update",
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
			} as never);
		}
		// 非 delta 事件即时转发
		eventHandler?.("session-1", { type: "agent_start" } as never);
		const text = await collected;
		const frames = [...text.matchAll(/^event: event\ndata: (.+)$/gm)].map((m) => JSON.parse(m[1] ?? ""));
		expect(frames).toHaveLength(2);
		expect(frames[0].event.assistantMessageEvent.delta).toBe("你好呀");
		expect(frames[1].event.type).toBe("agent_start");
		expect(frames[0].seq).toBeLessThan(frames[1].seq);
	});

	it("does not relay event frames for unknown (subagent) sessions", async () => {
		let eventHandler: ((sessionId: string, event: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onEvent: (handler) => {
				eventHandler = handler as (sessionId: string, event: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		let text = "";
		await new Promise<void>((resolve, reject) => {
			const req = get(`http://127.0.0.1:${port}/api/stream?t=${token}`, (res) => {
				res.setEncoding("utf8");
				res.on("data", (chunk) => (text += chunk));
				setTimeout(() => {
					req.destroy();
					resolve();
				}, 300);
			});
			req.on("error", reject);
		});
		for (let index = 0; index < 50; index++) {
			eventHandler?.("subagent-session", {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
			} as never);
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(text).not.toContain("event: event");
	});

	it("broadcasts perm and perm_resolved frames", async () => {
		let requestHandler: ((req: never) => void) | undefined;
		let resolvedHandler: ((result: never) => void) | undefined;
		const observer: LanObserverBackend = {
			...backend(),
			onPermissionRequest: (handler) => {
				requestHandler = handler as (req: never) => void;
				return () => {};
			},
			onPermissionResolved: (handler) => {
				resolvedHandler = handler as (result: never) => void;
				return () => {};
			},
		};
		const server = await start(0, observer);
		const port = server.status().port;
		const collected = sseCollect(`http://127.0.0.1:${port}/api/stream?t=${token}`, (text) =>
			text.includes("event: perm_resolved"),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		requestHandler?.({
			id: "req-1",
			sessionId: "session-1",
			title: "写文件",
			message: "edit /work/a.ts",
			kind: "path",
			suggestDir: "/work",
		} as never);
		resolvedHandler?.({ sessionId: "session-1", requestId: "req-1", answered: true } as never);
		const text = await collected;
		const perm = /event: perm\ndata: (.+)/.exec(text);
		const resolved = /event: perm_resolved\ndata: (.+)/.exec(text);
		expect(perm).not.toBeNull();
		expect(JSON.parse(perm?.[1] ?? "")).toMatchObject({
			sessionId: "session-1",
			request: { id: "req-1", title: "写文件", kind: "path", suggestDir: "/work" },
		});
		expect(JSON.parse(resolved?.[1] ?? "")).toMatchObject({ requestId: "req-1", answered: true });
	});

	it("serves per-session transcript on demand (history peek), sanitized + 404 for unknown", async () => {
		const observer: LanObserverBackend = {
			...backend(),
			peekSessionMessages: async (id) =>
				id === "hist-1"
					? [
							{
								role: "user",
								text: "历史问题",
								sourceText: "raw secret source",
								thinking: "",
								tools: [],
								images: [{ data: "base64secret", mimeType: "image/png" }],
								timestamp: 1,
							} as never,
						]
					: null,
		};
		const server = await start(0, observer);
		const port = server.status().port;
		// 401 / 404 / 200 + sanitize（sourceText 剥离、图片占位）
		expect((await request(`http://127.0.0.1:${port}/api/sessions/hist-1/transcript`)).status).toBe(401);
		expect((await request(`http://127.0.0.1:${port}/api/sessions/ghost/transcript?t=${token}`)).status).toBe(
			404,
		);
		const res = await request(`http://127.0.0.1:${port}/api/sessions/hist-1/transcript?t=${token}`);
		expect(res.status).toBe(200);
		const body = JSON.parse(res.text);
		expect(body.sessionId).toBe("hist-1");
		expect(body.messages[0].text).toBe("历史问题");
		expect(res.text).not.toContain("base64secret");
		expect(res.text).not.toContain("raw secret source");
		expect(body.messages[0].images[0].data).toBe("lan-image-stripped");
	});

	it("M2 write endpoints: full auth/control/validation matrix", async () => {
		const calls: Array<{ method: string; args: unknown[] }> = [];
		const observer: LanObserverBackend = {
			...backend(),
			prompt: async (...args) => {
				calls.push({ method: "prompt", args });
			},
			abort: async (...args) => {
				calls.push({ method: "abort", args });
			},
			respondPermission: (...args) => {
				calls.push({ method: "respondPermission", args });
			},
			getPendingPermissionRequests: () => [
				{ id: "req-1", sessionId: "session-1", title: "写文件", message: "edit a.ts", kind: "path" },
			],
		};
		// remoteControl 关闭：写端点 403
		const off = await start(0, observer);
		const offPort = off.status().port;
		const denied = await post(
			`http://127.0.0.1:${offPort}/api/sessions/session-1/prompt`,
			{ text: "hi" },
			{ Authorization: `Bearer ${token}` },
		);
		expect(denied.status).toBe(403);
		expect(JSON.parse(denied.text).error).toBe("remote control disabled");
		await off.stop();
		servers.splice(servers.indexOf(off), 1);

		// remoteControl 开启
		const auditDir = await mkdtemp(
			join(process.cwd(), ".local/tmp/session-archive-catalog/ticket08/percho-lan-audit-"),
		);
		dirs.push(auditDir);
		const auditPath = join(auditDir, "lan-audit.jsonl");
		const server = await start(0, observer, { auditPath, remoteControl: true });
		const port = server.status().port;
		const base = `http://127.0.0.1:${port}`;
		const auth = { Authorization: `Bearer ${token}` };

		// 401：无 token / 错 token
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: "hi" })).status).toBe(401);
		expect(
			(await post(`${base}/api/sessions/session-1/prompt`, { text: "hi" }, { Authorization: "Bearer bad" }))
				.status,
		).toBe(401);
		// 400：空文本 / 缺 text 字段
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: "  " }, auth)).status).toBe(400);
		expect((await post(`${base}/api/sessions/session-1/prompt`, {}, auth)).status).toBe(400);
		// 404：未知会话（checkSessionWritable）
		const notFoundBackend = { ...observer, checkSessionWritable: () => "not_found" as const };
		const server404 = await start(0, notFoundBackend, { remoteControl: true });
		expect(
			(
				await post(
					`http://127.0.0.1:${server404.status().port}/api/sessions/ghost/prompt`,
					{ text: "hi" },
					auth,
				)
			).status,
		).toBe(404);
		await server404.stop();
		servers.splice(servers.indexOf(server404), 1);
		// 403：readOnly 会话
		const roBackend = { ...observer, checkSessionWritable: () => "read_only" as const };
		const serverRO = await start(0, roBackend, { remoteControl: true });
		expect(
			(
				await post(
					`http://127.0.0.1:${serverRO.status().port}/api/sessions/session-1/prompt`,
					{ text: "hi" },
					auth,
				)
			).status,
		).toBe(403);
		await serverRO.stop();
		servers.splice(servers.indexOf(serverRO), 1);

		// 200：prompt / abort 调进 backend
		expect((await post(`${base}/api/sessions/session-1/prompt`, { text: " 你好 " }, auth)).status).toBe(200);
		expect((await post(`${base}/api/sessions/session-1/abort`, {}, auth)).status).toBe(200);
		// respond：allowOnce → allow 映射；allowAlways 硬拒 403；未知 requestId 404
		expect((await post(`${base}/api/permissions/req-1/respond`, { answer: "allowOnce" }, auth)).status).toBe(
			200,
		);
		expect(
			(await post(`${base}/api/permissions/req-1/respond`, { answer: "allowAlways" }, auth)).status,
		).toBe(403);
		expect((await post(`${base}/api/permissions/ghost/respond`, { answer: "deny" }, auth)).status).toBe(404);

		expect(calls).toEqual([
			{ method: "prompt", args: ["session-1", "你好"] },
			{ method: "abort", args: ["session-1"] },
			{ method: "respondPermission", args: ["req-1", "allow"] },
		]);

		// 审计日志：写尝试（含被拒）都有记录，且不含 token
		const audit = await readFile(auditPath, "utf8");
		const lines = audit
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines.some((l) => l.action === "prompt" && l.result === "ok")).toBe(true);
		expect(lines.some((l) => l.result === "denied: bad_answer")).toBe(true);
		expect(lines.some((l) => l.result === "denied: not_found")).toBe(true);
		expect(lines.every((l) => !JSON.stringify(l).includes(token))).toBe(true);
		expect(lines[0]).toMatchObject({ ip: expect.any(String), t: expect.any(String) });
	});
});

/** T3 只读文游面替身：不碰真实工作区，只断言路由 → provider 的参数透传与闸门。 */
function wenyouStub(assetAbsPath: string): LanWenyouProvider & { windows: Array<number | undefined> } {
	const windows: Array<number | undefined> = [];
	return {
		windows,
		listWorlds: async () => [
			{
				worldKey: "w1",
				cwd: "world-brief",
				worldTitle: "景平六年",
				currentEra: "景平六年春",
				unreportedCount: 3,
				pendingRulingCount: 1,
				briefingCount: 2,
				policyCount: 4,
				mapCount: 1,
			},
		],
		getOverview: async (worldKey) => {
			if (worldKey !== "w1") return null;
			return {
				worldKey,
				worldTitle: "景平六年",
				worldId: "jingping",
				currentEra: "景平六年春",
				totalEvidenceCount: 42,
				unreportedCount: 3,
				cursors: [
					{ groupId: "g1", groupName: "主线群", role: "main", totalIngested: 42, unreportedCount: 3 },
				],
				pendingRulings: [
					{
						id: "briefing:b1:0",
						originLabel: "局势书 b1",
						title: "北线补给",
						detail: "待掷骰",
						sourceRefs: ["qq-1"],
						createdAt: "2024-01-01T00:00:00.000Z",
						status: "pending" as const,
					},
				],
				briefings: [],
				rollingLedger: [],
				policies: [],
				canonDocs: [],
				maps: [
					{ id: "m1", name: "北线态势", relPath: "03-地图与图集/北线.png", mobileUrl: "/api/wenyou/asset" },
				],
			};
		},
		readCanonDoc: async (worldKey, relPath) =>
			worldKey === "w1" ? { relPath, content: "# 甲\n正文" } : null,
		lookupSource: async (worldKey, sourceId, window) => {
			windows.push(window);
			if (worldKey !== "w1" || sourceId !== "qq-1") return null;
			return {
				targetSourceId: sourceId,
				groupId: "g1",
				groupName: "主线群",
				targetIndex: 0,
				messages: [],
				windowSize: window,
			};
		},
		resolveMapAsset: async (worldKey, relPath) => {
			if (worldKey !== "w1") return null;
			if (relPath === "03-地图与图集/北线.png") return { absPath: assetAbsPath, contentType: "image/png" };
			if (relPath === "05-沙盘与图集/河朔态势图.svg") {
				return { absPath: assetAbsPath, contentType: "image/svg+xml" };
			}
			return null;
		},
	};
}

async function tempDir(): Promise<string> {
	const root = join(process.cwd(), ".local/tmp/lan-wenyou");
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, "percho-lan-wenyou-"));
	dirs.push(dir);
	return dir;
}

describe("LanObserverServer 文游工作台只读面", () => {
	it("八个世界只读清单，打开选中世界才构建一次总览和待裁定", async () => {
		const root = await tempDir();
		const paths = Array.from({ length: 8 }, (_, index) => join(root, `world-${index}`));
		for (const [index, cwd] of paths.entries()) {
			const docs = join(cwd, "01-设定与国力实册");
			await mkdir(docs, { recursive: true });
			await writeFile(join(docs, "设定.md"), "# 国力\n" + "国力记录\n".repeat(100));
			await writeFile(
				join(cwd, "manifest.json"),
				JSON.stringify({ title: `世界${index}`, branches: [{ currentEra: `第${index + 1}回合` }] }),
			);
		}
		const wenyou = new WenyouService();
		const manifests = vi.spyOn(wenyou, "readManifest");
		const overviews = vi.spyOn(wenyou, "getOverview");
		const rulings = vi.spyOn(wenyou, "buildPendingRulings");
		const provider = createLanWenyouProvider({
			backend: { wenyou, getLoadedSessions: () => paths.map((cwd) => ({ meta: { cwd } })) } as never,
		});
		const server = await start(0, backend(), { wenyou: provider });
		const base = `http://127.0.0.1:${server.status().port}/api/wenyou`;
		vi.mocked(readFile).mockClear();
		const response = await request(`${base}/worlds?t=${token}`);
		const files = vi
			.mocked(readFile)
			.mock.calls.map(([path]) => String(path))
			.filter((path) => path.startsWith(root));
		expect(response.status).toBe(200);
		expect(overviews).not.toHaveBeenCalled();
		expect(rulings).not.toHaveBeenCalled();
		expect(manifests.mock.calls.map(([cwd]) => cwd)).toEqual(paths);
		expect(files.sort()).toEqual(paths.map((cwd) => join(cwd, "manifest.json")).sort());
		const { worlds } = JSON.parse(response.text);
		expect(worlds).toHaveLength(8);
		expect(worlds[0]).toEqual({
			worldKey: expect.stringMatching(/^[a-f0-9]{12}$/),
			cwd: "world-0",
			worldTitle: "世界0",
			currentEra: "第1回合",
		});
		const selected = await request(`${base}/overview?world=${worlds[0].worldKey}&t=${token}`);
		expect(selected.status).toBe(200);
		expect(overviews).toHaveBeenCalledExactlyOnceWith(paths[0]);
		expect(rulings).toHaveBeenCalledOnce();
	});

	it("清单缺失或损坏时回退到目录基名，标题和时代不泄露本地路径", async () => {
		const root = await tempDir();
		for (const name of ["缺失", "损坏", "异常", "正常"]) {
			await mkdir(join(root, name, ".wenyou"), { recursive: true });
		}
		await writeFile(join(root, "损坏", "manifest.json"), "{");
		await writeFile(join(root, "异常", "manifest.json"), JSON.stringify({ title: {}, currentEra: 123 }));
		await writeFile(
			join(root, "正常", "manifest.json"),
			JSON.stringify({ title: "世界 /tmp/hidden", currentEra: "春 /var/hidden" }),
		);
		const provider = createLanWenyouProvider({
			backend: { wenyou: new WenyouService(), getLoadedSessions: () => [] } as never,
			extraWorldRoots: async () => [root],
		});
		const worlds = await provider.listWorlds();
		expect(worlds).toHaveLength(4);
		for (const name of ["缺失", "损坏", "异常"]) {
			const world = worlds.find((entry) => entry.cwd === name);
			expect(world?.worldTitle).toBe(name);
			expect(world).not.toHaveProperty("currentEra");
		}
		expect(worlds.find((entry) => entry.cwd === "正常")).toMatchObject({
			worldTitle: "世界 …",
			currentEra: "春 …",
		});
	});

	it("世界索引缓存 30 秒，只有 refresh=1 提前重扫", async () => {
		const first = await tempDir();
		const second = await tempDir();
		const candidates = [first];
		await mkdir(join(second, ".wenyou"));
		const wenyou = new WenyouService();
		const isCampaignWorkspace = vi.spyOn(wenyou, "isCampaignWorkspace");
		const provider = createLanWenyouProvider({
			backend: {
				getLoadedSessions: () => candidates.map((cwd) => ({ meta: { cwd } })),
				wenyou,
			} as never,
		});
		const server = await start(0, backend(), { wenyou: provider });
		const url = `http://127.0.0.1:${server.status().port}/api/wenyou/worlds?t=${token}`;
		const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
		expect(await provider.listWorlds()).toEqual([]);
		await mkdir(join(first, ".wenyou"));
		expect(await provider.listWorlds()).toEqual([]);
		expect(isCampaignWorkspace).toHaveBeenCalledOnce();
		isCampaignWorkspace.mockClear();
		clock.mockReturnValue(130_000);
		expect(JSON.parse((await request(url)).text).worlds).toHaveLength(1);
		candidates.push(second);
		clock.mockReturnValue(159_999);
		expect(JSON.parse((await request(`${url}&refresh=0`)).text).worlds).toHaveLength(1);
		expect(isCampaignWorkspace).toHaveBeenCalledOnce();
		expect(JSON.parse((await request(`${url}&refresh=1`)).text).worlds).toHaveLength(2);
		expect(isCampaignWorkspace).toHaveBeenCalledTimes(3);
		clock.mockReturnValue(189_999);
		expect(JSON.parse((await request(url)).text).worlds).toHaveLength(2);
		expect(isCampaignWorkspace).toHaveBeenCalledTimes(5);
	});

	it("地图鉴权后按弱 ETag 复验，多值命中不打开流，修改后重新下发", async () => {
		const png = join(await tempDir(), "map.png");
		await writeFile(png, "first");
		const server = await start(0, backend(), { wenyou: wenyouStub(png) });
		const base = `http://127.0.0.1:${server.status().port}/api/wenyou/asset?world=w1`;
		const url = `${base}&path=${encodeURIComponent("03-地图与图集/北线.png")}&t=`;
		const streams = vi.mocked(createReadStream).mockClear();
		const initial = await request(url + token);
		expect(initial).toMatchObject({ status: 200, text: "first" });
		expect(streams).toHaveBeenCalledExactlyOnceWith(png);
		const tag = String(initial.headers.etag);
		expect(tag).toMatch(/^W\/"[^"]+"$/);
		const headers = {
			etag: tag,
			"cache-control": "private, no-cache",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
		};
		expect(initial.headers).toMatchObject(headers);
		for (const match of [tag, `"old,tag", ${tag.slice(2)}`, ['W/"old"', tag], "*"]) {
			const hit = await request(url + token, { "If-None-Match": match });
			expect(hit).toMatchObject({ status: 304, text: "", headers });
		}
		const denied = await request(`${url}wrong`, { "If-None-Match": tag });
		expect(denied.status).toBe(401);
		expect(denied.headers.etag).toBeUndefined();
		expect(streams).toHaveBeenCalledOnce();
		await writeFile(png, "other");
		await utimes(png, 1, 1);
		const changed = await request(url + token, { "If-None-Match": tag });
		expect(changed).toMatchObject({ status: 200, text: "other" });
		expect(changed.headers.etag).not.toBe(tag);
		await writeFile(png, "longer");
		await utimes(png, 1, 1);
		const resized = await request(url + token, { "If-None-Match": String(changed.headers.etag) });
		expect(resized).toMatchObject({ status: 200, text: "longer" });
		expect(resized.headers.etag).not.toBe(changed.headers.etag);
	});

	it("对全部 /api/wenyou/* 强制 token 鉴权，未配置 provider 时 404", async () => {
		const dir = await tempDir();
		const png = join(dir, "map.png");
		await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		const server = await start(0, backend(), { wenyou: wenyouStub(png) });
		const base = `http://127.0.0.1:${server.status().port}`;
		const paths = [
			"/api/wenyou/worlds",
			"/api/wenyou/overview?world=w1",
			`/api/wenyou/canon?world=w1&path=${encodeURIComponent("01-设定与国力实册/甲.md")}`,
			"/api/wenyou/source?world=w1&sourceId=qq-1",
			`/api/wenyou/asset?world=w1&path=${encodeURIComponent("03-地图与图集/北线.png")}`,
		];
		for (const path of paths) {
			expect((await request(`${base}${path}`)).status).toBe(401);
			expect((await request(`${base}${path}${path.includes("?") ? "&" : "?"}t=wrong`)).status).toBe(401);
		}
		const bare = await start(0, backend());
		expect(
			(await request(`http://127.0.0.1:${bare.status().port}/api/wenyou/worlds?t=${token}`)).status,
		).toBe(404);
	});

	it("鉴权后返回世界/总览/定稿/原文与地图位图，且不泄漏本机绝对路径", async () => {
		const dir = await tempDir();
		const png = join(dir, "map.png");
		await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		const provider = wenyouStub(png);
		const server = await start(0, backend(), { wenyou: provider });
		const base = `http://127.0.0.1:${server.status().port}`;
		const auth = `t=${token}`;

		const worlds = await request(`${base}/api/wenyou/worlds?${auth}`);
		expect(worlds.status).toBe(200);
		expect(JSON.parse(worlds.text).worlds[0]).toMatchObject({ worldKey: "w1", pendingRulingCount: 1 });

		const overview = await request(`${base}/api/wenyou/overview?world=w1&${auth}`);
		expect(overview.status).toBe(200);
		expect(JSON.parse(overview.text)).toMatchObject({
			worldKey: "w1",
			worldId: "jingping",
			totalEvidenceCount: 42,
		});
		expect(overview.text).not.toContain(dir);
		expect(overview.text).not.toContain("Users");

		expect((await request(`${base}/api/wenyou/overview?world=ghost&${auth}`)).status).toBe(404);
		expect((await request(`${base}/api/wenyou/overview?${auth}`)).status).toBe(400);

		const canon = await request(
			`${base}/api/wenyou/canon?world=w1&path=${encodeURIComponent("04-编年史与条约/乙.md")}&${auth}`,
		);
		expect(canon.status).toBe(200);
		expect(JSON.parse(canon.text)).toMatchObject({ relPath: "04-编年史与条约/乙.md" });
		expect(
			(
				await request(
					`${base}/api/wenyou/canon?world=ghost&path=${encodeURIComponent("01-设定与国力实册/甲.md")}&${auth}`,
				)
			).status,
		).toBe(404);

		const source = await request(`${base}/api/wenyou/source?world=w1&sourceId=qq-1&window=999&${auth}`);
		expect(source.status).toBe(200);
		expect(provider.windows).toEqual([100]);
		expect((await request(`${base}/api/wenyou/source?world=w1&${auth}`)).status).toBe(400);
		expect((await request(`${base}/api/wenyou/source?world=w1&sourceId=qq-404&${auth}`)).status).toBe(404);

		const asset = await request(
			`${base}/api/wenyou/asset?world=w1&path=${encodeURIComponent("03-地图与图集/北线.png")}&${auth}`,
		);
		expect(asset.status).toBe(200);
		expect(asset.text.length).toBeGreaterThan(0);

		const svgAsset = await request(
			`${base}/api/wenyou/asset?world=w1&path=${encodeURIComponent("05-沙盘与图集/河朔态势图.svg")}&${auth}`,
		);
		expect(svgAsset.status).toBe(200);
		expect(svgAsset.headers["content-type"]).toBe("image/svg+xml");
		expect(svgAsset.headers["x-content-type-options"]).toBe("nosniff");
		expect(String(svgAsset.headers["content-security-policy"])).toContain("sandbox");
		expect(String(svgAsset.headers["content-security-policy"])).toContain("default-src 'none'");
	});

	it("对 private/、.wenyou/、路径穿越与非图片扩展名一律 403", async () => {
		const dir = await tempDir();
		const png = join(dir, "map.png");
		await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		const server = await start(0, backend(), { wenyou: wenyouStub(png) });
		const base = `http://127.0.0.1:${server.status().port}`;
		const auth = `t=${token}`;
		const assetPaths = [
			"private/secret.png",
			".wenyou/cache.png",
			"03-地图与图集/../private/secret.png",
			"03-地图与图集/../../../etc/passwd.png",
			"03-地图与图集/index.html",
			"03-地图与图集/script.js",
			"03-地图与图集/北线.png.exe",
			"C:/Windows/system32/x.png",
			"03-地图与图集/未登记.png",
			"05-沙盘与图集/未登记.svg",
		];
		for (const path of assetPaths) {
			const response = await request(
				`${base}/api/wenyou/asset?world=w1&path=${encodeURIComponent(path)}&${auth}`,
			);
			expect(response.status, path).toBe(403);
		}
		const canonPaths = [
			"02-局势简报与台账/briefings/a.md",
			"private/a.md",
			".wenyou/a.md",
			"01-设定与国力实册/../private/a.md",
			"01-设定与国力实册/a.txt",
		];
		for (const path of canonPaths) {
			const response = await request(
				`${base}/api/wenyou/canon?world=w1&path=${encodeURIComponent(path)}&${auth}`,
			);
			expect(response.status, path).toBe(403);
		}
	});

	it("createLanWenyouProvider 与 WenyouService 联调：桌面端标为已裁定后手机端不重复且不复活", async () => {
		const dir = await tempDir();
		const wenyou = new WenyouService(() => {});
		await wenyou.initCampaign(dir, { worldTitle: "联调世界", currentEra: "景平七年春" });
		await wenyou.publishBriefing({
			cwd: dir,
			title: "河朔初报",
			turnLabel: "景平七年春",
			headline: "北岸对峙",
			progressItems: [
				{ title: "渡口夜袭检定", detail: "待掷骰", status: "pending_roll", sourceRefs: ["qq-1"] },
			],
			diplomacySummary: "诸侯观望",
			intelChecks: [],
			strategicJudgment: "先守后攻",
		});
		const before = await wenyou.getOverview(dir);
		const target = before.pendingRulings?.find((r) => r.title === "渡口夜袭检定");
		expect(target?.status).toBe("pending");
		await wenyou.updatePendingRuling(dir, { id: target!.id, status: "resolved", note: "已掷骰通过" });

		const fakeBackend = {
			...backend(),
			getLoadedSessions: () => [{ meta: { sessionId: "s1", cwd: dir, name: "test", active: true } } as never],
			querySessionCatalog: async () => ({ sessions: [], revision: "1", complete: true, errors: 0 }),
			wenyou,
		};
		const provider = createLanWenyouProvider({
			backend: fakeBackend as never,
			extraWorldRoots: async () => [],
		});
		const worlds = await provider.listWorlds();
		expect(worlds).toHaveLength(1);
		expect(worlds[0]).not.toHaveProperty("pendingRulingCount");

		const lanOverview = await provider.getOverview(worlds[0]!.worldKey);
		expect(lanOverview?.pendingRulings.filter((item) => item.status === "pending")).toHaveLength(0);
		expect(lanOverview?.pendingRulings).toHaveLength(1);
		expect(lanOverview?.pendingRulings[0]).toMatchObject({
			id: target!.id,
			status: "resolved",
			resolutionNote: "已掷骰通过",
		});
	});
});
