import {
	type CampaignNtqqGroupBinding,
	type GroupRole,
	LOCAL_ENVIRONMENT,
	type NtqqGroupSummary,
	type NtqqStatusSnapshot,
} from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Select } from "../ui/Select";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { resolveWenyouWeightMode, useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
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

	const [worldTitle, setWorldTitle] = useState("");
	const [titleTouched, setTitleTouched] = useState(false);
	const [defaultWorldsDir, setDefaultWorldsDir] = useState("");
	const [customParentDir, setCustomParentDir] = useState<string | null>(null);

	const [step, setStep] = useState<1 | 2>(1);
	const [source, setSource] = useState<"local" | "file" | "empty">("local");
	const [phoneGuide, setPhoneGuide] = useState(false);
	const [splitScenario, setSplitScenario] = useState(false);
	const [scenarioLabel, setScenarioLabel] = useState("");
	const [scenarioOpen, setScenarioOpen] = useState("");
	const [scenarioClose, setScenarioClose] = useState("");
	const [scenarioAssigned, setScenarioAssigned] = useState("");
	const [chatExport, setChatExport] = useState<{ id: string; name: string; preview: string } | null>(null);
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

	const maybeAutofillTitle = (candidateName: string) => {
		const clean = candidateName.trim();
		if (!titleTouched && !worldTitle.trim() && clean && !/^\d+$/.test(clean)) {
			setWorldTitle(clean);
		}
	};

	const toggleGroup = (group: NtqqGroupSummary) => {
		const exists = bindings.some((b) => b.groupId === group.groupId);
		if (!exists && bindings.length === 0) {
			maybeAutofillTitle(group.groupName);
		}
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
		const exists = bindings.some((b) => b.groupId === gid);
		if (!exists && bindings.length === 0 && manualGroupName.trim()) {
			maybeAutofillTitle(manualGroupName);
		}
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

	const pickChatExport = async () => {
		setPickingExport(true);
		setError(null);
		try {
			const selected = await getPi().wenyouPickChatExport();
			if (selected && mountedRef.current) setChatExport(selected);
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			if (mountedRef.current) setPickingExport(false);
		}
	};

	const ready = snapshot?.status.ready === true;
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
				setError("请至少选一个群，或改选「空白开局」。");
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
		>
			<div className="flex max-h-[min(90vh,760px)] w-[620px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface text-ink shadow-dialog">
				<div className="fade-rule flex shrink-0 items-center justify-between gap-3 px-6 py-4">
					<h2 className="wy-title text-ui-18 font-semibold">新建世界</h2>
					<ol className="flex items-center gap-3 text-ui-12 text-ink-dim">
						{(["开局来源", "建档设置"] as const).map((label, index) => (
							<li
								key={label}
								aria-current={step === index + 1 ? "step" : undefined}
								className="aria-[current=step]:font-medium aria-[current=step]:text-accent"
							>
								<span className="mr-1.5 tabular-nums">0{index + 1}</span>
								{label}
							</li>
						))}
					</ol>
				</div>
				<fieldset
					key={step}
					disabled={busy}
					className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-6 py-5"
				>
					{step === 1 ? (
						<>
							{/* 世界名称与存放位置 */}
							<div className="space-y-2">
								<label className="block space-y-1">
									<span className="text-ui-12 font-medium text-ink">世界名称（可选）</span>
									<input
										type="text"
										value={worldTitle}
										onChange={(e) => {
											setWorldTitle(e.target.value);
											setTitleTouched(true);
										}}
										placeholder="留空则自动使用主群名"
										className="wy-field w-full text-ui-13"
									/>
								</label>
							</div>
							<div className="space-y-2">
								<p className="text-ui-12 font-medium">开局方式</p>
								<div className="flex flex-wrap gap-2" role="group" aria-label="群聊来源">
									{(
										[
											["local", "从本机 QQ 同步"],
											["file", "选择已导出的文件"],
											["empty", "空白开局"],
										] as const
									).map(([value, label]) => (
										<button
											key={value}
											type="button"
											aria-pressed={source === value}
											disabled={submitting || pickingExport}
											onClick={() => {
												setSource(value);
												if (!titleTouched)
													setWorldTitle(value === "local" ? bindings[0]?.groupName || "" : "");
												setPhoneGuide(false);
												setError(null);
											}}
											className={`wy-btn ${source === value ? "bg-hover font-medium text-accent" : ""}`}
										>
											{label}
										</button>
									))}
								</div>
								{source === "local" && (
									<button
										type="button"
										aria-expanded={phoneGuide}
										disabled={submitting || pickingExport}
										onClick={() => {
											setPhoneGuide(!phoneGuide);
											setSource("local");
											setError(null);
										}}
										className="text-ui-11 text-ink-dim hover:text-ink"
									>
										记录只在手机上？
									</button>
								)}
								{phoneGuide && (
									<div className="space-y-2 text-ui-12 text-ink-dim">
										<ol className="ml-5 list-decimal space-y-1.5 leading-relaxed">
											<li>手机和电脑登录同一个 QQ，连同一个 Wi-Fi。</li>
											<li>
												手机 QQ 打开「设置 → 通用 → 聊天记录管理」，找「备份/迁移到电脑」。按 QQ
												提示一次选所需的群，不用复制或转发消息。
											</li>
											<li>在电脑 QQ 搜一条手机上的旧消息。搜得到，刷新下面的群列表，再一次勾选多个群。</li>
										</ol>
										<p>电脑 QQ 搜不到旧消息时，请保留手机原记录和备份。司命目前打不开 QQ 原生备份包。</p>
										<button
											type="button"
											disabled={!ready || loadingInit || loadingGroups || submitting}
											onClick={() => {
												modeTouchedRef.current = true;
												setModeTouched(true);
												setBootstrapMode("zero_token");
												handleRefreshGroups();
											}}
											className="wy-btn bg-hover"
										>
											电脑 QQ 能找到旧消息，刷新群列表
										</button>
									</div>
								)}
							</div>
							{source === "file" && (
								<div className="space-y-2 text-ui-12">
									<p className="text-ink-dim">
										可一次多选 .txt / .json / .jsonl 文件，每个不超过 64
										MB。确认后整批导入，记录留在本机，不调用模型。
									</p>
									<button
										type="button"
										disabled={pickingExport || submitting}
										onClick={() => void pickChatExport()}
										className="wy-btn bg-hover"
									>
										{pickingExport ? "正在读取…" : chatExport ? "更换文件" : "选择聊天记录文件"}
									</button>
									{chatExport && (
										<div>
											<p className="font-medium">预览：{chatExport.name}</p>
											<pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-canvas p-3 font-sans text-ui-12 leading-relaxed">
												{chatExport.preview}
											</pre>
										</div>
									)}
								</div>
							)}
							{/* 主要群聊绑定区 */}
							{source === "local" && (
								<div className="space-y-2.5">
									<div className="flex items-center justify-between gap-2">
										<span className="text-ui-12 font-medium text-ink">
											主要群聊{bindings.length > 0 ? `（已选 ${bindings.length} 个）` : ""}
										</span>
										{ready && (
											<button
												type="button"
												disabled={loadingGroups}
												onClick={handleRefreshGroups}
												className="text-ui-11 text-ink-dim hover:text-ink disabled:opacity-40"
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
													className="flex items-center justify-between gap-2 px-3 py-2 text-ui-12"
												>
													<div className="min-w-0 flex-1">
														<span className="truncate font-medium text-ink">{b.groupName || b.groupId}</span>
														<span className="ml-2 tabular-nums text-ui-11 text-ink-faint">{b.groupId}</span>
													</div>
													<Select
														ariaLabel={`设置 ${b.groupName || b.groupId} 群角色`}
														variant="ghost"
														value={b.role}
														options={ROLE_OPTIONS}
														onChange={(role) => updateRole(b.groupId, role as GroupRole)}
													/>
													<button
														type="button"
														onClick={() =>
															setBindings((prev) => prev.filter((item) => item.groupId !== b.groupId))
														}
														className="rounded px-1.5 py-0.5 text-ui-11 text-ink-faint hover:bg-hover hover:text-err"
													>
														移除
													</button>
												</div>
											))}
										</div>
									)}

									{loadingInit ? (
										<p className="py-4 text-center text-ui-12 text-ink-faint">正在读取本机群聊…</p>
									) : ready ? (
										<div className="space-y-2">
											<input
												type="text"
												value={search}
												onChange={(e) => setSearch(e.target.value)}
												placeholder="搜索本机 QQ 群名或群号，勾选主群 / 内阁群 / 骰子群…"
												className="wy-field w-full"
											/>
											<div className="max-h-40 overflow-y-auto rounded-xl bg-canvas/60">
												{loadingGroups ? (
													<p className="py-5 text-center text-ui-12 text-ink-faint">正在读取群列表…</p>
												) : filteredGroups.length === 0 ? (
													<p className="py-5 text-center text-ui-12 text-ink-faint">
														未匹配到群，可在下方直接输入群号
													</p>
												) : (
													filteredGroups.slice(0, 80).map((g) => {
														const checked = boundMap.has(g.groupId);
														return (
															<label
																key={g.groupId}
																className="flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-ui-12 hover:bg-hover/60"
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
																<span className="shrink-0 tabular-nums text-ui-11 text-ink-faint">
																	{g.groupId}
																</span>
															</label>
														);
													})
												)}
											</div>
										</div>
									) : isOfflinePlatform ? (
										<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-canvas px-3.5 py-2.5 text-ui-12">
											<span className="min-w-0 flex-1 text-ink-dim">
												当前系统暂不支持一键直采本机 QQ。可切换至「选择已导出的文件」导入 .txt 或 .json
												聊天记录。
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
										<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-canvas px-3.5 py-2.5 text-ui-12">
											<span className="min-w-0 flex-1 text-ink-dim">
												本机 QQ 只读抓取未就绪。可先登记群号，或导入已导出的记录。
											</span>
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

									<details className="text-ui-12 text-ink-2">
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
							{empty && (
								<p className="rounded-xl bg-canvas p-4 text-ui-12 leading-relaxed text-ink-dim">
									只建空白档案。后续可随时绑群、录入设定或导入地图。
								</p>
							)}
						</>
					) : (
						<>
							<div className="rounded-xl bg-canvas px-4 py-3 text-ui-12">
								<h3 className="wy-title break-words text-ui-16 font-semibold">
									{worldTitle.trim() || "新世界"}
								</h3>
								<p className="mt-1 break-words text-ink-dim">
									{fromLocal
										? bindings
												.map((b) => `${WENYOU_GROUP_ROLE_LABELS[b.role]} · ${b.groupName || b.groupId}`)
												.join("　")
										: fromFile
											? chatExport?.name
											: "空白开局"}
								</p>
							</div>
							{fromLocal ? (
								<>
									{/* 建档模式选择（单行三选，严格单层轻边框） */}
									<div className="space-y-2">
										<span className="text-ui-12 font-medium text-ink">建档模式</span>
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
														aria-checked={active}
														onClick={() => {
															setBootstrapMode(opt.value);
															setModeTouched(true);
															modeTouchedRef.current = true;
														}}
														className={`flex flex-col rounded-xl px-3 py-3 text-left transition-colors ${
															active
																? "bg-accent/8 text-accent ring-1 ring-inset ring-accent/25"
																: "bg-canvas/70 text-ink-2 hover:bg-hover hover:text-ink"
														}`}
													>
														<span className="text-ui-13 font-medium">{opt.title}</span>
														<span className="mt-1 text-ui-11 leading-snug text-ink-dim">{opt.desc}</span>
													</button>
												);
											})}
										</div>
									</div>
									{!split && (
										<div className="space-y-1.5 pt-1">
											<div className="flex flex-wrap items-center justify-between gap-2 text-ui-11">
												<span className="font-medium text-ink-2">抽取起始日期</span>
												{resolvedSince && (
													<span className="tabular-nums text-ink-dim">仅拉取 {resolvedSince} 及之后消息</span>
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
										<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-ui-11 text-ink-dim">
											<span>每群首次同步最多 20,000 条，不代表完整历史</span>
											<Select
												ariaLabel="首轮每群拉取历史条数"
												variant="ghost"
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
							) : (
								<p className="text-ui-12 text-ink-dim">
									{empty ? "不导入群聊，不调用模型。" : "整批导入本地档案，可直接核查原话，不调用模型。"}
								</p>
							)}
							<details className="text-ui-12" open={split || Boolean(customParentDir) || undefined}>
								<summary className="cursor-pointer py-1.5 font-medium text-ink-2">
									高级设置 · 存放位置{!empty && "与同群多剧本"}
								</summary>
								<div className="space-y-3 pt-1">
									<div className="flex items-center justify-between gap-2 text-ui-11 text-ink-faint">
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
										<div className="space-y-2 text-ui-12">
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
				{error && (
					<p role="alert" className="shrink-0 px-6 pb-3 text-ui-12 text-err">
						{error}
					</p>
				)}
				<div className="flex shrink-0 items-center justify-between gap-2 bg-canvas/60 px-6 py-3">
					<div className="flex items-center gap-2">
						<button type="button" disabled={busy} onClick={onClose} className="wy-btn">
							取消
						</button>
						{step === 1 && fromLocal && effectiveGroupCount > 0 && (
							<span className="text-ui-11 tabular-nums text-ink-faint">已选 {effectiveGroupCount} 个群</span>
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
							className="wy-primary"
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
