import type { PendingRulingItem } from "@percho/shared";
import type { StoreApi } from "zustand";
import { isRemoteCwd, normalizeDirForCompare, sameDirectoryPath } from "../components/wenyou/wenyou-helpers";
import { getExecutionApi } from "../environment-api";
import { pushExtensionToast } from "./toasts";
import type { SourceContextDrawerState, WenyouCanvasState } from "./wenyou-canvas-types";

type CanvasStore = StoreApi<WenyouCanvasState>;
const DEFAULT_SOURCE_DRAWER_WINDOW = 10;

export const EMPTY_SOURCE_DRAWER: SourceContextDrawerState = {
	open: false,
	loading: false,
	sourceId: null,
	windowSize: DEFAULT_SOURCE_DRAWER_WINDOW,
	data: null,
	error: null,
};

let overviewRequestSeq = 0;
let workspaceGeneration = 0;
let sourceRequestSeq = 0;
let initCampaignRequestSeq = 0;
let pullQqRequestSeq = 0;
let worldLintRequestSeq = 0;

/** 各工作区已见过的待裁定条目 ID 基线（首次加载只记基线不弹 Toast；后续增量出现新 pending 才提醒） */
const seenPendingIdsByCwd = new Map<string, Set<string>>();

/** 仅供单测清理模块级待裁定基线使用 */
export function __resetSeenPendingRulingsForTest(): void {
	seenPendingIdsByCwd.clear();
}

function seenPendingKey(cwd: string): string {
	return normalizeDirForCompare(cwd);
}

/** 首次/增量待裁定基线维护：返回本轮新出现且从未见过的 pending 条目（仅非首次加载时） */
function trackPendingRulingBaseline(
	cwd: string,
	pendingRulings: readonly PendingRulingItem[],
): PendingRulingItem[] {
	const key = seenPendingKey(cwd);
	let seen = seenPendingIdsByCwd.get(key);
	if (!seen) {
		seen = new Set(pendingRulings.filter((r) => r.status === "pending").map((r) => r.id));
		seenPendingIdsByCwd.set(key, seen);
		return [];
	}
	const newlyAdded = pendingRulings.filter((r) => r.status === "pending" && !seen.has(r.id));
	for (const item of pendingRulings) {
		if (item.status === "pending") seen.add(item.id);
	}
	return newlyAdded;
}

export function createCanvasWorkspaceActions(
	set: CanvasStore["setState"],
	get: CanvasStore["getState"],
): Pick<
	WenyouCanvasState,
	| "addPendingRuling"
	| "updatePendingRuling"
	| "syncActiveCwd"
	| "refreshOverview"
	| "initCampaign"
	| "pullQqIncremental"
	| "openSourceContext"
	| "setSourceContextWindow"
	| "closeSourceContext"
	| "runWorldLint"
