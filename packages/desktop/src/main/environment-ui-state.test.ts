import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { environmentEntityKey } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs/promises", { spy: true });
vi.mock("electron", () => ({ app: { getPath: () => fixture.root } }));
vi.mock("@percho/backend", async () => ({
	JsonStore: (await import("../../../backend/src/json-store")).JsonStore,
}));

import {
	loadEnvironmentUiState,
	saveEnvironmentUiState,
	setEnvironmentUiAuthorization,
} from "./environment-ui-state";

const env = { kind: "ssh", connectionId: "fixture", environmentId: "remote" } as const;
const state = () => ({
	version: 1,
	projects: [environmentEntityKey(env, "/private/project")],
	dailyDirs: [],
	pinnedSessions: [],
	pinnedProjects: [],
	expandedGroups: [],
	expandedGroupsTouched: true,
	lastCwd: null,
	workspace: { members: [], activeFile: null, recentFile: null },
	catalog: [],
});
beforeEach(async () => {
	const parent = resolve("../../.local/tmp/ssh-remote-runtime/plugin-state-tests");
	await mkdir(parent, { recursive: true });
	fixture.root = await mkdtemp(join(parent, "case-"));
});
afterEach(async () => {
	await rm(fixture.root, { recursive: true, force: true });
});
describe("remote navigation data exposure", () => {
	it("reads the previous record once for both authorization and replacement", async () => {
		const path = join(fixture.root, "environment-ui-state.json");
		await writeFile(path, JSON.stringify(state()));
		const authorize = vi.fn(async () => {});
		setEnvironmentUiAuthorization(authorize);
		vi.mocked(readFile).mockClear();
		await saveEnvironmentUiState({ ...state(), projects: ["/local"] });
		expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === path)).toHaveLength(1);
		expect(authorize).toHaveBeenCalledOnce();
		expect(JSON.parse(await readFile(path, "utf8")).projects).toEqual(["/local"]);
	});
	it("checks a queued local replacement against the preceding remote write", async () => {
		const authorize = vi
			.fn<() => Promise<void>>()
			.mockResolvedValueOnce(undefined)
			.mockRejectedValue(new Error("declined"));
		setEnvironmentUiAuthorization(authorize);
		const remote = saveEnvironmentUiState(state());
		const local = saveEnvironmentUiState({ ...state(), projects: ["/local"] });
		await Promise.all([expect(remote).resolves.toBeUndefined(), expect(local).rejects.toThrow("declined")]);
		expect(authorize).toHaveBeenCalledTimes(2);
		const saved = await readFile(join(fixture.root, "environment-ui-state.json"), "utf8");
		expect(JSON.parse(saved).projects).toEqual(state().projects);
	});

	it("requires authorization for a record containing only a hidden remote identity, without overwriting it on refusal", async () => {
		const path = join(fixture.root, "environment-ui-state.json");
		const hidden = {
			...state(),
			projects: [],
			hiddenProjects: [environmentEntityKey(env, "/private/project")],
		};
		const original = JSON.stringify(hidden);
		await writeFile(path, original);
		const authorize = vi.fn(async () => {
			throw new Error("declined");
		});
		setEnvironmentUiAuthorization(authorize);
		await expect(loadEnvironmentUiState()).rejects.toThrow("declined");
		await expect(saveEnvironmentUiState({ ...hidden, hiddenProjects: [] })).rejects.toThrow("declined");
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(await readFile(path, "utf8")).toBe(original);
		setEnvironmentUiAuthorization(async () => {});
		expect((await loadEnvironmentUiState())?.hiddenProjects).toEqual(hidden.hiddenProjects);
		await writeFile(path, JSON.stringify({ ...hidden, hiddenProjects: [] }));
		setEnvironmentUiAuthorization(authorize);
		await expect(saveEnvironmentUiState(hidden)).rejects.toThrow("declined");
		expect(JSON.parse(await readFile(path, "utf8")).hiddenProjects).toEqual([]);
	});
	it("distinguishes missing navigation from malformed JSON and invalid records without overwriting them", async () => {
		setEnvironmentUiAuthorization(async () => {});
		const path = join(fixture.root, "environment-ui-state.json");
		expect(await loadEnvironmentUiState()).toBeNull();
		for (const original of [
			"{broken",
			JSON.stringify({ version: 2 }),
			"null",
			JSON.stringify({ ...state(), hiddenProjects: null }),
		]) {
			await writeFile(path, original);
			await expect(loadEnvironmentUiState()).rejects.toThrow();
			await expect(saveEnvironmentUiState(state())).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe(original);
		}
	});
	it("propagates read I/O errors instead of treating them as missing", async () => {
		await mkdir(join(fixture.root, "environment-ui-state.json"));
		await expect(loadEnvironmentUiState()).rejects.toThrow();
		await expect(saveEnvironmentUiState(state())).rejects.toThrow();
	});
	it("does not return cached remote data before workbench approval", async () => {
		await writeFile(join(fixture.root, "environment-ui-state.json"), JSON.stringify(state()));
		let release!: () => void,
			settled = false;
		const authorize = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		setEnvironmentUiAuthorization(authorize);
		const loading = loadEnvironmentUiState().then((value) => {
			settled = true;
			return value;
		});
		await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
		expect(settled).toBe(false);
		release();
		expect((await loading)?.projects).toEqual(state().projects);
	});
	it("refusal cannot overwrite retained remote navigation with a local-only fallback", async () => {
		const path = join(fixture.root, "environment-ui-state.json"),
			original = JSON.stringify(state());
		await writeFile(path, original);
		setEnvironmentUiAuthorization(async () => {
			throw new Error("declined");
		});
		await expect(loadEnvironmentUiState()).rejects.toThrow("declined");
		await expect(saveEnvironmentUiState({ ...state(), projects: ["/local"] })).rejects.toThrow("declined");
		expect(await readFile(path, "utf8")).toBe(original);
	});
});
