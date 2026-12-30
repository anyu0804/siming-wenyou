import {
	composerDocumentFromText,
	type EnvironmentRef,
	emptyTranscript,
	environmentEntityRef,
	environmentKey,
	type PermissionMode,
	type SessionMeta,
	sameEnvironment,
} from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { invalidateImageEnvironment } from "../components/chat/history-image/image-lifetime";
import { releaseComposerEditor } from "../components/composer/editor-host";
import { getExecutionApi } from "../environment-api";
import { selectActiveCwd } from "../lib/active-cwd";
import { errText } from "../lib/error-text";
import { useChannelSubscriptionsStore } from "./channel-subscriptions";
import { appendDraftInput, COMPOSER_FOCUS_EVENT, useDraftStore } from "./drafts";
import { invalidateInteractions, synchronizeInteractions } from "./interactions";
import { useLocalSessionsStore } from "./local-sessions";
import { beginProjectAddition, canRestoreProject, restoreProject } from "./project-visibility";
import { createSessionDraftActions, makeDraft } from "./session-draft-actions";
import {
	beginSessionBaseline,
	finishSessionBaseline,
	forgetSessionBoundary,
	isEnvironmentSynchronizing,
	pauseEnvironmentEvents,
	pendingSessionBaselineToken,
	resumeEnvironmentEvents,
} from "./session-event-boundary";
import { hasPendingSessionHistory, isHistoryReady, retrySessionHistory } from "./session-history";
import { createSessionLoader } from "./session-loading";
import { createSessionModelActions } from "./session-model-actions";
import {
	claimActivation,
	isLatestActivation,
	isLatestNavigation,
	noteUserIntent,
} from "./session-navigation";
import {
	currentEnvironment,
	type SessionActionContext,
	type SessionsStore,
	withPermissionMode,
} from "./session-store-state";
import { useSessionWorkspaceStore } from "./session-workspace";
import { useSubagentReturnStore } from "./subagent-return";
import { pushToast } from "./toasts";
import { useTranscriptStore } from "./transcript";
import { useUiPreferencesStore } from "./ui-preferences";

export {
	currentNavigationToken,
	currentUserIntentToken,
	isLatestNavigation,
	isLatestUserIntent,
} from "./session-navigation";
export type { NewSessionDraftConfig, OpenFromHistoryResult } from "./session-store-state";

/**
 * 置顶分区：置顶会话在前（内部保持原顺序），其余按原顺序跟在后面。
 * **v12 起只用于左栏/项目页**（顶栏胶囊与左侧轨道看的是临时会话工作区，顺序由成员表定，不参与置顶分区）；稳定分区而非排序。
 * 未知 id（会话已被外部删除）直接忽略。
 */
export function partitionSessionsByPin(
	sessions: SessionMeta[],
	pinnedSessions: readonly string[],
): SessionMeta[] {
	if (pinnedSessions.length === 0) return sessions;
	const pinned = new Set(pinnedSessions);
	const pinnedList = sessions.filter((s) => pinned.has(s.sessionId));
	if (pinnedList.length === 0) return sessions;
	return [...pinnedList, ...sessions.filter((s) => !pinned.has(s.sessionId))];
}

/** 后端真值写入本 map（default = 删 key，保持「缺 key = default」语义） */
function applyBackendPermissionMode(sessionId: string, mode: PermissionMode): void {
	commitSessionState((state) => ({
		permissionModes: withPermissionMode(state.permissionModes, sessionId, mode),
	}));
}

/**
 * 记住「上次项目目录」（重启后启动页预填，用户不用重选项目）。
 * 只写 cwd、**不恢复任何会话**（v10 启动纯空不变）；同值短路，避免切会话时频繁写 ui-state。
 * 四个调用点 = 新建会话（发首条消息转正）/ 切会话 / 从历史打开 / 在选择器里选项目，
 * 即「用户当前真的在用哪个项目」（选择器选过即表态，见 REVIEW 阶段 1 补丁）。
 */
function rememberCwd(cwd: string | null): void {
	if (!cwd || currentEnvironment(useSessionsStore.getState()).kind !== "local") return;
	useUiPreferencesStore.getState().setLastCwd(cwd);
}

/** Host-only commit projects the final patched state; external Zustand setState stays native. */
const commitSessionState: SessionActionContext["set"] = (patch) => {
	useSessionsStore.setState((state) => {
		const changes = typeof patch === "function" ? patch(state) : patch;
		return { ...changes, cwd: selectActiveCwd({ ...state, ...changes }) };
	});
};

