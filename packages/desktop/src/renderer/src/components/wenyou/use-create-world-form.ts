import {
	type CampaignNtqqGroupBinding,
	type GroupRole,
	LOCAL_ENVIRONMENT,
	type NtqqGroupSummary,
	type NtqqStatusSnapshot,
} from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { resolveWenyouWeightMode, useLocalSettingsStore } from "../../stores/settings";
import type { ChatExport } from "./WorldFilePicker";
import {
	bootstrapCampaignWorld,
	type DateFilterPreset,
	formatLocalDateYmd,
	resolveDateFilterSince,
	type WenyouBootstrapMode,
} from "./world-bootstrap";
export const SOURCES = [
	{
		value: "local",
		title: "QQ 同步",
		path: "M14 16H9l-5 3v-4a4 4 0 0 1-2-3.5v-5A3.5 3.5 0 0 1 5.5 3h9A3.5 3.5 0 0 1 18 6.5v5a4.5 4.5 0 0 1-4 4.5ZM6 8h8M6 11h5M21 9a3 3 0 0 1 1 2.3V16a3 3 0 0 1-2 2.8V22l-4.5-3H11",
	},
	{
		value: "file",
		title: "导入文件",
		path: "M3 8h18v9.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5V6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5M12 11v6m-3-3 3 3 3-3",
	},
	{
		value: "empty",
		title: "空白",
		path: "M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7l-5-5ZM14 2v5h5M9 14h6m-3-3v6",
	},
] as const;

