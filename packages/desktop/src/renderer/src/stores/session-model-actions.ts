import { environmentEntityRef, environmentKey, sameEnvironment } from "@percho/shared";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { errText } from "../lib/error-text";
import { clampThinkingLevel } from "../lib/thinking";
import {
	currentEnvironment,
	type NewSessionDraftConfig,
	type SessionActionContext,
	type SessionsStore,
	withPermissionMode,
} from "./session-store-state";
import { pushToast } from "./toasts";
import { useUiPreferencesStore } from "./ui-preferences";

type ModelActions = Pick<
	SessionsStore,
	"loadModels" | "setCurrentModel" | "setThinkingLevel" | "setSessionPermissionMode"
>;

export function createSessionModelActions({ get, set }: SessionActionContext): ModelActions {
	const modelLoads = new Map<string, number>();

	/**
	 * 乐观会话设置骨架（D4，setCurrentModel/setThinkingLevel 共用）：
	 * 快照 → 乐观写（跟随字段 + 当前会话条目 + ui-state 持久化）→ 真实会话 IPC 同步 →
	 * 失败整体回滚（乐观态 + ui-state 重新持久化）+ toast。新会话页（activeSessionId === null）没有
	 * 后端会话：只写 draft 配置 + 跟随值，promotion 时随入口快照生效。
	 */
	async function optimisticSessionSetting(
		label: string,
		toastKey: "toast.modelSwitchFailed" | "toast.thinkingSwitchFailed",
		compute: () => {
			/** 乐观写入的跟随字段（lastUsedModel / lastUsedThinkingLevel） */
			global: {
				lastUsedModel?: { provider: string; modelId: string } | null;
				lastUsedThinkingLevel?: string;
			};
			/** 乐观写入当前会话条目的补丁（model / thinkingLevel） */
			sessionPatch: { model?: { provider: string; modelId: string } | null; thinkingLevel?: string | null };
			/** draft 页（activeSessionId === null）写 newSessionDraft 的补丁；draft 不调 IPC */
			draftPatch: Partial<
				Pick<NewSessionDraftConfig, "model" | "thinkingLevel" | "modelResolved" | "thinkingResolved">
			>;
			/** saveUiState 载荷（乐观与回滚各一次） */
			uiState: {
				lastUsedModel?: { provider: string; modelId: string } | null;
				lastUsedThinkingLevel?: string;
			};
			/** 真实会话的 SDK 同步 */
			sync: (sessionId: string) => Promise<void>;
		},
	): Promise<void> {
		const s = get();
		const { activeSessionId } = s;
		// 只有「本次动作发生在 draft 页」才能动 draft 配置：单例 draft 会跨会话存活，
		// 在真实会话里改模型/思考不得覆盖后台那份 draft 快照
		const onDraftPage = activeSessionId === null;
		const previousGlobal = {
			lastUsedModel: s.lastUsedModel,
			lastUsedThinkingLevel: s.lastUsedThinkingLevel,
		};
		const previousSession = s.sessions.find((x) => x.sessionId === activeSessionId);
		const { global, sessionPatch, draftPatch, uiState, sync } = compute();
		const apply = (
			g: { lastUsedModel?: { provider: string; modelId: string } | null; lastUsedThinkingLevel?: string },
			patch: { model?: { provider: string; modelId: string } | null; thinkingLevel?: string | null },
			draft: Partial<
				Pick<NewSessionDraftConfig, "model" | "thinkingLevel" | "modelResolved" | "thinkingResolved">
			>,
		) =>
			set((state) => ({
				...(state.activeSessionId === activeSessionId ? g : {}),
				sessions: state.sessions.map((x) => (x.sessionId === activeSessionId ? { ...x, ...patch } : x)),
				// draft 页没有会话条目可写：选择落在 draft 配置上（promotion 时随快照生效）
				newSessionDraft:
					state.newSessionDraft && state.newSessionDraft.generation === s.newSessionDraft?.generation
						? { ...state.newSessionDraft, ...draft }
						: state.newSessionDraft,
			}));
		apply(global, sessionPatch, onDraftPage ? draftPatch : {});
		(currentEnvironment(s).kind === "local"
			? getPi().saveUiState({ state: uiState })
			: Promise.resolve()
		).catch((error) => {
			console.error("ui-state 持久化失败", error);
			pushToast("warning", "toast.uiStateSaveFailed", errText(error));
		});
		// 新会话页（activeSessionId === null）没有后端会话：选择只写 draft 配置 + 跟随值，不调 SDK
		if (onDraftPage) return;
		try {
			await sync(activeSessionId);
		} catch (error) {
			// SDK 同步失败（如凭证缺失/模型不可用）：回滚乐观态 + 重新持久化 + toast
			apply(
				previousGlobal,
				previousSession
					? { model: previousSession.model, thinkingLevel: previousSession.thinkingLevel }
					: { model: null, thinkingLevel: null },
				// 不在 draft 页就没写过 draft，回滚也不能碰它（后台 draft 可能活着）
				{},
			);
			(currentEnvironment(s).kind === "local"
				? getPi().saveUiState({ state: previousGlobal })
				: Promise.resolve()
			).catch((e) => console.error("ui-state 回滚持久化失败", e));
			console.error(`${label}失败`, error);
			pushToast("warning", toastKey, errText(error));
		}
	}

	return {
		loadModels: async (environment = currentEnvironment(get())) => {
			const key = environmentKey(environment);
			const seq = (modelLoads.get(key) ?? 0) + 1;
			modelLoads.set(key, seq);
			try {
				const models = await getExecutionApi(environment).listModels();
				// 复用上次使用的模型/思考级别（失效则回退到第一个可用模型）
				const saved = environment.kind === "local" ? await getPi().loadUiState() : null;
				if (modelLoads.get(key) !== seq) return;
				const previous = get().modelsByEnvironment[key];
				set((state) => ({ modelsByEnvironment: { ...state.modelsByEnvironment, [key]: models } }));
				if (!sameEnvironment(environment, currentEnvironment(get()))) return;
				const savedModel =
					saved?.lastUsedModel &&
					models.some(
						(m) => m.provider === saved.lastUsedModel?.provider && m.id === saved.lastUsedModel?.modelId,
					)
						? saved.lastUsedModel
						: null;
				const current = environment.kind === "local" ? get().lastUsedModel : get().newSessionDraft?.model;
				const fallback = models.find((m) => m.authed) ?? models[0];
				const draft = get().newSessionDraft;
				// 首次配置前，列表首项只是未接入的占位。保留持久化选择、会话快照和手选模型。
				const replacePlaceholder =
					environment.kind === "local" &&
					get().activeSessionId === null &&
					draft &&
					!draft.modelResolved &&
					previous &&
					!previous.some((model) => model.authed) &&
					fallback?.authed &&
					!models.some(
						(model) => model.authed && model.provider === current?.provider && model.id === current?.modelId,
					);
				const nextLastUsedModel =
					savedModel ??
					(replacePlaceholder ? null : current) ??
					(fallback ? { provider: fallback.provider, modelId: fallback.id } : null);
				// 持久化级别也按当前选中模型的能力夹紧（避免恢复后 store 与 UI/SDK 实际生效值不一致）
				const nextModelRecord = nextLastUsedModel
					? models.find(
							(m) => m.provider === nextLastUsedModel.provider && m.id === nextLastUsedModel.modelId,
						)
					: undefined;
				const supportedLevels = nextModelRecord?.thinkingLevels;
				const rawLevel = saved?.lastUsedThinkingLevel ?? get().lastUsedThinkingLevel;
				const clampedLevel =
					supportedLevels && supportedLevels.length > 0
						? clampThinkingLevel(rawLevel, supportedLevels)
						: rawLevel;
				// draft 的起步模型：已定（会话快照/用户选过）就保留，没定就用刚解析出的默认值
				const draftModel = draft?.modelResolved ? draft.model : nextLastUsedModel;
				const draftModelRecord = draftModel
					? models.find((m) => m.provider === draftModel.provider && m.id === draftModel.modelId)
					: undefined;
				set({
					models,
					lastUsedModel: nextLastUsedModel,
					lastUsedThinkingLevel: clampedLevel,
					// draft 起步值（spec §5.1）：**分字段**判断已定/未定——
					// 模型未定时用默认值补；档位已定的仍要按所选模型的能力夹紧（与全局/会话同一套规则）
					newSessionDraft: draft
						? {
								...draft,
								model: draftModel,
								thinkingLevel: clampThinkingLevel(
									draft.thinkingResolved ? draft.thinkingLevel : clampedLevel,
									draftModelRecord?.thinkingLevels ?? [],
								),
							}
						: null,
				});
			} catch (error) {
				console.error("加载模型列表失败", error);
				pushToast("warning", "toast.modelsLoadFailed", errText(error));
			}
		},

		/**
		 * 切换当前会话的模型：更新跟随记录（新会话起步用）+ 当前会话（只影响该会话），并同步 SDK。
		 * 乐观更新，SDK 同步失败回滚 + toast（范式同 setSessionPermissionMode）——
		 * 动作反馈属 toast，不进会话错误卡、不跨会话残留。
		 */
		setCurrentModel: async (provider, modelId) => {
			// 思考深度跟随新模型能力收缩（就近向上找，找不到再取最高档，与 UI 一致）
			const state = get();
			const nextModel = state.models.find((m) => m.provider === provider && m.id === modelId);
			let thinkingLevel = state.lastUsedThinkingLevel;
			if (nextModel?.thinkingLevels && nextModel.thinkingLevels.length > 0) {
				thinkingLevel = clampThinkingLevel(thinkingLevel, nextModel.thinkingLevels);
			}
			await optimisticSessionSetting("切换模型", "toast.modelSwitchFailed", () => ({
				global: { lastUsedModel: { provider, modelId }, lastUsedThinkingLevel: thinkingLevel },
				sessionPatch: { model: { provider, modelId }, thinkingLevel },
				// draft 页：选择写进 draft 配置（两个 resolved 位分字段置位，互不干扰）
				draftPatch: {
					model: { provider, modelId },
					thinkingLevel,
					modelResolved: true,
					thinkingResolved: true,
				},
				uiState: { lastUsedModel: { provider, modelId }, lastUsedThinkingLevel: thinkingLevel },
				sync: (sessionId) => getExecutionApi(sessionId).setModel({ sessionId, provider, modelId }),
			}));
		},

		/** 切换当前会话的思考深度：更新跟随记录 + 当前会话（只影响该会话），并同步 SDK（失败回滚 + toast） */
		setThinkingLevel: async (level) => {
			await optimisticSessionSetting("切换思考深度", "toast.thinkingSwitchFailed", () => ({
				global: { lastUsedThinkingLevel: level },
				sessionPatch: { thinkingLevel: level },
				// draft 页：只置「档位已定」，**不得**碰 modelResolved（改档位 ≠ 改模型，模型仍要能按默认补齐）
				draftPatch: { thinkingLevel: level, thinkingResolved: true },
				uiState: { lastUsedThinkingLevel: level },
				sync: (sessionId) => getExecutionApi(sessionId).setThinkingLevel({ sessionId, level }),
			}));
		},

		/**
		 * 切换会话权限模式：乐观更新 + IPC 同步，失败回滚 + toast（范式同 setChannelWatchEnabled）。
		 * 新会话页的档位不走这里（它存在 `newSessionDraft.permissionMode`，promotion 后由 store 应用）。
		 * 后端为内存态即时生效（每次 tool_call 实时读），无需重升会话。
		 */
		setSessionPermissionMode: async (sessionId, mode) => {
			const previous = get().permissionModes[sessionId] ?? "default";
			set((state) => ({ permissionModes: withPermissionMode(state.permissionModes, sessionId, mode) }));
			try {
				await getExecutionApi(sessionId).setPermissionMode({ sessionId, mode });
				// D7：IPC 成功才记（失败回滚不记）；传 default 则会删键
				if (environmentEntityRef(sessionId).environment.kind === "local") {
					useUiPreferencesStore.getState().rememberPermissionMode(sessionId, mode);
				}
			} catch (error) {
				set((state) => ({ permissionModes: withPermissionMode(state.permissionModes, sessionId, previous) }));
				console.error("切换权限模式失败", error);
				pushToast("warning", "toast.permissionModeFailed", errText(error));
			}
		},
	};
}
