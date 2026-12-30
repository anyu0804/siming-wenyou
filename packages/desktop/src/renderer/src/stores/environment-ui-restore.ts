import {
	type EnvironmentUiState,
	environmentEntityRef,
	environmentKey,
	parseEnvironmentUiState,
	type SessionCatalogReference,
	type SessionMeta,
} from "@percho/shared";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { selectActiveCwd } from "../lib/active-cwd";
import { getDailyDirsCached, rememberDailyDirectory, subscribeDailyDirs } from "../lib/daily";
import { markMixedWorkspaceState } from "../lib/mixed-workspace-state";
import { useNavigationPersistenceStatus } from "./navigation-persistence-status";
import { configureProjectVisibilityPersistence, useProjectVisibilityStore } from "./project-visibility";
import { useProjectsStore } from "./projects";
import { isWorkspaceRecording, useSessionWorkspaceStore } from "./session-workspace";
import { useSessionsStore } from "./sessions";
import { useUiPreferencesStore } from "./ui-preferences";

type SaveFailure = { version: number; error: unknown };
type PendingSave = {
	state: EnvironmentUiState;
	version: number;
	submitted?: Promise<SaveFailure | null>;
};

let initialized = false;
let readSucceeded = false;
const pending: PendingSave[] = [];
let flushing: Promise<SaveFailure | null> | null = null;
let lastProjection = "";
let version = 0;
let acknowledgedVersion = 0;
let lastSaved: EnvironmentUiState | null = null;
let subscriptions: (() => void)[] = [];
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function project(): EnvironmentUiState {
	const projects = useProjectsStore.getState(),
		prefs = useUiPreferencesStore.getState(),
		workspace = useSessionWorkspaceStore.getState();
	const catalog = new Map(projects.allSessions.map((meta) => [meta.sessionId, meta]));
	for (const meta of useSessionsStore.getState().sessions) catalog.set(meta.sessionId, meta);
	const state = parseEnvironmentUiState({
		version: 1,
		projects: projects.addedProjects,
		hiddenProjects: useProjectVisibilityStore.getState().hiddenProjects,
		dailyDirs: getDailyDirsCached(),
		pinnedSessions: prefs.pinnedSessions,
		pinnedProjects: prefs.pinnedProjects,
		expandedGroups: prefs.expandedGroups,
		expandedGroupsTouched: prefs.expandedGroupsTouched,
		lastCwd: selectActiveCwd(useSessionsStore.getState()) ?? prefs.lastCwd,
		workspace: {
			members: workspace.members,
			activeFile: workspace.activeFile,
			recentFile: workspace.recentFile,
		},
		catalog: [...catalog.values()].filter((meta) => !meta.readOnly).slice(0, 10000),
	});
	if (!state) throw new Error("Invalid navigation preferences");
	return state;
}

export function getLastSavedEnvironmentUiState(): EnvironmentUiState | null {
	return lastSaved;
}

async function submitSave(next: PendingSave): Promise<SaveFailure | null> {
	try {
		await getPi().saveEnvironmentUiState({ state: next.state });
		return null;
	} catch (error) {
		return { version: next.version, error };
	}
}

async function drainSaves(): Promise<SaveFailure | null> {
	for (let next = pending.shift(); next; next = pending.shift()) {
		const failure = await (next.submitted ?? submitSave(next));
		if (failure) {
			if (!pending.length) pending.push({ state: next.state, version: next.version });
			useNavigationPersistenceStatus.setState({ saveError: true });
			return failure;
		}
		lastSaved = next.state;
		acknowledgedVersion = next.version;
		useNavigationPersistenceStatus.setState({ saveError: false });
	}
	return null;
}

