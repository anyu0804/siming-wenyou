import {
	type CampaignNtqqGroupBinding,
	type GroupRole,
	LOCAL_ENVIRONMENT,
	type NtqqGroupSummary,
	type NtqqStatusSnapshot,
} from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { resolveWenyouWeightMode, useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { ChevronDownIcon, SlidersIcon } from "../icons";
import { Select } from "../ui/Select";
import { type ChatExport, WorldFileCard, WorldFilePicker } from "./WorldFilePicker";
import {
	bootstrapCampaignWorld,
	DATE_FILTER_OPTIONS,
	type DateFilterPreset,
	formatLocalDateYmd,
	resolveDateFilterSince,
	WENYOU_GROUP_ROLE_LABELS,
	WENYOU_SYNC_LIMIT_OPTIONS,
	type WenyouBootstrapMode,
} from "./world-bootstrap";

const SOURCES = [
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

const ROLE_OPTIONS: Array<{ value: GroupRole; label: string }> = [
	{ value: "main", label: WENYOU_GROUP_ROLE_LABELS.main },
	{ value: "cabinet", label: WENYOU_GROUP_ROLE_LABELS.cabinet },
	{ value: "dice", label: WENYOU_GROUP_ROLE_LABELS.dice },
	{ value: "diplomacy", label: WENYOU_GROUP_ROLE_LABELS.diplomacy },
	{ value: "other", label: WENYOU_GROUP_ROLE_LABELS.other },
];

const BOOTSTRAP_MODE_OPTIONS: ReadonlyArray<{
	value: WenyouBootstrapMode;
	title: string;
	desc: string;
}> = [
	{
		value: "light",
		title: "省流建档",
		desc: "滤去闲聊，交给司命整理局势与实册。",
	},
	{
		value: "heavy",
		title: "精读建档",
		desc: "保留更多细节供司命研判。长记录仍会压缩。",
	},
	{
		value: "zero_token",
		title: "仅同步建库",
		desc: "原文仅存本机，可直接查档，不调用模型。",
	},
];

function stripInvokePrefix(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

/**
 * 「新建空白文游世界」统一弹窗：
 * 世界默认完全留空（不塞任何演示模板），支持选群、按开局日期抽取与三种建档档位切换。
 */
export function CreateWorldDialog() {
	const open = useWenyouCanvasStore((s) => s.createWorldDialogOpen);
	const setOpen = useWenyouCanvasStore((s) => s.setCreateWorldDialogOpen);

	if (!open) return null;
	return <CreateWorldDialogBody onClose={() => setOpen(false)} />;
}

function CreateWorldDialogBody({ onClose }: { onClose: () => void }) {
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

	return createPortal(
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 px-4"
			role="dialog"
			aria-modal="true"
			aria-label="新建文游世界"
			onDragOver={(event) => {
				event.preventDefault();
				event.stopPropagation();
			}}
			onDrop={(event) => {
				// Keep file drops out of the composer’s window-level attachment handler.
				event.preventDefault();
				event.stopPropagation();
			}}
		>
			<div className="flex max-h-[min(94vh,800px)] w-[680px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface text-ui-15 text-ink shadow-dialog">
				<div className="flex shrink-0 items-center justify-between gap-3 px-7 pt-6">
					<h2 className="wy-title text-ui-28 font-semibold">
						{step === 2 && fromFile ? "确认导入" : "新建世界"}
					</h2>
					<span className="text-ui-13 tabular-nums text-ink-dim" aria-label={`第 ${step} 步，共 2 步`}>
						{step} / 2
					</span>
				</div>
				<div key={step} className="min-h-0 min-w-0 overflow-y-auto">
					<fieldset disabled={busy} className="min-w-0 space-y-4 px-7 py-4">
						{step === 1 ? (
							<>
								<div className="grid grid-cols-3 gap-3" role="group" aria-label="开局方式">
									{SOURCES.map(({ value, title, path }) => (
										<button
											key={value}
											type="button"
											aria-pressed={source === value}
											disabled={busy}
											onClick={() => {
												setSource(value);
												setPhoneGuide(false);
												setError(null);
											}}
											className={`flex min-h-24 flex-col items-center justify-center gap-2 rounded-xl border px-1 py-3 text-ui-18 font-medium transition-colors ${
												source === value
													? "border-accent bg-accent/5 text-accent ring-1 ring-inset ring-accent"
													: "border-border text-ink-2 hover:border-border-strong hover:bg-canvas"
											}`}
										>
											<svg
												width="30"
												height="30"
												viewBox="0 0 24 24"
												fill="none"
												stroke="currentColor"
												strokeWidth="1.55"
												strokeLinecap="round"
												strokeLinejoin="round"
												aria-hidden="true"
											>
												<path d={path} />
											</svg>
											{title}
										</button>
									))}
								</div>
								<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
									<label className="flex min-w-0 flex-1 basis-64 items-center gap-4">
										<span className="shrink-0 font-medium">世界名称</span>
										<input
											type="text"
											value={worldTitle}
											onChange={(e) => {
												setSource(source);
												setManualTitle(e.target.value);
											}}
											placeholder={fromLocal ? "留空则自动使用主群名" : "选填"}
											className="wy-field min-w-0 flex-1 text-ui-15"
										/>
									</label>
									{!empty && (
										<button
											type="button"
											aria-expanded={phoneGuide}
											aria-controls={phoneGuide ? "wy-phone-guide" : undefined}
											disabled={busy}
											onClick={() => {
												setSource(source);
												setPhoneGuide(!phoneGuide);
											}}
											className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-ui-15 font-medium text-accent hover:bg-accent/5 aria-expanded:bg-accent/5"
										>
											记录只在手机上？
											<ChevronDownIcon size={18} className={phoneGuide ? "rotate-180" : ""} />
										</button>
									)}
								</div>
								{!empty && phoneGuide && (
									<div
										id="wy-phone-guide"
										className="space-y-2 rounded-xl bg-canvas px-4 py-3 text-ui-15 text-ink-2"
									>
										<ol className="ml-5 list-decimal space-y-1.5 leading-relaxed">
											<li>手机和电脑登录同一个 QQ，连同一个 Wi-Fi。</li>
											<li>
												手机 QQ 打开「设置 → 通用 → 聊天记录管理」，找「备份/迁移到电脑」。按 QQ
												提示一次选所需的群，不用复制或转发消息。
											</li>
											<li>在电脑 QQ 搜一条手机上的旧消息。搜得到，切到「QQ 同步」选择群聊。</li>
										</ol>
										<p>电脑 QQ 搜不到旧消息时，请保留手机原记录和备份。司命目前打不开 QQ 原生备份包。</p>
										{ready && (
											<button
												type="button"
												disabled={loadingInit || loadingGroups || submitting}
												onClick={() => {
													setSource("local");
													setPhoneGuide(false);
													setError(null);
													modeTouchedRef.current = true;
													setModeTouched(true);
													setBootstrapMode("zero_token");
													handleRefreshGroups();
												}}
												className="wy-btn bg-hover"
											>
												电脑 QQ 能找到旧消息，刷新群列表
											</button>
										)}
									</div>
								)}
								{fromFile && (
									<WorldFilePicker file={chatExport} picking={pickingExport} onPick={pickChatExport} />
								)}
								{/* 主要群聊绑定区 */}
								{fromLocal && (
									<div className="space-y-2.5">
										<div className="flex items-center justify-between gap-2">
											<span className="text-ui-18 font-medium text-ink">
												主要群聊{bindings.length > 0 ? `（已选 ${bindings.length} 个）` : ""}
											</span>
											{ready && (
												<button
													type="button"
													disabled={loadingGroups}
													onClick={handleRefreshGroups}
													className="text-ui-15 text-ink-dim hover:text-ink disabled:opacity-40"
												>
													{loadingGroups ? "读取群列表…" : "刷新本机群列表"}
												</button>
											)}
										</div>

										{bindings.length > 0 && (
											<div className="rounded-xl bg-canvas">
												{bindings.map((b) => (
													<div
														key={b.groupId}
														className="flex items-center justify-between gap-2 px-3 py-2 text-ui-15"
													>
														<div className="min-w-0 flex-1">
															<span className="truncate font-medium text-ink">
																{b.groupName || b.groupId}
															</span>
															<span className="ml-2 tabular-nums text-ui-13 text-ink-dim">{b.groupId}</span>
														</div>
														<Select
															ariaLabel={`设置 ${b.groupName || b.groupId} 群角色`}
															variant="ghost"
															className="text-ui-15"
															value={b.role}
															options={ROLE_OPTIONS}
															onChange={(role) => updateRole(b.groupId, role as GroupRole)}
														/>
														<button
															type="button"
															onClick={() =>
																setBindings((prev) => prev.filter((item) => item.groupId !== b.groupId))
															}
															className="rounded px-1.5 py-0.5 text-ui-15 text-ink-faint hover:bg-hover hover:text-err"
														>
															移除
														</button>
													</div>
												))}
											</div>
										)}

										{loadingInit ? (
											<p className="py-4 text-center text-ui-15 text-ink-faint">正在读取本机群聊…</p>
										) : ready ? (
											<div className="space-y-2">
												<input
													type="text"
													value={search}
													onChange={(e) => setSearch(e.target.value)}
													placeholder="搜索群名或群号"
													className="wy-field w-full"
												/>
												<div className="max-h-40 overflow-y-auto rounded-xl bg-canvas/60">
													{loadingGroups ? (
														<p className="py-5 text-center text-ui-15 text-ink-faint">正在读取群列表…</p>
													) : filteredGroups.length === 0 ? (
														<p className="py-5 text-center text-ui-15 text-ink-faint">
															未匹配到群，可在下方直接输入群号
														</p>
													) : (
														filteredGroups.slice(0, 80).map((g) => {
															const checked = boundMap.has(g.groupId);
															return (
																<label
																	key={g.groupId}
																	className="flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-ui-15 hover:bg-hover/60"
																>
																	<span className="flex min-w-0 items-center gap-2">
																		<input
																			type="checkbox"
																			checked={checked}
																			onChange={() => toggleGroup(g)}
																			className="accent-accent"
																		/>
																		<span className="truncate text-ink">{g.groupName}</span>
																	</span>
																	<span className="shrink-0 tabular-nums text-ui-13 text-ink-dim">
																		{g.groupId}
																	</span>
																</label>
															);
														})
													)}
												</div>
											</div>
										) : isOfflinePlatform ? (
											<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-canvas px-3.5 py-2.5 text-ui-15">
												<span className="min-w-0 flex-1 text-ink-dim">
													当前系统暂不支持一键直采本机 QQ。请导入 .txt、.json 或 .jsonl。
												</span>
												<button
													type="button"
													onClick={() => {
														onClose();
														useUiPreferencesStore.getState().openOnboarding(2);
													}}
													className="wy-btn shrink-0"
												>
													手动导入密钥
												</button>
											</div>
										) : (
											<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-canvas px-3.5 py-2.5 text-ui-15">
												<span className="min-w-0 flex-1 text-ink-dim">本机 QQ 只读抓取未就绪。</span>
												<button
													type="button"
													onClick={() => {
														onClose();
														useUiPreferencesStore.getState().openOnboarding(2);
													}}
													className="wy-btn shrink-0"
												>
													去配置 QQ 号与密钥
												</button>
											</div>
										)}

										<details className="text-ui-15 text-ink-2">
											<summary className="cursor-pointer py-1 text-ink-dim hover:text-ink">
												手动登记群号
											</summary>
											<div className="flex items-center gap-2">
												<input
													type="text"
													value={manualGroupId}
													onChange={(e) => setManualGroupId(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter") handleAddManual();
													}}
													placeholder="输入 QQ 群号（如 100000001）"
													className="wy-field min-w-0 flex-1 tabular-nums"
												/>
												<input
													type="text"
													value={manualGroupName}
													onChange={(e) => setManualGroupName(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter") handleAddManual();
													}}
													placeholder="群备注名（可选）"
													className="wy-field min-w-0 flex-1"
												/>
												<button type="button" onClick={handleAddManual} className="wy-btn shrink-0">
													添加
												</button>
											</div>
										</details>
									</div>
								)}
							</>
						) : (
							<>
								{fromFile && chatExport ? (
									<WorldFileCard file={chatExport} title={worldTitle.trim()} />
								) : (
									<div className="rounded-xl bg-canvas px-4 py-3">
										<h3 className="wy-title break-words text-ui-18 font-semibold">
											{worldTitle.trim() || "新世界"}
										</h3>
										{fromLocal && (
											<p className="mt-1 break-words text-ink-2">
												{bindings
													.map((b) => `${WENYOU_GROUP_ROLE_LABELS[b.role]} · ${b.groupName || b.groupId}`)
													.join("　")}
											</p>
										)}
									</div>
								)}
								{fromLocal && (
									<>
										{/* 建档模式选择（单行三选，严格单层轻边框） */}
										<div className="space-y-2">
											<div className="flex items-baseline justify-between gap-3">
												<span className="text-ui-18 font-medium text-ink">建档模式</span>
												<span className="text-ui-15 text-ink-2">
													{bootstrapMode === "zero_token" ? "仅本机" : "调用模型"}
												</span>
											</div>
											<div
												role="radiogroup"
												aria-label="建档模式"
												className="grid grid-cols-1 gap-2 sm:grid-cols-3"
											>
												{BOOTSTRAP_MODE_OPTIONS.map((opt) => {
													const active = bootstrapMode === opt.value;
													return (
														<button
															key={opt.value}
															type="button"
															role="radio"
															title={opt.desc}
															aria-checked={active}
															onClick={() => {
																setBootstrapMode(opt.value);
																setModeTouched(true);
																modeTouchedRef.current = true;
															}}
															className={`rounded-xl px-3 py-3 text-center transition-colors ${
																active
																	? "bg-accent/8 text-accent ring-1 ring-inset ring-accent/25"
																	: "bg-canvas/70 text-ink-2 hover:bg-hover hover:text-ink"
															}`}
														>
															<span className="text-ui-15 font-medium">{opt.title}</span>
														</button>
													);
												})}
											</div>
										</div>
										{!split && (
											<div className="space-y-1.5 pt-1">
												<div className="flex flex-wrap items-center justify-between gap-2 text-ui-15">
													<span className="font-medium text-ink-2">抽取起始日期</span>
													{resolvedSince && (
														<span className="tabular-nums text-ink-dim">
															仅拉取 {resolvedSince} 及之后消息
														</span>
													)}
												</div>
												<div className="flex flex-wrap items-center gap-1.5">
													{DATE_FILTER_OPTIONS.map((opt) => {
														const active = datePreset === opt.value;
														return (
															<button
																key={opt.value}
																type="button"
																aria-pressed={active}
																onClick={() => setDatePreset(opt.value)}
																className={`wy-btn ${
																	active ? "bg-hover font-medium text-accent" : "text-ink-dim"
																}`}
															>
																{opt.label}
															</button>
														);
													})}
													{datePreset === "custom" && (
														<input
															type="date"
															aria-label="自选开局日期"
															value={customSinceDate}
															onChange={(e) => setCustomSinceDate(e.target.value)}
															className="wy-field tabular-nums"
														/>
													)}
												</div>
											</div>
										)}
										{ready && (
											<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-ui-15 text-ink-dim">
												<span>每群首次同步最多 20,000 条，不代表完整历史</span>
												<Select
													ariaLabel="首轮每群拉取历史条数"
													variant="ghost"
													className="text-ui-15"
													value={String(syncLimit)}
													options={WENYOU_SYNC_LIMIT_OPTIONS.map(({ value, label }) => ({
														value: String(value),
														label: value === 20000 ? "20,000 条" : label,
													}))}
													onChange={(limit) => setSyncLimit(Number(limit))}
												/>
											</div>
										)}
									</>
								)}
								<details open={split || Boolean(customParentDir) || undefined}>
									<summary className="flex w-fit cursor-pointer items-center gap-2 py-1 font-medium text-ink-2 hover:text-accent">
										<SlidersIcon size={17} /> 高级设置
									</summary>
									<div className="space-y-3 pt-1">
										<div className="flex items-center justify-between gap-2 text-ui-15 text-ink-faint">
											<span className="min-w-0 truncate" title={targetLocation}>
												存放目录：{targetLocation || "默认本地世界目录"}
											</span>
											<div className="flex shrink-0 items-center gap-2">
												{customParentDir && (
													<button
														type="button"
														onClick={() => setCustomParentDir(null)}
														className="text-ink-dim hover:text-ink"
													>
														恢复默认
													</button>
												)}
												<button type="button" onClick={() => void handlePickParentDir()} className="wy-btn">
													更改位置
												</button>
											</div>
										</div>
										{!empty && (
											<div className="space-y-2 text-ui-15">
												<button
													type="button"
													aria-pressed={splitScenario}
													disabled={submitting}
													onClick={() => setSplitScenario(!splitScenario)}
													className={"wy-btn " + (splitScenario ? "text-accent bg-hover" : "")}
												>
													同一个群开过多个剧本
												</button>
												{splitScenario && (
													<div className="space-y-2">
														<p className="text-ink-dim">
															按开本、结本消息划定剧本范围。只整理带【剧本名】标签或你指定的发言，其他原文仍可搜索。
														</p>
														<label className="block">
															剧本名
															<input
																className="wy-field ml-2"
																value={scenarioLabel}
																onChange={(event) => setScenarioLabel(event.target.value)}
															/>
														</label>
														<label className="block">
															开本消息出处编号
															<input
																className="wy-field ml-2"
																value={scenarioOpen}
																onChange={(event) => setScenarioOpen(event.target.value)}
															/>
														</label>
														<label className="block">
															结本消息出处编号（可不填）
															<input
																className="wy-field ml-2"
																value={scenarioClose}
																onChange={(event) => setScenarioClose(event.target.value)}
															/>
														</label>
														<label className="block">
															确认属于本剧本的其他出处（每行一个）
															<textarea
																className="wy-field mt-1 block w-full"
																rows={2}
																value={scenarioAssigned}
																onChange={(event) => setScenarioAssigned(event.target.value)}
															/>
														</label>
													</div>
												)}
											</div>
										)}
									</div>
								</details>
							</>
						)}
					</fieldset>
				</div>
				{visibleError && (
					<p role="alert" className="shrink-0 px-6 pb-3 text-ui-15 text-err">
						{visibleError}
					</p>
				)}
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-7 py-4">
					<div className="flex items-center gap-2">
						<button type="button" disabled={busy} onClick={onClose} className="wy-btn">
							取消
						</button>
						{step === 1 && fromLocal && effectiveGroupCount > 0 && (
							<span className="text-ui-13 tabular-nums text-ink-dim">已选 {effectiveGroupCount} 个群</span>
						)}
					</div>
					<div className="flex items-center gap-2">
						{step === 2 && (
							<button
								type="button"
								disabled={busy}
								onClick={() => {
									setStep(1);
									setError(null);
								}}
								className="wy-btn"
							>
								上一步
							</button>
						)}
						<button
							type="button"
							disabled={busy || (fromFile && !chatExport)}
							onClick={() => (step === 1 ? next() : void handleSubmit())}
							className="wy-primary min-h-10 min-w-28 text-ui-15"
						>
							{step === 1 ? "下一步" : submitLabel}
						</button>
					</div>
				</div>
			</div>
		</div>,
		document.body,
	);
}
