import {
	type EnvironmentRef,
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	sameEnvironment,
} from "@percho/shared";
import { releaseComposerEditor } from "../components/composer/editor-host";
import { getExecutionApi } from "../environment-api";
import { isEnvironmentRegistered } from "../environment-registry";
import { errText } from "../lib/error-text";
import { EMPTY_DRAFT, newSessionDraftKey, useDraftStore } from "./drafts";
import { useLocalSessionsStore } from "./local-sessions";
import { claimActivation, isLatestActivation, noteUserIntent } from "./session-navigation";
import {
	currentEnvironment,
	type NewSessionDraftConfig,
	type SessionActionContext,
	type SessionsStore,
} from "./session-store-state";
import { useSessionWorkspaceStore } from "./session-workspace";
import { pushToast } from "./toasts";
import { useTranscriptStore } from "./transcript";

let draftGenerationSeq = 0;

/**
 * 造一份 draft 配置。**有真实会话来源的字段才算「已定」**，没来源的一律留给 `loadModels`
 * 用持久化偏好回填（冷启动时 lastUsedThinkingLevel 还只是占位 `medium`，不能当成用户选择）。
 */
export function makeDraft(
	state: Pick<SessionsStore, "cwd" | "lastUsedModel" | "lastUsedThinkingLevel"> &
		Partial<Pick<SessionsStore, "activeSessionId" | "newSessionDraft">>,
	source: {
		environment?: EnvironmentRef;
		cwd?: string | null;
		model?: { provider: string; modelId: string } | null;
		thinkingLevel?: string | null;
	} = {},
): NewSessionDraftConfig {
	const model = source.model ?? null;
	draftGenerationSeq += 1;
	return {
		environment:
			source.environment ??
			(state.activeSessionId
				? environmentEntityRef(state.activeSessionId).environment
				: (state.newSessionDraft?.environment ?? LOCAL_ENVIRONMENT)),
		cwd: source.cwd ?? state.cwd,
		model,
		// 未定时先用「最近使用」占位（UI 立刻有值），但标成未定，等 loadModels 用持久化偏好回填
		thinkingLevel: source.thinkingLevel ?? state.lastUsedThinkingLevel,
		permissionMode: "default",
		modelResolved: model != null,
		thinkingResolved: source.thinkingLevel != null,
		generation: draftGenerationSeq,
	};
}

type DraftActions = Pick<
	SessionsStore,
	| "createSession"
	| "activateNewSessionDraft"
	| "activateNewSessionDraftForCwd"
	| "setDraftCwd"
	| "setDraftPermissionMode"
>;

interface DraftContext extends SessionActionContext {
	loadSessionBundle: (sessionId: string) => Promise<void>;
	rememberCwd: (cwd: string | null) => void;
}