export async function flushEnvironmentUiState(): Promise<EnvironmentUiState> {
	if (!readSucceeded || !subscriptions.length) throw new Error("Navigation preferences are not ready");
	cancelScheduledPersist();
	let state: EnvironmentUiState;
	try {
		state = project();
	} catch (error) {
		useNavigationPersistenceStatus.setState({ saveError: true });
		throw error;
	}
	// A valid retry may already match the acknowledged snapshot and need no further write.
	// Clear the previous attempt's error; a new validation or write failure reports itself.
	if (useNavigationPersistenceStatus.getState().saveError)
		useNavigationPersistenceStatus.setState({ saveError: false });
	const projection = JSON.stringify(state);
	if (projection !== lastProjection) {
		lastProjection = projection;
		// Keep at most one unsent snapshot. A cancelled unload may still have a reply due.
		const latest = pending.at(-1);
		if (latest && !latest.submitted) pending.pop();
		pending.push({ state, version: ++version });
	}
	const target = version;
	while (acknowledgedVersion < target || !lastSaved) {
		flushing ??= drainSaves().finally(() => {
			flushing = null;
		});
		const failure = await flushing;
		// A newer pending projection is independent of an older failed write.
		if (failure && acknowledgedVersion < target && failure.version >= target) throw failure.error;
	}
	return lastSaved;
}

function persist(): Promise<void> {
	const result = flushEnvironmentUiState().then(() => {});
	void result.catch((error) => console.warn("Environment navigation preferences could not be saved", error));
	return result;
}

function cancelScheduledPersist(): void {
	if (persistTimer === undefined) return;
	clearTimeout(persistTimer);
	persistTimer = undefined;
}

function schedulePersist(): void {
	cancelScheduledPersist();
	// Defer the entire projection, including catalog validation and serialization.
	persistTimer = setTimeout(persist, 200);
}

function onBeforeUnload(): void {
	if (persistTimer !== undefined) void persist();
	// The renderer may disappear before an older IPC resolves. Hand the last snapshot to
	// the main process's per-path queue now, keeping replies in order if unload is cancelled.
	const latest = pending.at(-1);
	if (flushing && latest) latest.submitted ??= submitSave(latest);
}

/** Before React mounts: hydrate once, then observe the existing authoritative stores. */
export async function initEnvironmentUiState(): Promise<void> {
	configureProjectVisibilityPersistence({
		save: flushEnvironmentUiState,
		confirmed: () => lastSaved?.hiddenProjects ?? [],
	});
	if (initialized) return;
	initialized = true;
	useNavigationPersistenceStatus.setState({ read: "loading" });
	const epoch = useSessionWorkspaceStore.getState().epoch;
	let saved: EnvironmentUiState | null;
	try {
		saved = await getPi().loadEnvironmentUiState();
	} catch {
		initialized = false;
		useNavigationPersistenceStatus.setState({ read: "error" });
		return;
	}
	readSucceeded = true;
	lastSaved = saved;
	useNavigationPersistenceStatus.setState({ read: "ready" });
	if (saved) {
		markMixedWorkspaceState();
		for (const cwd of saved.dailyDirs) rememberDailyDirectory(cwd);
		useProjectVisibilityStore.setState({ hiddenProjects: saved.hiddenProjects ?? [] });
		useProjectsStore.setState((state) => ({
			addedProjects: saved.projects,
			allSessions: [
				...new Map([...saved.catalog, ...state.allSessions].map((meta) => [meta.sessionId, meta])).values(),
			],
		}));
		useUiPreferencesStore.setState({
			pinnedSessions: saved.pinnedSessions,
			pinnedProjects: saved.pinnedProjects,
			expandedGroups: saved.expandedGroups,
			expandedGroupsTouched: saved.expandedGroupsTouched,
			lastCwd: saved.lastCwd,
		});
		if (isWorkspaceRecording() && useSessionWorkspaceStore.getState().epoch === epoch) {
			const current = useSessionWorkspaceStore.getState();
			const members = [
				...saved.workspace.members.filter(
					(member) =>
						!current.members.some((item) => item.file === member.file || item.sessionId === member.sessionId),
				),
				...current.members,
			];
			useSessionWorkspaceStore.setState({
				members,
				activeFile: current.activeFile,
				recentFile: current.recentFile ?? saved.workspace.recentFile,
			});
		}
	}
	if (saved) {
		startEnvironmentUiPersistence();
		if (useSessionWorkspaceStore.getState().epoch === epoch) void verifyMixedWorkspace(saved);
	}
}