> {
	return {
		addPendingRuling: async (input) => {
			const cwd = get().cwd;
			const generation = workspaceGeneration;
			const title = input.title.trim();
			if (!cwd) {
				pushExtensionToast("warning", "当前未打开文游工作区，无法登记待裁定事项", "待裁定提醒");
				return null;
			}
			if (!title) {
				pushExtensionToast("warning", "待裁定标题不能为空", "待裁定提醒");
				return null;
			}
			try {
				const item = await getExecutionApi(cwd).wenyouAddPendingRuling({
					cwd,
					title,
					...(input.detail?.trim() ? { detail: input.detail.trim() } : {}),
					...(input.faction?.trim() ? { faction: input.faction.trim() } : {}),
					...(input.turnLabel?.trim() ? { turnLabel: input.turnLabel.trim() } : {}),
					...(input.sourceRefs?.length ? { sourceRefs: input.sourceRefs } : {}),
				});
				if (generation !== workspaceGeneration || !sameDirectoryPath(get().cwd, cwd)) return null;
				// 用户手动登记的条目直接记入 seen 基线，避免紧接着的刷新误报「外部新增」
				seenPendingIdsByCwd.get(seenPendingKey(cwd))?.add(item.id);
				pushExtensionToast("info", `已登记待裁定事项：${item.title}`, "待裁定提醒");
				await get().refreshOverview(cwd, { silent: true });
				return item;
			} catch (error) {
				pushExtensionToast(
					"error",
					`登记待裁定事项失败：${error instanceof Error ? error.message : String(error)}`,
					"待裁定提醒",
				);
				return null;
			}
		},

		updatePendingRuling: async (input) => {
			const cwd = get().cwd;
			const generation = workspaceGeneration;
			if (!cwd || !input.id.trim()) return;
			try {
				const pendingRulings = await getExecutionApi(cwd).wenyouUpdatePendingRuling({
					cwd,
					id: input.id,
					status: input.status,
					...(input.note?.trim() ? { note: input.note.trim() } : {}),
				});
				if (generation !== workspaceGeneration || !sameDirectoryPath(get().cwd, cwd)) return;
				set((state) => (state.overview ? { overview: { ...state.overview, pendingRulings } } : {}));
			} catch (error) {
				pushExtensionToast(
					"error",
					`更新待裁定事项失败：${error instanceof Error ? error.message : String(error)}`,
					"待裁定提醒",
				);
			}
		},

		syncActiveCwd: async (cwd) => {
			const prevCwd = get().cwd;
			if (sameDirectoryPath(prevCwd, cwd) && (cwd === null || get().overview !== null)) {
				if (prevCwd !== cwd) set({ cwd });
				return;
			}
			workspaceGeneration += 1;
			overviewRequestSeq += 1;
			sourceRequestSeq += 1;
			initCampaignRequestSeq += 1;
			pullQqRequestSeq += 1;
			worldLintRequestSeq += 1;
			if (cwd) seenPendingIdsByCwd.delete(seenPendingKey(cwd));
			set({
				cwd,
				...(cwd ? {} : { open: false }),
				overview: null,
				loading: false,
				error: null,
				selectedBriefingId: null,
				selectedPolicyId: null,
				leftMapPath: null,
				rightMapPath: null,
				sourceDrawer: EMPTY_SOURCE_DRAWER,
				lastPullSummary: null,
				lastPullError: null,
				pullingQq: false,
				pendingCanonDoc: null,
				archiveSubTab: "canon",
				worldLintReport: null,
				worldLintScope: "all",
				lintingWorld: false,
				worldLintError: null,
				searchModeOpen: false,
				searchInitialQuery: "",
				pendingRulingsOpen: false,
				pendingRulingsComposeOpen: false,
			});
			if (cwd) {
				await get().refreshOverview(cwd, { silent: true });
			}
		},

		refreshOverview: async (targetCwd, opts) => {
			const cwd = targetCwd !== undefined ? targetCwd : get().cwd;
			// 其他世界的保存回调不能占用当前世界的请求序号，否则在途的首次加载会被丢弃。
			if (cwd !== get().cwd && !sameDirectoryPath(get().cwd, cwd)) return;
			if (!cwd) {
				set({ overview: null, loading: false, error: null });
				return;
			}
			const seq = ++overviewRequestSeq;
			if (!opts?.silent) set({ loading: true, error: null });
			try {
				const overview = await getExecutionApi(cwd).wenyouGetOverview({ cwd });
				if (seq !== overviewRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
				const newlyPending = trackPendingRulingBaseline(cwd, overview.pendingRulings ?? []);
				if (newlyPending.length > 0) {
					const first = newlyPending.reduce((a, b) =>
						(b.createdAt || "").localeCompare(a.createdAt || "") > 0 ? b : a,
					);
					pushExtensionToast(
						"warning",
						newlyPending.length === 1
							? `新增待裁定事项：${first.title}`
							: `新增 ${newlyPending.length} 条待裁定事项：${first.title} 等`,
						"待裁定提醒",
					);
				}
				set((state) => {
					const selectedBriefingId =
						state.selectedBriefingId && overview.briefings.some((b) => b.id === state.selectedBriefingId)
							? state.selectedBriefingId
							: (overview.briefings[0]?.id ?? null);
					const selectedPolicyId =
						state.selectedPolicyId && overview.policies.some((p) => p.id === state.selectedPolicyId)
							? state.selectedPolicyId
							: (overview.policies[0]?.id ?? null);
					const leftMapPath =
						state.leftMapPath && overview.maps.some((m) => m.relPath === state.leftMapPath)
							? state.leftMapPath
							: (overview.maps[0]?.relPath ?? null);
					const rightMapPath =
						state.rightMapPath && overview.maps.some((m) => m.relPath === state.rightMapPath)
							? state.rightMapPath
							: (overview.maps[1]?.relPath ?? overview.maps[0]?.relPath ?? null);
					const entering = !state.overview?.initialized && overview.initialized;
					const worldTitles =
						overview.initialized && state.worldTitles[cwd] !== overview.worldTitle
							? { ...state.worldTitles, [cwd]: overview.worldTitle }
							: state.worldTitles;
					return {
						worldTitles,
						...(entering && state.maximized ? { open: true, unreadCount: 0 } : {}),
						...(opts?.silent && !state.overview && !overview.initialized ? { open: false } : {}),
						overview,
						loading: false,
						error: null,
						selectedBriefingId,
						selectedPolicyId,
						leftMapPath,
						rightMapPath,
					};
				});
			} catch (error) {
				if (seq !== overviewRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
				set({
					loading: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		},

		initCampaign: async (worldTitle, currentEra) => {
			const targetCwd = get().cwd;
			if (!targetCwd) return;
			const seq = ++initCampaignRequestSeq;
			set({ loading: true, error: null });
			try {
				const overview = await getExecutionApi(targetCwd).wenyouInitCampaign({
					cwd: targetCwd,
					...(worldTitle?.trim() ? { worldTitle: worldTitle.trim() } : {}),
					...(currentEra?.trim() ? { currentEra: currentEra.trim() } : {}),
				});
				if (seq !== initCampaignRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
				set((state) => ({
					overview,
					worldTitles: { ...state.worldTitles, [targetCwd]: overview.worldTitle },
					loading: false,
					error: null,
				}));
				pushExtensionToast("info", `已初始化标准文游工作区：${overview.worldTitle}`, "司命");
			} catch (error) {
				if (seq !== initCampaignRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
				const message = error instanceof Error ? error.message : String(error);
				set({ loading: false, error: message });
				pushExtensionToast("error", `初始化文游工作区失败：${message}`, "司命");
			}
		},

		pullQqIncremental: async (groupId) => {
			const targetCwd = get().cwd;
			if (!targetCwd || get().pullingQq) return;
			const seq = ++pullQqRequestSeq;
			set({ pullingQq: true, lastPullError: null, lastPullSummary: null });
			try {
				const res = await getExecutionApi(targetCwd).wenyouPullQq({
					cwd: targetCwd,
					// 旧 SSH 运行时会拒绝未知字段。
					...(isRemoteCwd(targetCwd) ? {} : { includeMessages: false }),
					...(groupId ? { groupId } : {}),
				});
				if (seq !== pullQqRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
				const unreportedCount = res.cursors.reduce((sum, c) => sum + c.unreportedCount, 0);
				set((state) => ({
					pullingQq: false,
					// 扫描已返回所有群的游标，概览刷新完成前也不要混用上一次的未报数。
					overview: state.overview
						? {
								...state.overview,
								cursors: res.cursors,
								unreportedCount,
								totalEvidenceCount: res.totalEvidenceCount,
							}
						: null,
					lastPullSummary: {
						newlyIngested: res.newlyIngested,
						skippedDuplicates: res.skippedDuplicates,
						unreportedCount,
						ntqqWarning: res.ntqqWarning,
						at: Date.now(),
					},
				}));
				pushExtensionToast(
					res.ntqqWarning ? "warning" : "info",
					`群聊增量扫描完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，去重 ${res.skippedDuplicates} 条，待汇报 ${unreportedCount} 条${res.ntqqWarning ? `；提示：${res.ntqqWarning}` : ""}`,
					"司命",
				);
				await get().refreshOverview(targetCwd, { silent: true });
			} catch (error) {
				if (seq !== pullQqRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return;
				const message = (error instanceof Error ? error.message : String(error)).trim() || "未能读取群聊";
				set({ pullingQq: false, lastPullSummary: null, lastPullError: message });
				pushExtensionToast("error", `扫描群聊增量失败：${message}`, "司命");
			}
		},

		openSourceContext: async (sourceId, highlightQuote, windowSizeArg) => {
			const cwd = get().cwd;
			const cleanId = sourceId.trim().replace(/^\[|\]$/g, "");
			if (!cwd || !cleanId) return;
			const prevDrawer = get().sourceDrawer;
			const effectiveWindow =
				windowSizeArg !== undefined
					? Math.max(0, Math.min(10_000, Math.floor(windowSizeArg)))
					: DEFAULT_SOURCE_DRAWER_WINDOW;
			const preservePrevData = prevDrawer.open && prevDrawer.sourceId === cleanId ? prevDrawer.data : null;
			const seq = ++sourceRequestSeq;
			set({
				sourceDrawer: {
					open: true,
					loading: true,
					sourceId: cleanId,
					highlightQuote,
					windowSize: effectiveWindow,
					data: preservePrevData,
					error: null,
				},
			});
			try {
				const data = await getExecutionApi(cwd).wenyouLookupSource({
					cwd,
					sourceId: cleanId,
					window: effectiveWindow,
				});
				if (seq !== sourceRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
				if (!data) {
					set({
						sourceDrawer: {
							open: true,
							loading: false,
							sourceId: cleanId,
							highlightQuote,
							windowSize: effectiveWindow,
							data: null,
							error: `未找到编号为 ${cleanId} 的群聊原文`,
						},
					});
					return;
				}
				set({
					sourceDrawer: {
						open: true,
						loading: false,
						sourceId: cleanId,
						highlightQuote,
						windowSize: data.windowSize ?? effectiveWindow,
						data,
						error: null,
					},
				});
			} catch (error) {
				if (seq !== sourceRequestSeq || !sameDirectoryPath(get().cwd, cwd)) return;
				set({
					sourceDrawer: {
						open: true,
						loading: false,
						sourceId: cleanId,
						highlightQuote,
						windowSize: effectiveWindow,
						data: null,
						error: error instanceof Error ? error.message : String(error),
					},
				});
			}
		},

		setSourceContextWindow: async (windowSize) => {
			const drawer = get().sourceDrawer;
			if (!drawer.open || !drawer.sourceId) return;
			await get().openSourceContext(drawer.sourceId, drawer.highlightQuote, windowSize);
		},

		closeSourceContext: () => {
			sourceRequestSeq += 1;
			set({ sourceDrawer: EMPTY_SOURCE_DRAWER });
		},

		runWorldLint: async (scopeArg) => {
			const targetCwd = get().cwd;
			if (!targetCwd) return null;
			const scope = scopeArg ?? get().worldLintScope;
			const seq = ++worldLintRequestSeq;
			set({ lintingWorld: true, worldLintScope: scope, worldLintError: null });
			try {
				const report = await getExecutionApi(targetCwd).wenyouLintWorld({ cwd: targetCwd, scope });
				if (seq !== worldLintRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return null;
				set({ worldLintReport: report, lintingWorld: false, worldLintError: null });
				return report;
			} catch (error) {
				if (seq !== worldLintRequestSeq || !sameDirectoryPath(get().cwd, targetCwd)) return null;
				const message = error instanceof Error ? error.message : String(error);
				set({ lintingWorld: false, worldLintError: message });
				pushExtensionToast("error", `世界观体检失败：${message}`, "司命");
				return null;
			}
		},
	};
}
