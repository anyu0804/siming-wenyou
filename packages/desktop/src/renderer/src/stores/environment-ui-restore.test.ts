import {
	environmentEntityKey,
	LOCAL_ENVIRONMENT,
	parseEnvironmentUiState,
	type SessionCatalogReference,
} from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand";

const fixture = vi.hoisted(() => ({
	cleanup: [] as (() => void)[],
	reset: [] as (() => void)[],
	read: vi.fn(),
	save: vi.fn(),
	loaded: vi.fn(),
	open: vi.fn(),
	switch: vi.fn(),
	verify: vi.fn(),
	daily: vi.fn(),
}));
function trackStore<T>(store: StoreApi<T>): StoreApi<T> {
	const subscribe = store.subscribe;
	store.subscribe = (listener) => {
		const off = subscribe(listener);
		fixture.cleanup.push(off);
		return off;
	};
	fixture.reset.push(() => store.setState(store.getInitialState(), true));
	return store;
}
vi.mock("../api", () => ({
	getPi: () => ({
		loadEnvironmentUiState: fixture.read,
		saveEnvironmentUiState: fixture.save,
		saveUiState: async () => {},
	}),
}));
vi.mock("../environment-api", () => ({
	getExecutionApi: () => ({
		getLoadedSessions: fixture.loaded,
		verifySessionCatalog: fixture.verify,
		getDailyDir: fixture.daily,
	}),
}));
vi.mock("./session-workspace", async () => {
	const { create } = await import("zustand");
	return {
		isWorkspaceRecording: () => true,
		useSessionWorkspaceStore: trackStore(
			create((set) => ({
				members: [] as { file: string; sessionId: string }[],
				activeFile: null,
				recentFile: null,
				epoch: 0,
				removeMember: (file: string) =>
					set((state: { members: { file: string; sessionId: string }[] }) => ({
						members: state.members.filter((item) => item.file !== file),
					})),
			})),
		),
	};
});
vi.mock("./sessions", async () => {
	const { create } = await import("zustand");
	return {
		useSessionsStore: trackStore(
			create(() => ({
				sessions: [],
				activeSessionId: null,
				cwd: null,
				newSessionDraft: null,
				openFromHistory: fixture.open,
				switchSession: fixture.switch,
			})),
		),
	};
});
vi.mock("./remote-connection", async () => {
	const { create } = await import("zustand");
	return { useRemoteConnectionStore: trackStore(create(() => ({ status: { state: "disconnected" } }))) };
});
const remote = { kind: "ssh", connectionId: "company", environmentId: "data" } as const;
const key = (value: string) => environmentEntityKey(remote, value);
const snapshot = () => ({
	version: 1,
	projects: ["/local", key("/remote")],
	pinnedSessions: [key("remote-id"), "local-id"],
	pinnedProjects: [key("/remote"), "/local"],
	expandedGroups: [],
	expandedGroupsTouched: true,
	lastCwd: key("/remote"),
	workspace: {
		members: [
			{ file: key("/remote/r.jsonl"), sessionId: key("remote-id") },
			{ file: "/local/l.jsonl", sessionId: "local-id" },
		],
		activeFile: key("/remote/r.jsonl"),
		recentFile: "/local/l.jsonl",
	},
	catalog: [
		{
			sessionId: key("remote-id"),
			sessionFile: key("/remote/r.jsonl"),
			cwd: key("/remote"),
			createdAt: 1,
			messageCount: 0,
			active: true,
			permissionMode: "fullAccess",
			secret: "must-not-persist",
		},
	],
});
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	fixture.read.mockResolvedValue(parseEnvironmentUiState(snapshot()));
	fixture.save.mockResolvedValue(undefined);
	fixture.loaded.mockResolvedValue([]);
	fixture.verify.mockReset();
	fixture.verify.mockImplementation(async ({ references }) =>
		references.map((reference: unknown) => ({ reference, status: "unknown" })),
	);
});
afterEach(async () => {
	await (await import("./environment-ui-restore")).stopEnvironmentUiPersistence();
	for (const off of fixture.cleanup.splice(0)) off();
	for (const reset of fixture.reset) reset();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
async function stores() {
	return {
		projects: (await import("./projects")).useProjectsStore,
		prefs: (await import("./ui-preferences")).useUiPreferencesStore,
		workspace: (await import("./session-workspace")).useSessionWorkspaceStore,
		sessions: (await import("./sessions")).useSessionsStore,
		remote: (await import("./remote-connection")).useRemoteConnectionStore,
	};
}

async function startWatching() {
	const api = await import("./environment-ui-restore");
	await api.initEnvironmentUiState();
	await api.flushEnvironmentUiState();
	const state = await stores();
	fixture.save.mockClear();
	vi.useFakeTimers();
	return { api, ...state };
}

describe("navigation persistence", () => {
	it("skips projection and serialization for search, sidebar resizing and transient updates", async () => {
		const { projects, prefs, sessions, workspace } = await startWatching();
		const daily = vi.spyOn(await import("../lib/daily"), "getDailyDirsCached");
		const stringify = vi.spyOn(JSON, "stringify");
		for (let i = 0; i < 10; i++) {
			projects.getState().setSearch(`query-${i}`);
			prefs.getState().previewSidebarWidth(320 + i);
		}
		projects.setState({ loading: true });
		sessions.setState({ trustVersion: 1 });
		workspace.setState({ epoch: 1 });
		vi.advanceTimersByTime(500);
		const serializations = stringify.mock.calls.length;
		stringify.mockRestore();
		expect(projects.getState().search).toBe("query-9");
		expect(prefs.getState().sidebarWidth).toBe(329);
		expect(daily).not.toHaveBeenCalled();
		expect(serializations).toBe(0);
		expect(fixture.save).not.toHaveBeenCalled();
		projects.setState({ addedProjects: ["/changed"] });
		await vi.advanceTimersByTimeAsync(200);
		expect(daily).toHaveBeenCalledOnce();
		expect(fixture.save).toHaveBeenCalledOnce();
	});
	it("projects once 200 ms after the last relevant change across stores", async () => {
		const { projects, prefs, workspace } = await startWatching();
		const daily = vi.spyOn(await import("../lib/daily"), "getDailyDirsCached");
		projects.setState({ addedProjects: ["/first"] });
		vi.advanceTimersByTime(150);
		prefs.setState({ expandedGroups: ["/last"] });
		projects.setState({ addedProjects: ["/last"] });
		workspace.setState({ activeFile: "/local/l.jsonl" });
		vi.advanceTimersByTime(199);
		projects.getState().setSearch("does not postpone the save");
		expect(daily).not.toHaveBeenCalled();
		expect(fixture.save).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(daily).toHaveBeenCalledOnce();
		expect(fixture.save).toHaveBeenCalledOnce();
		expect(fixture.save.mock.calls[0]?.[0].state).toMatchObject({
			projects: ["/last"],
			expandedGroups: ["/last"],
			workspace: { activeFile: "/local/l.jsonl" },
		});
	});
	it("tracks the active directory without scheduling writes for other draft fields", async () => {
		const { sessions } = await startWatching();
		const draft = {
			cwd: "/draft",
			model: null,
			thinkingLevel: "medium",
			permissionMode: "default" as const,
			modelResolved: false,
			thinkingResolved: false,
			generation: 1,
		};
		sessions.setState({ newSessionDraft: draft });
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save.mock.calls[0]?.[0].state.lastCwd).toBe("/draft");
		sessions.setState({ newSessionDraft: { ...draft, thinkingLevel: "high" } });
		expect(vi.getTimerCount()).toBe(0);
		sessions.setState({ activeSessionId: "loading", cwd: "/fallback" });
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save.mock.calls[1]?.[0].state.lastCwd).toBe("/fallback");
		sessions.setState({ cwd: "/updated" });
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save.mock.calls[2]?.[0].state.lastCwd).toBe("/updated");
	});
	it("flushes manual and project visibility saves immediately and cancels the timer", async () => {
		const { api, prefs } = await startWatching();
		const { hideProject } = await import("./project-visibility");
		prefs.setState({ lastCwd: "/manual" });
		const manual = api.flushEnvironmentUiState();
		expect(fixture.save).toHaveBeenCalledOnce();
		expect((await manual).lastCwd).toBe("/manual");
		expect(vi.getTimerCount()).toBe(0);
		prefs.setState({ pinnedProjects: ["/pending"] });
		const hiding = hideProject("/local");
		expect(fixture.save).toHaveBeenCalledTimes(2);
		expect(await hiding).toBe(true);
		expect(fixture.save.mock.calls[1]?.[0].state).toMatchObject({
			hiddenProjects: ["/local"],
			pinnedProjects: ["/pending"],
		});
		expect(vi.getTimerCount()).toBe(0);
	});
	it("retries a failed write immediately and clears a validation error on an unchanged retry", async () => {
		const { api, projects } = await startWatching();
		const { useNavigationPersistenceStatus: status } = await import("./navigation-persistence-status");
		fixture.save.mockRejectedValueOnce(new Error("disk error"));
		projects.setState({ addedProjects: ["/retry"] });
		await expect(api.flushEnvironmentUiState()).rejects.toThrow("disk error");
		expect(status.getState().saveError).toBe(true);
		expect(api.getLastSavedEnvironmentUiState()?.projects).toEqual(snapshot().projects);
		const retry = api.flushEnvironmentUiState();
		expect(fixture.save).toHaveBeenCalledTimes(2);
		expect((await retry).projects).toEqual(["/retry"]);
		expect(status.getState().saveError).toBe(false);
		projects.setState({ addedProjects: [""] });
		await expect(api.flushEnvironmentUiState()).rejects.toThrow("Invalid navigation preferences");
		expect(status.getState().saveError).toBe(true);
		projects.setState({ addedProjects: ["/retry"] });
		await api.flushEnvironmentUiState();
		expect(status.getState().saveError).toBe(false);
		expect(fixture.save).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("flushes on beforeunload and stop, then detaches all subscriptions", async () => {
		vi.stubGlobal("window", new EventTarget());
		const { api, prefs, projects } = await startWatching();
		prefs.setState({ lastCwd: "/closing" });
		window.dispatchEvent(new Event("beforeunload"));
		expect(fixture.save.mock.calls[0]?.[0].state.lastCwd).toBe("/closing");
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(0);
		projects.setState({ addedProjects: ["/final"] });
		await api.stopEnvironmentUiPersistence();
		expect(fixture.save.mock.calls[1]?.[0].state.projects).toEqual(["/final"]);
		prefs.setState({ lastCwd: "/ignored" });
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(500);
		expect(fixture.save).toHaveBeenCalledTimes(2);
	});
	it("hands the last snapshot to IPC before unload even while an earlier save is blocked", async () => {
		vi.stubGlobal("window", new EventTarget());
		const { api, prefs } = await startWatching();
		let release!: () => void;
		fixture.save.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		prefs.setState({ lastCwd: "/first" });
		const first = api.flushEnvironmentUiState();
		prefs.setState({ lastCwd: "/closing" });
		window.dispatchEvent(new Event("beforeunload"));
		expect(fixture.save.mock.calls[1]?.[0].state.lastCwd).toBe("/closing");
		expect(vi.getTimerCount()).toBe(0);
		const closing = api.flushEnvironmentUiState();
		release();
		await first;
		expect((await closing).lastCwd).toBe("/closing");
		expect(fixture.save).toHaveBeenCalledTimes(2);
	});
});

describe("mixed navigation cold start", () => {
	it("merges only present metadata once per verification batch and coalesces the writes", async () => {
		const members = Array.from({ length: 102 }, (_, i) => ({ file: `/${i}.jsonl`, sessionId: `s${i}` }));
		const catalog = members.map(({ file, sessionId }) => ({
			sessionId,
			sessionFile: file,
			cwd: "/local",
			active: false,
			createdAt: 1,
			messageCount: 0,
		}));
		const byId = new Map(catalog.map((meta) => [meta.sessionId, meta]));
		fixture.read.mockResolvedValue(
			parseEnvironmentUiState({
				...snapshot(),
				workspace: { members, activeFile: null, recentFile: null },
				pinnedSessions: ["s0"],
				catalog: [],
			}),
		);
		fixture.verify.mockImplementation(async ({ references }: { references: SessionCatalogReference[] }) =>
			references.map((reference) => ({
				reference,
				status: reference.sessionId === "s0" ? "unknown" : "present",
				meta: reference.sessionId === "s1" ? undefined : byId.get(reference.sessionId ?? ""),
			})),
		);
		const api = await import("./environment-ui-restore");
		const { projects } = await stores();
		const merge = vi.spyOn(projects.getState(), "mergeKnownSessions");
		vi.useFakeTimers();
		await api.initEnvironmentUiState();
		await vi.advanceTimersByTimeAsync(0);
		expect(fixture.verify).toHaveBeenCalledTimes(2);
		expect(merge).toHaveBeenCalledTimes(2);
		expect(merge).toHaveBeenNthCalledWith(1, catalog.slice(2, 100));
		expect(merge).toHaveBeenNthCalledWith(2, catalog.slice(100));
		expect(fixture.save).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save).toHaveBeenCalledTimes(2);
		expect(fixture.save.mock.calls[1]?.[0].state.catalog).toEqual(catalog.slice(2));
	});
	it("逐项未知保留成员，归档成员和置顶被裁剪，等待期间新增成员保留", async () => {
		let release!: (results: unknown[]) => void;
		fixture.verify.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		const extra = { file: "/local/new.jsonl", sessionId: "new" };
		s.workspace.setState({ members: [...s.workspace.getState().members, extra] });
		const reference = { sessionFile: key("/remote/r.jsonl"), sessionId: key("remote-id") };
		release([{ reference, status: "archived", meta: snapshot().catalog[0] }]);
		await vi.waitFor(() =>
			expect(s.workspace.getState().members).toEqual([snapshot().workspace.members[1], extra]),
		);
		expect(s.prefs.getState().pinnedSessions).toEqual(["local-id"]);
		expect(fixture.verify).toHaveBeenCalledTimes(2);
	});
	it("restores the single mixed order and explicit empty expansion, retaining offline references", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		expect(s.workspace.getState().members.map((item) => item.file)).toEqual(
			snapshot().workspace.members.map((item) => item.file),
		);
		expect(s.prefs.getState().expandedGroups).toEqual([]);
		expect(s.prefs.getState().expandedGroupsTouched).toBe(true);
		expect(s.workspace.getState().activeFile).toBeNull();
		await Promise.resolve();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(s.projects.getState().addedProjects).toContain(key("/remote"));
		const saved = fixture.save.mock.calls.at(-1)?.[0].state;
		expect(JSON.stringify(saved)).not.toContain("must-not-persist");
		expect(saved.catalog[0].active).toBe(false);
	});
	it("远端稍后连接也不会自动打开旧对话或改绑已有项目", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.remote.setState({ status: { revision: 1, state: "connected", environment: remote } });
		await Promise.resolve();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(fixture.switch).not.toHaveBeenCalled();
		s.remote.setState({
			status: { revision: 2, state: "connected", environment: { ...remote, environmentId: "replacement" } },
		});
		expect(s.projects.getState().addedProjects).toContain(key("/remote"));
	});
	it("远端仍存活的零消息会话保留为成员，不在启动时切入或请求历史", async () => {
		fixture.loaded.mockResolvedValue([{ meta: snapshot().catalog[0] }]);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.remote.setState({ status: { revision: 1, state: "connected", environment: remote } });
		await Promise.resolve();
		expect(fixture.switch).not.toHaveBeenCalled();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(s.workspace.getState().members).toEqual(snapshot().workspace.members);
		expect(s.workspace.getState().activeFile).toBeNull();
	});
	it("混合工作区中上次查看的是本机对话时也从空白页开始", async () => {
		const value = snapshot();
		value.workspace.activeFile = "/local/l.jsonl";
		fixture.read.mockResolvedValue(parseEnvironmentUiState(value));
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		expect(s.workspace.getState().members).toEqual(value.workspace.members);
		expect(s.workspace.getState().activeFile).toBeNull();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(fixture.switch).not.toHaveBeenCalled();
	});
	it("does not publish an empty mixed authority before legacy restoration finishes", async () => {
		fixture.read.mockResolvedValue(null);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.prefs.setState({ lastCwd: "/local" });
		expect(fixture.save).not.toHaveBeenCalled();
		s.workspace.setState({
			members: [{ file: "/legacy/a.jsonl", sessionId: "a" }],
			activeFile: "/legacy/a.jsonl",
		});
		api.startEnvironmentUiPersistence();
		expect(fixture.save.mock.calls[0]?.[0].state.workspace.members[0].file).toBe("/legacy/a.jsonl");
	});
	it("serializes mixed order writes and keeps the last reorder while a save is pending", async () => {
		vi.useFakeTimers();
		let release!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		const original = s.workspace.getState().members;
		s.workspace.setState({ members: [...original].reverse() });
		s.workspace.setState({ members: original });
		s.workspace.setState({ members: [...original].reverse() });
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save).toHaveBeenCalledOnce();
		release();
		await vi.advanceTimersByTimeAsync(0);
		expect(fixture.save).toHaveBeenCalledTimes(2);
		expect(
			fixture.save.mock.calls[1]?.[0].state.workspace.members.map((item: { file: string }) => item.file),
		).toEqual([...original].reverse().map((item) => item.file));
	});
	it("decodes each remote member and catalog field once and rejects malformed keys", () => {
		const value = {
			...snapshot(),
			projects: [],
			pinnedSessions: [],
			pinnedProjects: [],
			lastCwd: null,
			workspace: {
				members: [{ file: key("/other.jsonl"), sessionId: key("other") }],
				activeFile: null,
				recentFile: null,
			},
		};
		const decode = vi.spyOn(JSON, "parse");
		const parsed = parseEnvironmentUiState(value);
		const calls = decode.mock.calls.length;
		decode.mockRestore();
		expect(parsed?.workspace).toEqual(value.workspace);
		expect(calls).toBe(5);
		const meta = value.catalog[0];
		for (const sessionFile of ["percho-env-v1:%", "/local.jsonl", "", "x".repeat(32769)]) {
			expect(parseEnvironmentUiState({ ...value, catalog: [{ ...meta, sessionFile }] })).toBeNull();
		}
	});
	it("rejects corrupted and cross-environment references without treating them as local", () => {
		expect(
			parseEnvironmentUiState({
				...snapshot(),
				workspace: { ...snapshot().workspace, members: [{ file: "/local/a", sessionId: key("remote-id") }] },
			}),
		).toBeNull();
		expect(parseEnvironmentUiState({ version: 2 })).toBeNull();
		expect(parseEnvironmentUiState(null)).toBeNull();
		expect(
			parseEnvironmentUiState({
				...snapshot(),
				projects: [environmentEntityKey(LOCAL_ENVIRONMENT, "percho-env-v1:literal")],
			})?.projects,
		).toHaveLength(1);
	});
	it("persists newly discovered dailyDirs and awaits in-flight flushing on stop", async () => {
		vi.useFakeTimers();
		const dailyMod = await import("../lib/daily");
		dailyMod.setDailyDirForTest(null);
		fixture.daily.mockResolvedValue("/fresh-daily");
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const before = fixture.save.mock.calls.length;

		let release!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		await dailyMod.initDailyDir();
		await vi.advanceTimersByTimeAsync(200);
		expect(fixture.save).toHaveBeenCalledTimes(before + 1);
		expect(fixture.save.mock.calls[before]?.[0].state.dailyDirs).toContain("/fresh-daily");

		// Even with no pending debounce timer, stopEnvironmentUiPersistence awaits the in-flight save.
		let stopped = false;
		const stopPromise = api.stopEnvironmentUiPersistence().then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false);
		release();
		await stopPromise;
		expect(stopped).toBe(true);
		dailyMod.setDailyDirForTest(null);
	});
});