async function verifyMixedWorkspace(saved: EnvironmentUiState): Promise<void> {
	const epoch = useSessionWorkspaceStore.getState().epoch;
	let pinnedAtStart = useUiPreferencesStore.getState().pinnedSessions;
	const groups = new Map<
		string,
		{
			environment: ReturnType<typeof environmentEntityRef>["environment"];
			references: SessionCatalogReference[];
		}
	>();
	const add = (reference: SessionCatalogReference) => {
		const environment = environmentEntityRef(reference.sessionId ?? reference.sessionFile ?? "").environment;
		const key = environmentKey(environment);
		const group = groups.get(key) ?? { environment, references: [] };
		group.references.push(reference);
		groups.set(key, group);
	};
	const memberIds = new Set<string>();
	for (const member of saved.workspace.members) {
		memberIds.add(member.sessionId);
		add({ sessionId: member.sessionId, sessionFile: member.file });
	}
	for (const sessionId of saved.pinnedSessions)
		if (!memberIds.has(sessionId)) add({ sessionId });
	for (const { environment, references } of groups.values()) {
		for (let i = 0; i < references.length; i += 100) {
			try {
				const results = await getExecutionApi(environment).verifySessionCatalog({
					references: references.slice(i, i + 100),
				});
				if (useSessionWorkspaceStore.getState().epoch !== epoch) return;
				const batch: SessionMeta[] = [];
				for (const item of results) {
					if (item.status === "present" && item.meta) batch.push(item.meta);
					if (item.status !== "missing" && item.status !== "archived") continue;
					const member = saved.workspace.members.find(
						(m) => m.file === item.reference.sessionFile && m.sessionId === item.reference.sessionId,
					);
					if (
						member &&
						useSessionWorkspaceStore
							.getState()
							.members.some((m) => m.file === member.file && m.sessionId === member.sessionId)
					)
						useSessionWorkspaceStore.getState().removeMember(member.file);
					const id = item.meta?.sessionId ?? item.reference.sessionId;
					if (
						id &&
						saved.pinnedSessions.includes(id) &&
						useUiPreferencesStore.getState().pinnedSessions === pinnedAtStart
					) {
						useUiPreferencesStore.getState().unpin(id);
						pinnedAtStart = useUiPreferencesStore.getState().pinnedSessions;
					}
				}
				if (batch.length) useProjectsStore.getState().mergeKnownSessions(batch);
			} catch {
				// Offline and failed batches retain their saved identities and preferences.
			}
		}
	}
}

export function startEnvironmentUiPersistence(): void {
	if (subscriptions.length || !readSucceeded) return;
	subscriptions = [
		useProjectsStore.subscribe((next, prev) => {
			if (next.addedProjects !== prev.addedProjects || next.allSessions !== prev.allSessions)
				schedulePersist();
		}),
		useProjectVisibilityStore.subscribe((next, prev) => {
			if (next.hiddenProjects !== prev.hiddenProjects) schedulePersist();
		}),
		useUiPreferencesStore.subscribe((next, prev) => {
			if (
				next.pinnedSessions !== prev.pinnedSessions ||
				next.pinnedProjects !== prev.pinnedProjects ||
				next.expandedGroups !== prev.expandedGroups ||
				next.expandedGroupsTouched !== prev.expandedGroupsTouched ||
				next.lastCwd !== prev.lastCwd
			)
				schedulePersist();
		}),
		useSessionWorkspaceStore.subscribe((next, prev) => {
			if (
				next.members !== prev.members ||
				next.activeFile !== prev.activeFile ||
				next.recentFile !== prev.recentFile
			)
				schedulePersist();
		}),
		useSessionsStore.subscribe((next, prev) => {
			if (
				next.sessions !== prev.sessions ||
				next.activeSessionId !== prev.activeSessionId ||
				(next.activeSessionId === null
					? next.newSessionDraft?.cwd !== prev.newSessionDraft?.cwd
					: next.cwd !== prev.cwd)
			)
				schedulePersist();
		}),
		subscribeDailyDirs(schedulePersist),
	];
	if (typeof window !== "undefined") window.addEventListener("beforeunload", onBeforeUnload);
	// Publish the initial restored snapshot immediately, then debounce subsequent changes.
	void persist();
}

export function stopEnvironmentUiPersistence(): Promise<void> {
	const finalSave = persistTimer !== undefined ? persist() : flushing ? flushing.then(() => {}) : Promise.resolve();
	for (const unsubscribe of subscriptions) unsubscribe();
	subscriptions = [];
	if (typeof window !== "undefined") window.removeEventListener("beforeunload", onBeforeUnload);
	return finalSave;
}
