import { appendComposerDocument, composerDocumentFromText, type WenyouCanvasTab } from "@percho/shared";
import { create } from "zustand";
import { sameDirectoryPath, sanitizePixiSandboxUrl } from "../components/wenyou/wenyou-helpers";
import { selectActiveCwd } from "../lib/active-cwd";
import type { QuickPromptCard } from "../lib/wenyou-actions";
import { COMPOSER_FOCUS_EVENT, newSessionDraftKey, useDraftStore } from "./drafts";
import { useSessionsStore } from "./sessions";
import { pushExtensionToast } from "./toasts";
import { createCanvasWorkspaceActions, EMPTY_SOURCE_DRAWER } from "./wenyou-canvas-actions";

import {
	createCanvasLayoutActions,
	isBuiltinSandboxUrl,
	prefersDesk,
	readStoredPixiUrl,
	readStoredWidth,
	resolveSandboxOrigin,
} from "./wenyou-canvas-storage";
import type { WenyouCanvasState } from "./wenyou-canvas-types";

export { __resetSeenPendingRulingsForTest } from "./wenyou-canvas-actions";
export {
	WENYOU_CANVAS_DEFAULT_WIDTH,
	WENYOU_CANVAS_MAX_WIDTH,
	WENYOU_CANVAS_MIN_WIDTH,
} from "./wenyou-canvas-storage";
export type { LastPullSummary, SourceContextDrawerState, WenyouMapMode } from "./wenyou-canvas-types";
export const useWenyouCanvasStore = create<WenyouCanvasState>((set, get) => ({
	open: false,
	maximized: prefersDesk(),
	worldTitles: {},
	width: readStoredWidth(),
	activeTab: "briefing",
	cwd: null,
	overview: null,
	loading: false,
	error: null,
	unreadCount: 0,

	selectedBriefingId: null,
	briefingSubView: "briefing",
	pullingQq: false,
	lastPullSummary: null,
	lastPullError: null,
	sourceDrawer: EMPTY_SOURCE_DRAWER,

	selectedPolicyId: null,

	mapMode: "single",
	leftMapPath: null,
	rightMapPath: null,
	syncViewport: true,
	pixiUrl: readStoredPixiUrl(),

	archiveSubTab: "canon",
	pendingCanonDoc: null,
	worldLintReport: null,
	worldLintScope: "all",
	lintingWorld: false,
	worldLintError: null,

	createWorldDialogOpen: false,

	searchModeOpen: false,
	searchInitialQuery: "",

	pendingRulingsOpen: false,
	pendingRulingsComposeOpen: false,

	setOpen: (open) => {
		set({ open, ...(open ? { unreadCount: 0 } : {}) });
		if (open && get().cwd) {
			void get().refreshOverview(get().cwd, { silent: Boolean(get().overview) });
		}
	},

	toggleOpen: () => {
		const next = !get().open;
		get().setOpen(next);
	},

	setCreateWorldDialogOpen: (createWorldDialogOpen) => set({ createWorldDialogOpen }),

	...createCanvasLayoutActions(set, get),
	...createCanvasWorkspaceActions(set, get),
	setActiveTab: (activeTab) => set({ activeTab, searchModeOpen: false, pendingCanonDoc: null }),
	setArchiveSubTab: (archiveSubTab) => set({ archiveSubTab, pendingCanonDoc: null }),

	openCanonDoc: (relPath) => {
		const cwd = get().cwd;
		if (!cwd || !relPath.trim()) return;
		set({
			activeTab: "archive-export",
			archiveSubTab: "canon",
			searchModeOpen: false,
			pendingCanonDoc: { cwd, relPath },
		});
	},

	openSearch: (query) => {
		const wasOpen = get().open;
		set({
			open: true,
			unreadCount: 0,
			searchModeOpen: true,
			pendingCanonDoc: null,
			searchInitialQuery: query ?? "",
		});
		if (!wasOpen && get().cwd) {
			void get().refreshOverview(get().cwd, { silent: Boolean(get().overview) });
		}
	},

	closeSearch: () => set({ searchModeOpen: false }),

	openPendingRulings: (opts) => {
		set({
			open: true,
			unreadCount: 0,
			pendingRulingsOpen: true,
			pendingRulingsComposeOpen: Boolean(opts?.compose),
			searchModeOpen: false,
		});
	},

	closePendingRulings: () => set({ pendingRulingsOpen: false, pendingRulingsComposeOpen: false }),

	setSelectedBriefingId: (selectedBriefingId) => set({ selectedBriefingId }),
	setBriefingSubView: (briefingSubView) => set({ briefingSubView }),

	setSelectedPolicyId: (selectedPolicyId) => set({ selectedPolicyId }),

	setMapMode: (mapMode) => set({ mapMode }),
	setLeftMapPath: (leftMapPath) => set({ leftMapPath }),
	setRightMapPath: (rightMapPath) => set({ rightMapPath }),
	setSyncViewport: (syncViewport) => set({ syncViewport }),
	handleCanvasEvent: (event) => {
		const previous = get();
		const activeSessionId = useSessionsStore.getState().activeSessionId;
		const matchesCwd = Boolean(previous.cwd) && sameDirectoryPath(previous.cwd, event.cwd);
		const matchesSession =
			Boolean(event.sessionId) && Boolean(activeSessionId) && event.sessionId === activeSessionId;
		if (!matchesCwd && !matchesSession) return;

		const targetCwd = matchesCwd && previous.cwd ? previous.cwd : event.cwd;

		if (event.kind === "workspace_changed") {
			if (previous.cwd && sameDirectoryPath(previous.cwd, event.cwd)) {
				void get().refreshOverview(previous.cwd, { silent: true });
			}
			return;
		}

		// 当前会话可能在会话路由先于画布同步时发来新世界事件。
		// 必须先清除旧世界的概览、引用和选中项，不能直接把 cwd 改掉。
		if (!matchesCwd) void get().syncActiveCwd(targetCwd);
		const state = get();

		// Agent 主动触达画布核心动作：自动展开右侧画布、切 Tab、聚焦产物并刷新
		switch (event.kind) {
			case "open_tab":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: event.tab,
					searchModeOpen: false,
				});
				void get().refreshOverview(targetCwd, { silent: Boolean(state.overview) });
				break;

			case "open_search":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					searchModeOpen: true,
					searchInitialQuery: event.initialQuery ?? "",
				});
				void get().refreshOverview(targetCwd, { silent: Boolean(state.overview) });
				break;

			case "briefing_published":
				set((prev) => {
					const existing = prev.overview?.briefings ?? [];
					const merged = [event.briefing, ...existing.filter((b) => b.id !== event.briefing.id)];
					return {
						open: true,
						unreadCount: 0,
						cwd: targetCwd,
						activeTab: "briefing",
						searchModeOpen: false,
						briefingSubView: "briefing",
						selectedBriefingId: event.briefing.id,
						overview: prev.overview ? { ...prev.overview, briefings: merged } : prev.overview,
					};
				});
				void get().refreshOverview(targetCwd, { silent: true });
				break;

			case "policy_written":
				set((prev) => {
					const existing = prev.overview?.policies ?? [];
					const merged = [event.policy, ...existing.filter((p) => p.id !== event.policy.id)];
					return {
						open: true,
						unreadCount: 0,
						cwd: targetCwd,
						activeTab: "policy-desk",
						searchModeOpen: false,
						selectedPolicyId: event.policy.id,
						overview: prev.overview ? { ...prev.overview, policies: merged } : prev.overview,
					};
				});
				void get().refreshOverview(targetCwd, { silent: true });
				break;

			case "focus_source":
				set({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: "briefing",
					searchModeOpen: false,
				});
				void get().openSourceContext(event.sourceId, event.highlightQuote, event.window);
				break;

			case "open_maps": {
				const rawRequestedPixiUrl = event.pixiUrl?.trim();
				let acceptedPixiUrl: string | null = null;
				if (rawRequestedPixiUrl) {
					const safePixiUrl = sanitizePixiSandboxUrl(rawRequestedPixiUrl);
					if (safePixiUrl) {
						const candidateOrigin = resolveSandboxOrigin(safePixiUrl);
						const currentOrigin = resolveSandboxOrigin(state.pixiUrl);
						if (
							isBuiltinSandboxUrl(safePixiUrl) ||
							(Boolean(candidateOrigin) && candidateOrigin === currentOrigin)
						) {
							acceptedPixiUrl = safePixiUrl;
						}
					}
					if (!acceptedPixiUrl) {
						pushExtensionToast(
							"warning",
							"已忽略未确认的外部沙盘地址，如需连接请在沙盘开发者设置中手动确认",
							"司命",
						);
					}
				}
				set((prev) => ({
					open: true,
					unreadCount: 0,
					cwd: targetCwd,
					activeTab: "atlas-compare",
					searchModeOpen: false,
					mapMode: event.mode,
					leftMapPath: event.leftMapPath ?? prev.leftMapPath,
					rightMapPath: event.rightMapPath ?? prev.rightMapPath,
					syncViewport: event.mode === "side-by-side" ? true : prev.syncViewport,
					...(acceptedPixiUrl ? { pixiUrl: acceptedPixiUrl } : {}),
				}));
				void get().refreshOverview(targetCwd, { silent: true });
				break;
			}
		}
	},
}));

