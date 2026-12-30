import type {
	CampaignNtqqGroupBinding,
	GroupRole,
	NtqqGroupSummary,
	NtqqProbeStatus,
	NtqqStatusSnapshot,
} from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { unwrapCwdPath } from "./wenyou-helpers";
import type { WenyouDigestPreview, WenyouExtendedExecApi, WenyouWeightMode } from "./world-bootstrap";

type ExtendedNtqqProbeStatus = NtqqProbeStatus & {
	keyMatchedForCurrentDb?: boolean;
	detectedAccounts?: Array<{
		qqUin: string;
		dbDir: string;
		msgDbExists: boolean;
		groupDbExists: boolean;
		keyReady: boolean;
		mtimeMs: number;
	}>;
};

type DateFilterPreset = "all" | "today" | "3d" | "7d" | "custom";

function formatLocalDateYmd(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function resolveDateFilterSince(preset: DateFilterPreset, customDate: string): string | undefined {
	if (preset === "all") return undefined;
	if (preset === "custom") {
		const trimmed = customDate.trim();
		return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : undefined;
	}
	const now = new Date();
	const target = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	if (preset === "3d") target.setDate(target.getDate() - 2);
	else if (preset === "7d") target.setDate(target.getDate() - 6);
	return formatLocalDateYmd(target);
}

function stripInvokePrefix(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

export function useNtqqGroupBinding(onClose: () => void) {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);
	const rawCwd = unwrapCwdPath(cwd);

	const [snapshot, setSnapshot] = useState<NtqqStatusSnapshot | null>(null);
	const [bindings, setBindings] = useState<CampaignNtqqGroupBinding[]>([]);
	const [availableGroups, setAvailableGroups] = useState<NtqqGroupSummary[]>([]);
	const [search, setSearch] = useState("");
	const [manualGroupId, setManualGroupId] = useState("");
	const [manualGroupName, setManualGroupName] = useState("");
	const [syncLimit, setSyncLimit] = useState<number>(2000);
	const [forceBackfill, setForceBackfill] = useState(false);
	const [datePreset, setDatePreset] = useState<DateFilterPreset>("all");
	const [customSinceDate, setCustomSinceDate] = useState<string>(() => formatLocalDateYmd(new Date()));
	const [digestPreview, setDigestPreview] = useState<WenyouDigestPreview | null>(null);
	const [loadingPreview, setLoadingPreview] = useState(false);
	const [loading, setLoading] = useState(true);
	const [loadingGroups, setLoadingGroups] = useState(false);
	const [extractingKey, setExtractingKey] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const extractingKeyRef = useRef(false);
	const previewSeqRef = useRef(0);
	const mountedRef = useRef(true);
	const groupsSeqRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const resolvedSince = useMemo(
		() => resolveDateFilterSince(datePreset, customSinceDate),
		[datePreset, customSinceDate],
	);

	const loadInitial = useCallback(async () => {
		if (!rawCwd) return;
		const seq = ++groupsSeqRef.current;
		setLoading(true);
		setError(null);
		try {
			const [st, saved] = await Promise.all([
				getPi().wenyouNtqqGetStatus(),
				getPi().wenyouNtqqGetCampaignBindings({ cwd: rawCwd }),
			]);
			if (!mountedRef.current || seq !== groupsSeqRef.current) return;
			setSnapshot(st);
			setBindings(saved);
			if (st.status.ready) {
				setLoadingGroups(true);
				try {
					const listRes = await getPi().wenyouNtqqListGroups({});
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setAvailableGroups(listRes.groups);
					}
				} catch (err) {
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setError(stripInvokePrefix(err));
					}
				} finally {
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setLoadingGroups(false);
					}
				}
			}
		} catch (err) {
			if (mountedRef.current && seq === groupsSeqRef.current) {
				setError(stripInvokePrefix(err));
			}
		} finally {
			if (mountedRef.current && seq === groupsSeqRef.current) {
				setLoading(false);
			}
		}
	}, [rawCwd]);

	useEffect(() => {
		void loadInitial();
	}, [loadInitial]);

	// 轻量实时 Token 预估（0 Token，仅读本地已入库消息）
	useEffect(() => {
		if (!cwd) {
			setDigestPreview(null);
			return;
		}
		const seq = ++previewSeqRef.current;
		let cancelled = false;
		const runPreview = async () => {
			try {
				const rawApi = getExecutionApi(cwd);
				const execApi = rawApi as unknown as WenyouExtendedExecApi & {
					getModelPrefs?: () => Promise<{ wenyouWeightMode?: WenyouWeightMode }>;
				};
				if (typeof execApi.wenyouPreviewDigest !== "function") return;
				setLoadingPreview(true);
				let mode: WenyouWeightMode = "light";
				if (typeof execApi.getModelPrefs === "function") {
					const prefs = await execApi.getModelPrefs().catch(() => null);
					if (prefs?.wenyouWeightMode === "heavy") mode = "heavy";
				}
				const res = await execApi.wenyouPreviewDigest({
					cwd,
					mode,
					...(resolvedSince ? { since: resolvedSince } : {}),
				});
				if (!cancelled && seq === previewSeqRef.current) {
					setDigestPreview(res);
				}
			} catch {
				if (!cancelled && seq === previewSeqRef.current) {
					setDigestPreview(null);
				}
			} finally {
				if (!cancelled && seq === previewSeqRef.current) {
					setLoadingPreview(false);
				}
			}
		};
		void runPreview();
		return () => {
			cancelled = true;
		};
	}, [cwd, resolvedSince]);

	const boundMap = useMemo(() => new Map(bindings.map((b) => [b.groupId, b])), [bindings]);

	const filteredGroups = useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return availableGroups;
		return availableGroups.filter((g) => g.groupId.includes(q) || g.groupName.toLowerCase().includes(q));
	}, [availableGroups, search]);

	const toggleGroup = (group: NtqqGroupSummary) => {
		setBindings((prev) => {
			if (prev.some((b) => b.groupId === group.groupId)) {
				return prev.filter((b) => b.groupId !== group.groupId);
			}
			return [
				...prev,
				{
					groupId: group.groupId,
					groupName: group.groupName,
					role: prev.length === 0 ? "main" : "other",
				},
			];
		});
	};

	const updateRole = (groupId: string, role: GroupRole) => {
		setBindings((prev) => prev.map((b) => (b.groupId === groupId ? { ...b, role } : b)));
	};

	const addManualGroup = (): CampaignNtqqGroupBinding[] | null => {
		const gid = manualGroupId.trim();
		if (!/^\d{5,15}$/.test(gid)) {
			setError("请输入 5～15 位纯数字 QQ 群号");
			return null;
		}
		setError(null);
		const next: CampaignNtqqGroupBinding[] = boundMap.has(gid)
			? bindings
			: [
					...bindings,
					{
						groupId: gid,
						groupName: manualGroupName.trim() || gid,
						role: bindings.length ? "other" : "main",
					},
				];
		setBindings(next);
		setManualGroupId("");
		setManualGroupName("");
		return next;
	};

	const handleSave = async (syncNow: boolean) => {
		if (!rawCwd || loading || saving) return;
		if (syncNow && datePreset === "custom" && !resolvedSince) {
			setError("请填写开局日期，或选择「不限日期」。");
			return;
		}
		const selected = manualGroupId.trim() ? addManualGroup() : bindings;
		if (!selected || (syncNow && !selected.length)) return;
		setSaving(true);
		setError(null);
		try {
			const saved = await getPi().wenyouNtqqSaveCampaignBindings({ cwd: rawCwd, bindings: selected });
			if (syncNow && saved.length > 0) {
				const syncCampaign = getPi().wenyouNtqqSyncCampaign as unknown as (args: {
					cwd: string;
					groupId?: string;
					limit?: number;
					force?: boolean;
					since?: string;
				}) => Promise<{
					elapsedMs: number;
					newlyIngested: number;
					skippedDuplicates: number;
					unreportedCount: number;
				}>;
				const syncRes = await syncCampaign({
					cwd: rawCwd,
					limit: syncLimit,
					...(forceBackfill ? { force: true } : {}),
					...(resolvedSince ? { since: resolvedSince } : {}),
				});
				pushExtensionToast(
					"info",
					`本机群聊已同步，新入库 ${syncRes.newlyIngested} 条，去重 ${syncRes.skippedDuplicates} 条，待汇报 ${syncRes.unreportedCount} 条`,
					"司命",
				);
			} else {
				pushExtensionToast("info", `已保存本战役的 ${saved.length} 个 QQ 群绑定`, "司命");
			}
			await refreshOverview(cwd, { silent: true });
			if (mountedRef.current) onClose();
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			if (mountedRef.current) setSaving(false);
		}
	};

	const handleRefreshGroups = () => {
		const seq = ++groupsSeqRef.current;
		setLoadingGroups(true);
		void getPi()
			.wenyouNtqqListGroups({ force: true })
			.then((res) => {
				if (mountedRef.current && seq === groupsSeqRef.current) {
					setAvailableGroups(res.groups);
				}
			})
			.catch((err) => {
				if (mountedRef.current && seq === groupsSeqRef.current) {
					setError(stripInvokePrefix(err));
				}
			})
			.finally(() => {
				if (mountedRef.current && seq === groupsSeqRef.current) {
					setLoadingGroups(false);
				}
			});
	};

	const handleExtractCurrentKey = async () => {
		const targetQq = snapshot?.config.qqUin?.trim();
		if (!targetQq || extractingKey || extractingKeyRef.current) return;
		extractingKeyRef.current = true;
		setExtractingKey(true);
		setError(null);
		try {
			const extractRes = await getPi().wenyouNtqqExtractKey({ qqUin: targetQq });
			let nextSnapshot: NtqqStatusSnapshot = {
				config: extractRes.config,
				status: extractRes.status,
			};
			try {
				nextSnapshot = await getPi().wenyouNtqqGetStatus();
			} catch {
				// 保留 extractRes 返回的快照
			}
			if (!mountedRef.current) return;
			setSnapshot(nextSnapshot);
			if (nextSnapshot.status.ready) {
				pushExtensionToast("info", extractRes.message || `已提取 QQ ${targetQq} 解密密钥`, "司命");
				const seq = ++groupsSeqRef.current;
				setLoadingGroups(true);
				try {
					const listRes = await getPi().wenyouNtqqListGroups({ force: true });
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setAvailableGroups(listRes.groups);
					}
				} catch (err) {
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setError(stripInvokePrefix(err));
					}
				} finally {
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setLoadingGroups(false);
					}
				}
			} else {
				setError(nextSnapshot.status.missingReasons[0] ?? extractRes.message);
			}
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			extractingKeyRef.current = false;
			if (mountedRef.current) setExtractingKey(false);
		}
	};

	const status = snapshot?.status as ExtendedNtqqProbeStatus | undefined;
	const ready = status?.ready === true;
	const isOfflinePlatform = snapshot !== null && !status?.platformSupported;
	const keyMismatchForCurrent = Boolean(status?.keyMapExists && status?.keyMatchedForCurrentDb === false);
	const canQuickExtract = Boolean(status?.canExtractKey && snapshot?.config.qqUin);

	return {
		snapshot,
		bindings,
		setBindings,
		search,
		setSearch,
		manualGroupId,
		setManualGroupId,
		manualGroupName,
		setManualGroupName,
		syncLimit,
		setSyncLimit,
		forceBackfill,
		setForceBackfill,
		datePreset,
		setDatePreset,
		customSinceDate,
		setCustomSinceDate,
		digestPreview,
		loadingPreview,
		loading,
		loadingGroups,
		extractingKey,
		saving,
		error,
		resolvedSince,
		boundMap,
		filteredGroups,
		toggleGroup,
		updateRole,
		addManualGroup,
		handleSave,
		handleRefreshGroups,
		handleExtractCurrentKey,
		status,
		ready,
		isOfflinePlatform,
		keyMismatchForCurrent,
		canQuickExtract,
	};
}
export type { DateFilterPreset };