function stripInvokePrefix(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

export function useCreateWorldForm(onClose: () => void) {
	const modelPrefs = useLocalSettingsStore((s) => s.modelPrefs);
	const defaultWeightMode = resolveWenyouWeightMode(modelPrefs);

	const [manualTitle, setManualTitle] = useState<string | null>(null);
	const [defaultWorldsDir, setDefaultWorldsDir] = useState("");
	const [customParentDir, setCustomParentDir] = useState<string | null>(null);

	const [step, setStep] = useState<1 | 2>(1);
	const [selectedSource, setSource] = useState<(typeof SOURCES)[number]["value"] | null>(null);
	const [phoneGuide, setPhoneGuide] = useState(false);
	const [splitScenario, setSplitScenario] = useState(false);
	const [scenarioLabel, setScenarioLabel] = useState("");
	const [scenarioOpen, setScenarioOpen] = useState("");
	const [scenarioClose, setScenarioClose] = useState("");
	const [scenarioAssigned, setScenarioAssigned] = useState("");
	const [chatExport, setChatExport] = useState<ChatExport | null>(null);
	const [pickingExport, setPickingExport] = useState(false);
	const [snapshot, setSnapshot] = useState<NtqqStatusSnapshot | null>(null);
	const [availableGroups, setAvailableGroups] = useState<NtqqGroupSummary[]>([]);
	const [bindings, setBindings] = useState<CampaignNtqqGroupBinding[]>([]);
	const [search, setSearch] = useState("");
	const [manualGroupId, setManualGroupId] = useState("");
	const [manualGroupName, setManualGroupName] = useState("");
	const [syncLimit, setSyncLimit] = useState<number>(500);
	const [datePreset, setDatePreset] = useState<DateFilterPreset>("all");
	const [customSinceDate, setCustomSinceDate] = useState<string>(() => formatLocalDateYmd(new Date()));
	const [bootstrapMode, setBootstrapMode] = useState<WenyouBootstrapMode>(() => defaultWeightMode);
	const [modeTouched, setModeTouched] = useState(false);

	const [loadingInit, setLoadingInit] = useState(true);
	const [loadingGroups, setLoadingGroups] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [groupError, setGroupError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	const modeTouchedRef = useRef(false);
	const groupsSeqRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!modeTouched) {
			setBootstrapMode(defaultWeightMode);
		}
	}, [defaultWeightMode, modeTouched]);

	const loadInitial = useCallback(async () => {
		const seq = ++groupsSeqRef.current;
		setLoadingInit(true);
		setError(null);
		try {
			const shouldReadPrefs = useLocalSettingsStore.getState().modelPrefs === null;
			const readColdModelPrefs = async () => {
				if (!shouldReadPrefs) return null;
				try {
					const execApi = getExecutionApi(LOCAL_ENVIRONMENT);
					if (typeof execApi.getModelPrefs !== "function") return null;
					return await execApi.getModelPrefs().catch(() => null);
				} catch {
					return null;
				}
			};

			const [dir, st, coldPrefs] = await Promise.all([
				getPi()
					.wenyouGetDefaultWorldsDir()
					.catch(() => ""),
				getPi()
					.wenyouNtqqGetStatus()
					.catch(() => null),
				readColdModelPrefs(),
			]);
			if (!mountedRef.current || seq !== groupsSeqRef.current) return;
			setDefaultWorldsDir(dir);
			setSnapshot(st);
			if (coldPrefs) {
				if (useLocalSettingsStore.getState().modelPrefs === null) {
					useLocalSettingsStore.setState({ modelPrefs: coldPrefs });
				}
				if (!modeTouchedRef.current) {
					setBootstrapMode(resolveWenyouWeightMode(coldPrefs));
				}
			}
			if (st?.status.ready) {
				setLoadingGroups(true);
				try {
					const res = await getPi().wenyouNtqqListGroups({});
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setAvailableGroups(res.groups);
					}
				} catch (err) {
					if (mountedRef.current && seq === groupsSeqRef.current) {
						setGroupError(stripInvokePrefix(err));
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
				setLoadingInit(false);
			}
		}
	}, []);

	useEffect(() => {
		void loadInitial();
	}, [loadInitial]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented && !submitting && !pickingExport) onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, submitting, pickingExport]);

	const boundMap = useMemo(() => new Map(bindings.map((b) => [b.groupId, b])), [bindings]);

	const filteredGroups = useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return availableGroups;
		return availableGroups.filter((g) => g.groupId.includes(q) || g.groupName.toLowerCase().includes(q));
	}, [availableGroups, search]);

	const resolvedSince = useMemo(
		() => resolveDateFilterSince(datePreset, customSinceDate),
		[datePreset, customSinceDate],
	);

	const mainGroup = bindings.find((binding) => binding.role === "main") ?? bindings[0];
	const groupName = mainGroup?.groupName?.trim() ?? "";
	const ready = snapshot?.status.ready === true;
	// 尚未确认 QQ 就绪时也能立即导入。只有用户尚未操作时才跟随就绪状态。
	const source = selectedSource ?? (ready ? "local" : "file");
	const worldTitle = manualTitle ?? (source === "local" && !/^\d+$/.test(groupName) ? groupName : "");

	const toggleGroup = (group: NtqqGroupSummary) => {
		setBindings((prev) => {
			if (prev.some((b) => b.groupId === group.groupId)) {
				return prev.filter((b) => b.groupId !== group.groupId);
			}
			const isFirst = prev.length === 0;
			return [
				...prev,
				{
					groupId: group.groupId,
					groupName: group.groupName,
					role: isFirst ? "main" : "other",
				},
			];
		});
	};

	const updateRole = (groupId: string, role: GroupRole) => {
		setBindings((prev) => prev.map((b) => (b.groupId === groupId ? { ...b, role } : b)));
	};

	const handleAddManual = () => {
		const gid = manualGroupId.trim();
		if (!/^\d{5,15}$/.test(gid)) {
			setError("请输入 5～15 位纯数字 QQ 群号");
			return;
		}
		setError(null);
		const name = manualGroupName.trim() || gid;
		setBindings((prev) => {
			if (prev.some((b) => b.groupId === gid)) return prev;
			const isFirst = prev.length === 0;
			return [
				...prev,
				{
					groupId: gid,
					groupName: name,
					role: isFirst ? "main" : "other",
				},
			];
		});
		setManualGroupId("");
		setManualGroupName("");
	};

	const handlePickParentDir = async () => {
		try {
			const picked = await getPi().pickDirectory();
			if (mountedRef.current && picked) setCustomParentDir(picked);
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		}
	};

	const handleRefreshGroups = () => {
		setGroupError(null);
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
					setGroupError(stripInvokePrefix(err));
				}
			})
			.finally(() => {
				if (mountedRef.current && seq === groupsSeqRef.current) {
					setLoadingGroups(false);
				}
			});
	};

	const pickChatExport = async (files?: File[]) => {
		if (submitting || pickingExport) return;
		setSource("file");
		setPickingExport(true);
		setError(null);
		try {
			const selected = files
				? await getPi().wenyouPickChatExport({ files })
				: await getPi().wenyouPickChatExport();
			if (selected && mountedRef.current) setChatExport(selected);
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			if (mountedRef.current) setPickingExport(false);
		}
	};

	const isOfflinePlatform = snapshot !== null && !snapshot.status.platformSupported;
	const targetLocation = customParentDir ?? defaultWorldsDir;
	const fromFile = source === "file";
	const fromLocal = source === "local";
	const empty = source === "empty";
	const effectiveGroupCount =
		bindings.length +
		(/^\d{5,15}$/.test(manualGroupId.trim()) && !boundMap.has(manualGroupId.trim()) ? 1 : 0);
	const split = !empty && splitScenario;
	const busy = submitting || pickingExport;
	const visibleError = error ?? (fromLocal && step === 1 ? groupError : null);

	const next = () => {
		if (busy || (fromFile && !chatExport)) return;
		if (fromLocal) {
			if (manualGroupId.trim()) {
				if (!/^\d{5,15}$/.test(manualGroupId.trim())) {
					setError("请输入 5～15 位纯数字 QQ 群号");
					return;
				}
				handleAddManual();
			}
			if (!effectiveGroupCount) {
				setError("请至少选一个群，或改选「空白」。");
				return;
			}
		}
		setError(null);
		setStep(2);
	};

	const handleSubmit = async () => {
		if (busy || step !== 2 || (fromFile && !chatExport)) return;
		if (split && (!scenarioLabel.trim() || !scenarioOpen.trim())) {
			setError("同群多剧本需要指定剧本名和开本消息出处编号");
			return;
		}
		if (fromLocal && !split && datePreset === "custom" && !resolvedSince) {
			setError("请填写开局日期。");
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			await bootstrapCampaignWorld({
				parentDir: customParentDir ?? undefined,
				worldTitle: worldTitle.trim() || undefined,
				bindings: fromLocal ? bindings : [],
				...(fromFile && chatExport ? { chatExportId: chatExport.id } : {}),
				...(split
					? {
							scenarioScope: {
								label: scenarioLabel.trim(),
								openingSourceId: scenarioOpen.trim(),
								...(scenarioClose.trim() ? { closingSourceId: scenarioClose.trim() } : {}),
								assignedSourceIds: scenarioAssigned.split(/[\s,，]+/).filter(Boolean),
							},
						}
					: {}),
				ntqqReady: fromLocal && ready,
				syncLimit,
				...(fromLocal && !split && resolvedSince ? { since: resolvedSince } : {}),
				bootstrapMode: fromLocal ? bootstrapMode : "zero_token",
			});
			if (mountedRef.current) onClose();
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			if (mountedRef.current) setSubmitting(false);
		}
	};

	const submitLabel = submitting
		? "正在建档…"
		: empty
			? "创建空白世界"
			: fromFile
				? "创建并导入文件"
				: bootstrapMode === "zero_token"
					? "创建并本地同步"
					: bootstrapMode === "heavy"
						? "创建并精读建档"
						: "创建并省流建档";

	return {
		onClose,
		setManualTitle,
		customParentDir,
		setCustomParentDir,
		step,
		setStep,
		setSource,
		phoneGuide,
		setPhoneGuide,
		splitScenario,
		setSplitScenario,
		scenarioLabel,
		setScenarioLabel,
		scenarioOpen,
		setScenarioOpen,
		scenarioClose,
		setScenarioClose,
		scenarioAssigned,
		setScenarioAssigned,
		chatExport,
		pickingExport,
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
		datePreset,
		setDatePreset,
		customSinceDate,
		setCustomSinceDate,
		bootstrapMode,
		setBootstrapMode,
		setModeTouched,
		loadingInit,
		loadingGroups,
		submitting,
		setError,
		modeTouchedRef,
		boundMap,
		filteredGroups,
		resolvedSince,
		ready,
		source,
		worldTitle,
		toggleGroup,
		updateRole,
		handleAddManual,
		handlePickParentDir,
		handleRefreshGroups,
		pickChatExport,
		isOfflinePlatform,
		targetLocation,
		fromFile,
		fromLocal,
		empty,
		effectiveGroupCount,
		split,
		busy,
		visibleError,
		next,
		handleSubmit,
		submitLabel,
	};
}
export type CreateWorldForm = ReturnType<typeof useCreateWorldForm>;