export function createSessionDraftActions({
	get,
	set,
	loadSessionBundle,
	rememberCwd,
}: DraftContext): DraftActions {
	/** 信任前置：未决项目弹窗（结果落 trust.json），draft 拉斜杠命令/promotion 建会话直接命中缓存 */
	function ensureTrust(
		cwd: string,
		environment: EnvironmentRef = environmentEntityRef(cwd).environment,
	): void {
		if (environment.kind === "ssh" && !isEnvironmentRegistered(environment)) return;
		void getExecutionApi(environment)
			.ensureProjectTrust({ cwd })
			.then(() => set((s) => ({ trustVersion: s.trustVersion + 1 })))
			.catch((error) => {
				console.error("项目信任检查失败", error);
				pushToast("warning", "toast.trustFailed", errText(error));
			});
	}

	/** promotion 的 single-flight（按 draft generation 隔离；同一份 draft 的并发发送/命令共享一次 create） */
	let promotion: { generation: number; done: Promise<string | null> } | null = null;

	/**
	 * draft → 真实会话：用 draft **入口快照**（cwd/model/thinking/permission 同一时点冻结）建会话，
	 * 成功才消费 draft（失败保留 draft 与输入内容，用户重试就行）；promotion 会切到新会话 = 用户导航，
	 * 所以先领号：迟到结果只落 sessions、不抢焦点/cwd。
	 */
	async function promoteDraft(draft: NewSessionDraftConfig): Promise<string | null> {
		// 用户发送 = 用户意图：迟到的启动恢复不得再把页面换成快照里的旧会话
		noteUserIntent();
		const targetCwd = draft.cwd;
		const inputKey = newSessionDraftKey(draft.environment, draft.cwd);
		if (!targetCwd) return null;
		const token = claimActivation();
		try {
			const meta = await getExecutionApi(draft.environment ?? LOCAL_ENVIRONMENT).createSession({
				options: {
					cwd: targetCwd,
					...(draft.model ?? {}),
					thinkingLevel: draft.thinkingLevel,
				},
			});
			useLocalSessionsStore.getState().record(meta);
			// 转正成功 = 用户刚开的会话 → 记入临时工作区（锚点 = 上一刻在看的成员，落在它右侧）。
			// 迟到（已不是最新意图）只进工作区、不抢 activeFile（与下面的焦点处理同一口径）。
			useSessionWorkspaceStore
				.getState()
				.addMember(
					{ file: meta.sessionFile, sessionId: meta.sessionId },
					{ activate: isLatestActivation(token) },
				);
			if (isLatestActivation(token) && get().newSessionDraft?.generation === draft.generation) {
				const remaining = useDraftStore.getState().bySession[inputKey];
				if (remaining) {
					useDraftStore.getState().updateDraft(meta.sessionId, () => remaining);
					useDraftStore.getState().updateDraft(inputKey, () => EMPTY_DRAFT);
				}
				releaseComposerEditor(inputKey);
			}
			set((state) => {
				// 同 id 已存在就不再 append（与 open pipeline 同一套防御性去重）
				const sessions = state.sessions.some((s) => s.sessionId === meta.sessionId)
					? state.sessions
					: [...state.sessions, meta];
				const landed = { sessions, lastUsedAt: { ...state.lastUsedAt, [meta.sessionId]: Date.now() } };
				if (isLatestActivation(token)) {
					// 消费 draft：转正成功后新会话页不再留草稿（下次「＋」再按当时的会话快照新建一份）
					return { ...landed, newSessionDraft: null, activeSessionId: meta.sessionId };
				}
				// 迟到（用户已切走）：新会话仍进 sessions，但不抢焦点/cwd。
				// 注意「转正途中点了『＋』」：此刻用户就在新会话页，而本次已消费掉那份 draft ——
				// 必须马上补一份，维持「新会话页必有 draft」不变式（否则 picker 的写入会静默丢失）
				return {
					...landed,
					// 用户可能已通过项目行把同一份全局 draft 改投到另一个 cwd；迟到的旧 promotion
					// 只能补「确实不存在」的 draft，不能覆盖这份更新后的新意图。
					newSessionDraft:
						state.activeSessionId === null
							? (state.newSessionDraft ?? makeDraft(state, { cwd: state.cwd }))
							: null,
				};
			});
			useTranscriptStore.getState().resetSession(meta.sessionId);
			// 同样安装带打开代次的权威基线，再开始首条prompt；不能发送无令牌ACK。
			await loadSessionBundle(meta.sessionId).catch((error) => console.warn("新会话基线补拉失败", error));
			if (isLatestActivation(token)) rememberCwd(targetCwd);
			// draft 上选过的权限档位（入口快照）：后端新会话一律 default 起步，这里补上
			// （失败只 toast，不回滚转正）
			if (draft.permissionMode !== "default") {
				await get().setSessionPermissionMode(meta.sessionId, draft.permissionMode);
			}
			return meta.sessionId;
		} catch (error) {
			// 失败：draft 与输入内容都保留，用户重试即可；toast 提示（非会话内容，不残留）
			console.error("创建会话失败", error);
			pushToast("warning", "toast.sessionCreateFailed", errText(error));
			return null;
		}
	}

	return {
		// promotion：draft → 真实会话。single-flight 按 draft generation 隔离（不落盘、不进 store）
		createSession: () => {
			const draft = get().newSessionDraft;
			// 没 draft / 还没选项目 = 没什么可转正：不静默建会话，由调用方中止发送并提示
			if (!draft?.cwd) return Promise.resolve(null);
			// 同一份 draft 的并发发送/命令共享同一次 create；新 draft（新 generation）必须另起一次
			if (promotion?.generation === draft.generation) return promotion.done;
			const done = promoteDraft(draft);
			const self = { generation: draft.generation, done };
			promotion = self;
			void done.finally(() => {
				if (promotion === self) promotion = null;
			});
			return done;
		},

		activateNewSessionDraft: (cwd) => {
			const state = get();
			// 用户导航意图（供启动恢复链判「用户已经自己选过页面」）。刻意不动 activationSeq：
			// 「已经在 draft 页时再点＋」不该作废在途的 promotion 落地（见单例 draft 的既有断言）。
			noteUserIntent();
			const activeSession = state.sessions.find((s) => s.sessionId === state.activeSessionId);
			if (activeSession) {
				// 从真实会话点顶部「新会话」：Codex 语义是以**当前对话**为模板，而不是回到后台 draft
				// 之前记住的项目。输入内容仍挂在全局 inputKey 上，不会因此丢失。
				// 显式 cwd 只供启动/内部调用覆盖目录；UI 顶部入口不传，因此自然采用当前会话 cwd。
				const targetCwd = cwd ?? activeSession.cwd;
				const environment = environmentEntityRef(activeSession.sessionId).environment;
				claimActivation();
				const nextDraft = makeDraft(state, {
					environment,
					cwd: targetCwd,
					model: activeSession.model ?? state.lastUsedModel,
					thinkingLevel: activeSession.thinkingLevel,
				});
				nextDraft.permissionMode =
					environment.kind === "local"
						? (state.permissionModes[activeSession.sessionId] ?? "default")
						: "default";
				set({ activeSessionId: null, newSessionDraft: nextDraft });
				ensureTrust(targetCwd, environment);
				return;
			}

			const existing = state.newSessionDraft;
			if (existing) {
				// 已经在 draft 页：再次点击只激活，不覆盖用户在 draft 内选过的配置。
				// 只有「还没选项目」的那份（开机初始化/补种出来的，cwd === null）接受启动传入的 cwd。
				const targetCwd = existing.cwd ?? cwd ?? state.cwd;
				if (
					targetCwd &&
					!sameEnvironment(
						environmentEntityRef(targetCwd).environment,
						existing.environment ?? LOCAL_ENVIRONMENT,
					)
				) {
					get().activateNewSessionDraftForCwd(targetCwd);
					return;
				}
				set({
					activeSessionId: null,
					newSessionDraft: { ...existing, cwd: targetCwd },
				});
				if (targetCwd) ensureTrust(targetCwd, currentEnvironment(get()));
				return;
			}

			const targetCwd = cwd ?? state.cwd;
			set({
				activeSessionId: null,
				newSessionDraft: makeDraft(state, {
					cwd: targetCwd,
					environment: targetCwd ? environmentEntityRef(targetCwd).environment : undefined,
				}),
			});
			if (targetCwd) ensureTrust(targetCwd, currentEnvironment(get()));
		},

		activateNewSessionDraftForCwd: (cwd, environment = environmentEntityRef(cwd).environment) => {
			const state = get();
			const activeSession = state.sessions.find((s) => s.sessionId === state.activeSessionId);
			const sourceSession =
				activeSession &&
				sameEnvironment(environmentEntityRef(activeSession.sessionId).environment, environment)
					? activeSession
					: undefined;
			const followsCurrentEnvironment = sameEnvironment(currentEnvironment(state), environment);
			// 与普通「＋」不同，项目行点击即使已经在 draft 页也是一次新的导航意图：
			// 淘汰在途 open/create/fork，且换 generation，避免旧 cwd 的 promotion single-flight 被复用。
			claimActivation();
			noteUserIntent();
			const existing = state.newSessionDraft;
			draftGenerationSeq += existing ? 1 : 0;
			const changedEnvironment =
				existing && !sameEnvironment(existing.environment ?? LOCAL_ENVIRONMENT, environment);
			const newSessionDraft = existing
				? {
						...existing,
						environment,
						cwd,
						generation: draftGenerationSeq,
						...(changedEnvironment
							? {
									model: null,
									modelResolved: false,
									thinkingResolved: false,
									permissionMode: "default" as const,
								}
							: {}),
					}
				: makeDraft(state, {
						environment,
						cwd,
						model: sourceSession?.model ?? (followsCurrentEnvironment ? state.lastUsedModel : null),
						thinkingLevel: sourceSession?.thinkingLevel,
					});
			set({ activeSessionId: null, newSessionDraft });
			ensureTrust(cwd, environment);
			rememberCwd(cwd);
		},

		setDraftCwd: (cwd, environment = environmentEntityRef(cwd).environment) => {
			claimActivation();
			noteUserIntent();
			// cwd 变化即前置信任决策
			ensureTrust(cwd, environment);
			set((state) => {
				const draft = state.newSessionDraft;
				if (!draft) return {};
				const changed =
					draft.cwd !== cwd || !sameEnvironment(draft.environment ?? LOCAL_ENVIRONMENT, environment);
				return {
					newSessionDraft: {
						...draft,
						environment,
						cwd,
						generation: changed ? ++draftGenerationSeq : draft.generation,
						...(!sameEnvironment(draft.environment ?? LOCAL_ENVIRONMENT, environment)
							? {
									model: null,
									modelResolved: false,
									thinkingResolved: false,
									permissionMode: "default" as const,
								}
							: {}),
					},
				};
			});
			// 在选择器里选过项目 = 用户明确表态要用它：立刻记住（典型场景：首启选了项目、还没发消息就退出）
			rememberCwd(cwd);
		},

		setDraftPermissionMode: (mode) => {
			set((state) => ({
				newSessionDraft: state.newSessionDraft ? { ...state.newSessionDraft, permissionMode: mode } : null,
			}));
		},
	};
}