const sessionLoader = createSessionLoader({
	isOpen: (sessionId) => useSessionsStore.getState().sessions.some((s) => s.sessionId === sessionId),
	isReadOnly: (sessionId) =>
		useSessionsStore.getState().sessions.some((s) => s.sessionId === sessionId && s.readOnly === true),
	landMeta: (meta) =>
		commitSessionState((state) => ({
			sessions: [...state.sessions.filter((s) => s.sessionId !== meta.sessionId), meta],
			lastUsedAt: { ...state.lastUsedAt, [meta.sessionId]: Date.now() },
		})),
	readPermissionMode: (sessionId) => useSessionsStore.getState().permissionModes[sessionId],
	writePermissionMode: applyBackendPermissionMode,
});
// Bind the coordinator methods directly; no private forwarding facade.
const { loadSessionBundle, restorePermissionMode, ensureOpenSession } = sessionLoader;

// Host action writes use the explicit commit; Zustand's public setState is not wrapped.
const set = commitSessionState;
export const useSessionsStore = create<SessionsStore>((_set, get) => ({
	sessions: [],
	activeSessionId: null,
	cwd: null,
	models: [],
	modelsByEnvironment: {},
	// 不变式：新会话页（`activeSessionId === null`）必须有一份 draft。开机就是新会话页，
	// 所以初始化就建好（App 启动再把 lastCwd 种进来，见 App.tsx），不留「active=null 且 draft=null」的窗口
	newSessionDraft: makeDraft({ cwd: null, lastUsedModel: null, lastUsedThinkingLevel: "medium" }),
	lastUsedModel: null,
	lastUsedThinkingLevel: "medium",
	trustVersion: 0,
	permissionModes: {},
	lastUsedAt: {},

	...createSessionDraftActions({ get, set, loadSessionBundle, rememberCwd }),

	switchSession: (sessionId) => {
		// 同步导航：先领号，在途的 open/create/fork 全部作废（latest-wins 的另一半）
		claimActivation();
		noteUserIntent();
		set((state) => {
			return {
				activeSessionId: sessionId,
				lastUsedAt: { ...state.lastUsedAt, [sessionId]: Date.now() },
			};
		});
		// 只读子代理的订阅和最新基线由下方焦点订阅统一维护。
		if (get().sessions.find((meta) => meta.sessionId === sessionId)?.readOnly) return;
		// 懒加载兜底（D4）：目标会话无 transcript 数据时补拉四件套（从历史打开、
		// 事件桥断连期间的切换等都经此路径自愈；已有数据零成本短路）
		const environment = environmentEntityRef(sessionId).environment;
		if (environment.kind === "ssh") {
			// 离线或恢复期间只导航到缓存；恢复流程在事件接续后补拉当前会话。
			if (!isEnvironmentSynchronizing(environment) && !isHistoryReady(sessionId))
				void loadSessionBundle(sessionId).catch((error) =>
					pushToast("warning", "toast.sessionOpenFailed", errText(error)),
				);
		} else if (!isHistoryReady(sessionId) && hasPendingSessionHistory(sessionId)) {
			void retrySessionHistory(sessionId);
		} else if (useTranscriptStore.getState().bySession[sessionId] === undefined) {
			void loadSessionBundle(sessionId).catch((error) => {
				console.error("切换会话时补拉数据失败", error);
				pushToast("warning", "toast.sessionOpenFailed", errText(error));
			});
		}
		rememberCwd(selectActiveCwd(get()));
	},

	updateSessionName: (sessionId, name) =>
		set((state) => ({
			sessions: state.sessions.map((s) => (s.sessionId === sessionId ? { ...s, name } : s)),
		})),

	forgetArchivedSession: (sessionId, navigate) => {
		const state = get();
		const closing = state.sessions.find((s) => s.sessionId === sessionId);
		if (navigate && state.activeSessionId === sessionId) get().activateNewSessionDraft(closing?.cwd);
		releaseComposerEditor(sessionId);
		sessionLoader.forget(sessionId, closing?.sessionFile);
		useTranscriptStore.getState().resetSession(sessionId);
		useChannelSubscriptionsStore.getState().forget(sessionId);
		set((current) => {
			const lastUsedAt = { ...current.lastUsedAt };
			delete lastUsedAt[sessionId];
			const orphanedFocus = current.activeSessionId === sessionId;
			const draft = orphanedFocus
				? (current.newSessionDraft ??
					makeDraft(current, {
						cwd: closing?.cwd ?? current.cwd,
						environment: environmentEntityRef(sessionId).environment,
					}))
				: current.newSessionDraft;
			return {
				sessions: current.sessions.filter((s) => s.sessionId !== sessionId),
				permissionModes: withPermissionMode(current.permissionModes, sessionId, "default"),
				lastUsedAt,
				...(orphanedFocus ? { activeSessionId: null, newSessionDraft: draft, cwd: draft?.cwd ?? null } : {}),
			};
		});
	},

	closeSession: async (sessionId, intent) => {
		try {
			// intent 只在本轮是「内存策略自动卸载」时带上，用户主动关不传（保持既有语义）
			const { closed } = await getExecutionApi(sessionId).closeSession(
				intent ? { sessionId, intent } : { sessionId },
			);
			// 后端拒绝（agent 在跑 / 等审批）：**渲染层状态必须原样保留** —— 事务语义，
			// 不能出现「后端会话还在、前端条目已消失」的半个动作（内存策略也会看走眼）
			if (!closed) return { closed: false };
			// 自动卸载的选择竞态（spec D5）：策略判定「可卸」时它还不是 active，
			// 但 close 在我们这个 await 里真的关掉了它 —— 此时用户刚好选中了它。
			// 那样就把用户刚点的会话换成空白/消失 —— 所以重新打开后端会话，而不是把 UI 抹掉。
			// 只重建 backend（loadBundle:false）：**不**重载磁盘历史，idle transcript 原样保留。
			if (intent === "gc" && get().activeSessionId === sessionId) {
				const file = get().sessions.find((s) => s.sessionId === sessionId)?.sessionFile;
				// 重建的后端事件序号从 1 重新计数；旧边界会把它们当成过期事件全部丢弃（界面停在「思考中」）。
				forgetSessionBoundary(sessionId);
				if (file && (await ensureOpenSession(file, { loadBundle: false }))) {
					await restorePermissionMode(sessionId);
					return { closed: false };
				}
				// 恢复失败（或没有会话文件）：下面的常规清理照走；提示已由共享 open 链报过一次
			}
		} catch (error) {
			// 会话关闭失败：UI 状态保留（用户可重试），显形不静默（曾「点了没反应」）
			console.error("关闭会话失败", error);
			pushToast("warning", "toast.closeFailed", errText(error));
			return { closed: false };
		}
		const closedFile = get().sessions.find((s) => s.sessionId === sessionId)?.sessionFile;
		releaseComposerEditor(sessionId);
		sessionLoader.forget(sessionId, closedFile);
		useTranscriptStore.getState().resetSession(sessionId);
		// 频道订阅快照是「后端会话实例」的附属状态：会话关了（含 GC 卸载）就丢掉，并让在途查询作废
		useChannelSubscriptionsStore.getState().forget(sessionId);
		set((state) => {
			const closing = state.sessions.find((s) => s.sessionId === sessionId);
			const sessions = state.sessions.filter((s) => s.sessionId !== sessionId);
			const activeSessionId =
				state.activeSessionId === sessionId ? (sessions[0]?.sessionId ?? null) : state.activeSessionId;
			// 切 active 后 cwd 同步到新活跃会话的项目（否则跨项目关会话后 cwd 残留旧项目，新建会话归属错）（B5）
			const fallbackCwd = activeSessionId
				? (sessions.find((s) => s.sessionId === activeSessionId)?.cwd ?? state.cwd)
				: state.cwd;
			// 关掉最后一个会话 = 回到新会话页：不变式要求这里必须有 draft，否则新会话页的
			// picker 写入会静默丢失。起步快照取刚关掉的那个会话（与「＋」同一套语义）；
			// 已有后台 draft 则保留它（配置不拿被关会话覆盖）
			const newSessionDraft =
				activeSessionId === null
					? (state.newSessionDraft ??
						makeDraft(state, {
							cwd: fallbackCwd,
							model: closing?.model,
							thinkingLevel: closing?.thinkingLevel,
						}))
					: state.newSessionDraft;
			// 权限模式随会话销毁归零（后端 holder 同点位清理）
			const permissionModes = withPermissionMode(state.permissionModes, sessionId, "default");
			// LRU 打点随会话一起清（表项留着就是泄漏：只会积攒不再打开的 id）
			const lastUsedAt = { ...state.lastUsedAt };
			delete lastUsedAt[sessionId];
			return { sessions, activeSessionId, permissionModes, lastUsedAt, newSessionDraft };
		});
		return { closed: true };
	},

	/** 自动卸载（内存策略专用）：与 closeSession 同一套行为，只是把调用点与意图区分开——
	 *  「用户主动关/删」走 closeSession（intent 缺省 = user），「内存策略判定该卸」走这里并带 intent="gc"：
	 *  后端据此对「有频道订阅」的会话拒绝（订阅 = 明确驻留语义，见 spec channel-watch retention）。
	 *  受保护会话不会走到这里（保护判定在 lib/session-gc.ts 的 isProtected，订阅条件也在那边）；
	 *  返回 `closed=false` 表示后端拒绝（竞态：策略判定后它恰好又开始跑了/刚订阅了）。 */
	unloadSession: (sessionId) => get().closeSession(sessionId, "gc"),

	openFromHistory: async (filePath, canActivate) => {
		// 先领号再发请求：这次点击就是当前最新意图（同文件双击则第二次领号，自然胜出）
		const token = claimActivation();
		noteUserIntent();
		const meta = await ensureOpenSession(filePath);
		// 失败已由共享链报过一次；这里的提前返回同时保证不对用户的新选择做任何回滚
		if (!meta) return { ok: false };
		// 迟到（用户已切走）：会话确实开起来了，但**不能抢焦点** —— 调用方据此只落数据
		if (!isLatestActivation(token) || (canActivate && !canActivate(meta)))
			return { ok: true, latest: false, meta, token };
		set({ activeSessionId: meta.sessionId });
		// 先记 cwd 再拉数据：即便随后装载失败，用户「在用哪个项目」的事实也已经成立
		rememberCwd(meta.cwd);
		return { ok: true, latest: true, meta, token };
	},

	/**
	 * 子代理检视打开（spec D4）：同步捕获父目标 → 走统一打开链 → **只在这次导航仍是最新意图时**建立返回关系。
	 *
	 * 关键点：
	 * - 父目标在**函数入口同步捕获**（activeSessionId + sessionFile），不依赖 await 期间父会话还在焦点；
	 * - 关系提交前再核对**导航令牌**（`isLatestNavigation(token)`），不能只看 `activeSessionId === 子会话`:
	 *   同一个子会话被再点一次（比如从另一个父会话）也是更新的意图，迟到的旧提交不得覆盖它；
	 * - 失败/迟到都不挂假记录（漏箭头只是少一个入口，不会把用户带到错的父会话）。
	 */
	openSubagentSession: async (filePath) => {
		const { activeSessionId, sessions } = get();
		const parent = activeSessionId && {
			parentSessionId: activeSessionId,
			parentFile: sessions.find((s) => s.sessionId === activeSessionId)?.sessionFile,
		};
		const result = await get().openFromHistory(filePath);
		if (!parent) return result;
		if (!result.ok || !result.latest) return result;
		// 微任务窗口守卫：从 openFromHistory 返回到这里之间，用户可能又导航（甚至再开同一个子会话）
		if (!isLatestNavigation(result.token)) return result;
		useSubagentReturnStore.getState().remember(result.meta.sessionId, parent);
		return result;
	},

	/**
	 * 从子代理检视页回到父会话（spec D4）：父仍加载 → `switchSession`（不新增工作区成员、不重置实时 transcript）；
	 * 父已被 GC 卸载 → 按 `parentFile` 重开（失败路径已 toast，留在子页不做猜测性跳转）。
	 */
	returnToParent: async (childSessionId) => {
		const target = useSubagentReturnStore.getState().relations[childSessionId];
		if (!target) return false;
		if (get().sessions.some((s) => s.sessionId === target.parentSessionId)) {
			get().switchSession(target.parentSessionId);
			return true;
		}
		if (!target.parentFile) {
			pushToast("warning", "toast.subagentReturnUnavailable");
			return false;
		}
		const result = await get().openFromHistory(target.parentFile);
		return result.ok;
	},

	forkSession: async (ref) => {
		const { activeSessionId } = get();
		// 新会话页还没有消息，无可分叉（UI 上也到不了这里，防御性拦截）
		if (!activeSessionId) return undefined;
		// 分叉成功会切到新会话 = 用户导航：先领号
		const token = claimActivation();
		noteUserIntent();
		try {
			const meta = await getExecutionApi(activeSessionId).forkSession({ sessionId: activeSessionId, ref });
			useLocalSessionsStore.getState().record(meta);
			// fork 出的是用户刚开的新会话 → 记入临时工作区；迟到（已不是最新意图）只入列表，不抢 activeFile
			const latest = isLatestActivation(token);
			useSessionWorkspaceStore
				.getState()
				.addMember({ file: meta.sessionFile, sessionId: meta.sessionId }, { activate: latest });
			set((state) => {
				const sessions = [...state.sessions.filter((s) => s.sessionId !== meta.sessionId), meta];
				// 迟到：新会话仍进 tabs，但不抢焦点
				return latest ? { sessions, activeSessionId: meta.sessionId } : { sessions };
			});
			await loadSessionBundle(meta.sessionId);
			// fork 事实已发生：即便已不是最新意图也要把新 id 交给调用方
			return meta.sessionId;
		} catch (error) {
			console.error("分叉会话失败", error);
			pushToast("warning", "toast.forkFailed", errText(error));
			return undefined;
		}
	},

	recallMessage: async (ref) => {
		const { activeSessionId } = get();
		// 新会话页还没有消息，无可撤回（UI 上也到不了这里，防御性拦截）
		if (!activeSessionId) return;
		try {
			const recalled = await getExecutionApi(activeSessionId).recallMessage({
				sessionId: activeSessionId,
				ref,
			});
			// 内容回填草稿：已有草稿文本时换行拼接（与排队取回一致），图片追加在尾部
			useDraftStore.getState().updateDraft(activeSessionId, (d) =>
				appendDraftInput(d, {
					document: recalled.document ?? composerDocumentFromText(recalled.text),
					images: recalled.images,
				}),
			);
			// 重建消息流 + 队列/todo 对齐（同 fork 的恢复套路；会话 meta 不变无需更新）
			// An older bundle may still be awaiting permission-mode restoration.
			// Never reuse its pre-recall baseline for the new branch.
			sessionLoader.invalidateBundle(activeSessionId);
			await loadSessionBundle(activeSessionId);
			if (get().activeSessionId === activeSessionId)
				window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT, { detail: { moveToEnd: true } }));
		} catch (error) {
			console.error("撤回消息失败", error);
			pushToast("warning", "toast.recallFailed", errText(error));
		}
	},

	pickDirectory: async () => {
		noteUserIntent();
		const navigation = claimActivation();
		const intent = beginProjectAddition();
		const cwd = await getPi().pickDirectory();
		if (!cwd || !isLatestActivation(navigation) || !canRestoreProject(cwd, intent)) return;
		// 走 setDraftCwd：同时更新 draft 配置与全局 cwd（新会话归属哪个项目只看这一处）
		get().setDraftCwd(cwd);
		// Existing project metadata is retained; explicit picking restores its navigation visibility.
		try {
			await restoreProject(cwd, intent);
		} catch (error) {
			pushToast("warning", "navigationPersistence.saveError", String(error));
		}
	},

	...createSessionModelActions({ get, set }),
}));