/** 快捷卡与玩家的草稿分开保存。直到点击发送，才在当前世界展开实际指令。 */
export function selectWenyouAction(card: QuickPromptCard): void {
	const sessions = useSessionsStore.getState();
	const cwd = selectActiveCwd(sessions);
	if (!cwd || !sameDirectoryPath(cwd, useWenyouCanvasStore.getState().cwd)) return;
	const key = sessions.activeSessionId ?? newSessionDraftKey(sessions.newSessionDraft?.environment, cwd);
	useDraftStore.getState().updateDraft(key, (entry) => ({
		...entry,
		wenyouAction: { id: card.id, cwd },
	}));
	const canvas = useWenyouCanvasStore.getState();
	canvas.setActiveTab(card.tab);
	if (canvas.open && canvas.maximized && window.innerWidth <= 760) canvas.setOpen(false);
	else if (!canvas.open && window.innerWidth > 760) canvas.setOpen(true);
	window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT, { detail: { moveToEnd: true } }));
}

/** 其他入口仍允许审阅预填文本，保留已有草稿与附件。 */
export function fillWenyouPrompt(prompt: string, tab?: WenyouCanvasTab): void {
	const sessions = useSessionsStore.getState();
	const activeSessionId = sessions.activeSessionId;
	const draftConfig = sessions.newSessionDraft;
	const draftKey = activeSessionId ?? newSessionDraftKey(draftConfig?.environment, draftConfig?.cwd);
	useDraftStore.getState().updateDraft(draftKey, (entry) => ({
		...entry,
		wenyouAction: undefined,
		document: appendComposerDocument(entry.document, composerDocumentFromText(prompt)),
	}));
	window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT, { detail: { moveToEnd: true } }));
	if (window.innerWidth <= 760 && useWenyouCanvasStore.getState().maximized) {
		useWenyouCanvasStore.getState().setOpen(false);
	} else if (tab) {
		const canvas = useWenyouCanvasStore.getState();
		canvas.setActiveTab(tab);
		canvas.setOpen(true);
	}
}