const remoteRecovery = new Map<string, number>();
export function invalidateEnvironmentSessions(environment: EnvironmentRef): number {
	const key = environmentKey(environment);
	const generation = (remoteRecovery.get(key) ?? 0) + 1;
	remoteRecovery.set(key, generation);
	pauseEnvironmentEvents(environment);
	invalidateImageEnvironment(environment);
	invalidateInteractions(environment);
	for (const meta of useSessionsStore.getState().sessions) {
		if (!sameEnvironment(environmentEntityRef(meta.sessionId).environment, environment)) continue;
		sessionLoader.forget(meta.sessionId, meta.sessionFile, { preserveHistoryAck: true });
		beginSessionBaseline(meta.sessionId);
	}
	return generation;
}
export async function synchronizeEnvironmentSessions(
	environment: EnvironmentRef,
	generation: number,
): Promise<void> {
	const key = environmentKey(environment);
	const [summaries] = await Promise.all([
		getExecutionApi(environment).getLoadedSessions(),
		synchronizeInteractions(environment),
	]);
	if (remoteRecovery.get(key) !== generation) return;
	await getExecutionApi(environment).setViewedSubagent({});
	if (remoteRecovery.get(key) !== generation) return;
	const old = useSessionsStore.getState();
	const active = old.activeSessionId;
	const previousActive = old.sessions.find((meta) => meta.sessionId === active);
	const loadedIds = new Set(summaries.map((summary) => summary.meta.sessionId));
	for (const meta of old.sessions) {
		if (
			!sameEnvironment(environmentEntityRef(meta.sessionId).environment, environment) ||
			loadedIds.has(meta.sessionId)
		)
			continue;
		forgetSessionBoundary(meta.sessionId);
		useTranscriptStore.setState((state) => {
			const previous = state.bySession[meta.sessionId];
			if (!previous) return state;
			return {
				bySession: {
					...state.bySession,
					[meta.sessionId]: {
						...previous,
						streaming: null,
						agentActive: false,
						compacting: false,
						compactionPause: null,
						summarizationRetry: null,
						phase: "idle",
						followUpQueue: [],
						retrying: null,
						pendingLlmError: null,
						pendingPermissions: [],
						pendingDialogs: [],
					},
				},
			};
		});
	}
	const tokens = new Map(
		summaries.map((summary) => [
			summary.meta.sessionId,
			pendingSessionBaselineToken(summary.meta.sessionId) ?? beginSessionBaseline(summary.meta.sessionId),
		]),
	);
	commitSessionState((state) => ({
		sessions: [
			...state.sessions.filter(
				(meta) => !sameEnvironment(environmentEntityRef(meta.sessionId).environment, environment),
			),
			...summaries.map((summary) => summary.meta),
		],
	}));
	for (const summary of summaries) {
		const id = summary.meta.sessionId;
		finishSessionBaseline(id, tokens.get(id) as number, summary.sequence, () => {
			useTranscriptStore.setState((state) => {
				const previous = state.bySession[id];
				return {
					bySession: {
						...state.bySession,
						[id]: {
							...(previous ?? { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] }),
							streaming: null,
							agentActive: summary.streaming,
							compacting: summary.compacting,
							compactionPause: summary.compactionPause ?? null,
							summarizationRetry: null,
							phase: previous?.pendingPermissions.length
								? "awaiting_permission"
								: summary.streaming
									? "streaming"
									: "idle",
							followUpQueue: summary.followUpQueue,
						},
					},
				};
			});
			applyBackendPermissionMode(id, summary.permissionMode);
		});
	}
	resumeEnvironmentEvents(environment);
	if (active && previousActive && sameEnvironment(environmentEntityRef(active).environment, environment)) {
		if (!summaries.some((summary) => summary.meta.sessionId === active) && previousActive.sessionFile)
			await ensureOpenSession(previousActive.sessionFile, { loadBundle: false });
		if (
			remoteRecovery.get(key) === generation &&
			useSessionsStore.getState().activeSessionId === active &&
			useSessionsStore.getState().sessions.some((meta) => meta.sessionId === active)
		)
			await loadSessionBundle(active, { observeSubagent: previousActive.readOnly === true });
	}
}

/** 焦点是子代理详细事件的唯一观察目标；离开时使在途基线失效，重新进入必须补齐后台内容。 */
useSessionsStore.subscribe((state, prev) => {
	const viewed = (value: SessionsStore) =>
		value.sessions.find((meta) => meta.sessionId === value.activeSessionId && meta.readOnly)?.sessionId;
	const previous = viewed(prev);
	const current = viewed(state);
	if (previous === current) return;
	if (previous) {
		sessionLoader.invalidateBundle(previous);
		void getExecutionApi(previous)
			.setViewedSubagent({})
			.catch((error) => {
				console.warn("停止观察子代理失败", error);
			});
	}
	if (current && !isEnvironmentSynchronizing(environmentEntityRef(current).environment)) {
		sessionLoader.invalidateBundle(current);
		void loadSessionBundle(current, { observeSubagent: true }).catch((error) =>
			pushToast("warning", "toast.sessionOpenFailed", errText(error)),
		);
	}
});

/**
 * 工作区 `activeFile` 跟随当前会话：**唯一同步点**。
 *
 * activeFile 的语义是「重启后回到哪个成员」，所以只在当前会话确实是工作区成员时指向它；浏览新会话页、
 * 只读子代理检视等非成员页面时落 null（spec）。它**只管指针，绝不在这里加成员** —— 内存策略的卸载/
 * 重建、事件驱动的内部切换也会改 activeSessionId，订阅式加入会把用户已 × 掉的会话复活（spec 硬要求）。
 *
 * 放在本模块而不是 workspace 侧：依赖方向是 sessions → session-workspace，反向订阅会成模块环。
 */
useSessionsStore.subscribe((state, prev) => {
	if (state.activeSessionId === prev.activeSessionId) return;
	const { members, setActive } = useSessionWorkspaceStore.getState();
	setActive(members.find((m) => m.sessionId === state.activeSessionId)?.file ?? null);
});
