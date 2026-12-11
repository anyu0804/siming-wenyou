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
		title: "轻量省流（推荐）",
		desc: "过滤水群提纯精华，1～2 轮快启（约 1.5万～2.8万 Token，DS V4.1f 晚间约 3 分钱）",
	},
	{
		value: "heavy",
		title: "重量全开",
		desc: "适合短时间段精读。长记录会压缩，不会把所有原文交给模型。",
	},
	{
		value: "zero_token",
		title: "仅同步建库（0 Token）",
		desc: "不调大模型，同步群聊后直接用右侧「搜索」查原文、画沙盘",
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

	const [source, setSource] = useState<"local" | "file">("local");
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
				getPi().wenyouGetDefaultWorldsDir().catch(() => ""),
				getPi().wenyouNtqqGetStatus().catch(() => null),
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
			if (event.key === "Escape" && !submitting) onClose();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onClose, submitting]);

	const boundMap = useMemo(() => new Map(bindings.map((b) => [b.groupId, b])), [bindings]);

	const filteredGroups = useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return availableGroups;
		return availableGroups.filter(
			(g) => g.groupId.includes(q) || g.groupName.toLowerCase().includes(q),
		);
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

	const handleSubmit = async (modeOverride?: WenyouBootstrapMode) => {
		const chosenExport = source === "file" ? chatExport : null;
		if (source === "file" && !chosenExport) return;
		const activeMode = chosenExport ? "zero_token" : (modeOverride ?? bootstrapMode);
		if (splitScenario && (!scenarioLabel.trim() || !scenarioOpen.trim())) {
			setError("同群多剧本需要指定剧本名和开本消息出处编号");
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			// 若用户在手动群号框里输入了有效群号却忘了点「添加」，顺手并入绑定列表，减少操作折返
			let finalBindings = bindings;
			const pendingGid = manualGroupId.trim();
			if (/^\d{5,15}$/.test(pendingGid) && !bindings.some((b) => b.groupId === pendingGid)) {
				finalBindings = [
					...bindings,
					{
						groupId: pendingGid,
						groupName: manualGroupName.trim() || pendingGid,
						role: bindings.length === 0 ? "main" : "other",
					},
				];
			}

			await bootstrapCampaignWorld({
				parentDir: customParentDir ?? undefined,
				worldTitle: worldTitle.trim() || undefined,
				bindings: chosenExport ? [] : finalBindings,
				...(chosenExport ? { chatExportId: chosenExport.id } : {}),
				...(splitScenario ? { scenarioScope: {
					label: scenarioLabel.trim(),
					openingSourceId: scenarioOpen.trim(),
					...(scenarioClose.trim() ? { closingSourceId: scenarioClose.trim() } : {}),
					assignedSourceIds: scenarioAssigned.split(/[\s,，]+/).filter(Boolean),
				} } : {}),
				ntqqReady: snapshot?.status.ready === true,
				syncLimit,
				...(!chosenExport && resolvedSince ? { since: resolvedSince } : {}),
				bootstrapMode: activeMode,
				autoStartAgent: activeMode !== "zero_token",
			});
			if (mountedRef.current) onClose();
		} catch (err) {
			if (mountedRef.current) setError(stripInvokePrefix(err));
		} finally {
			if (mountedRef.current) setSubmitting(false);
		}
	};

	const ready = snapshot?.status.ready === true;
	const isOfflinePlatform = snapshot !== null && !snapshot.status.platformSupported;
	const targetLocation = customParentDir ?? defaultWorldsDir;
	const effectiveGroupCount =
		bindings.length +
		(/^\d{5,15}$/.test(manualGroupId.trim()) && !bindings.some((b) => b.groupId === manualGroupId.trim())
			? 1
			: 0);

	const submitLabel = source === "file" ? (submitting ? "正在导入…" : "创建并导入文件（0 Token）") : submitting
		? bootstrapMode === "zero_token"
			? "正在同步建库…"
			: "正在同步并唤起司命…"
		: bootstrapMode === "zero_token"
			? "创建并本地同步（0 Token）"
			: bootstrapMode === "heavy"
				? "创建并全量建档"
				: "创建并省流建档";

	return createPortal(
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 px-4"
			role="dialog"
			aria-modal="true"
			aria-label="新建空白文游世界"
		>
			<div className="flex max-h-[min(90vh,760px)] w-[660px] max-w-full flex-col overflow-hidden rounded-2xl border border-border bg-surface text-ink shadow-dialog">
				{/* 顶栏 */}
				<div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
					<div>
						<h2 className="text-ui-15 font-semibold text-ink">新建空白文游世界</h2>
						<p className="mt-0.5 text-ui-12 text-ink-dim">
							选择导入来源。也可以不选记录，先建一个空白世界。
						</p>
					</div>
					<button
						type="button"
						disabled={submitting}
						onClick={onClose}
						className="rounded-lg px-2 py-1 text-ui-12 text-ink-dim hover:bg-hover hover:text-ink disabled:opacity-40"
					>
						关闭
					</button>
				</div>

				{/* 主体滚动区 */}
				<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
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
								placeholder="留空则自动使用主群名，如：文明不朽 / 示例推演"
								className="w-full rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-13 text-ink outline-none focus:border-accent"
							/>
						</label>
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
								<button
									type="button"
									onClick={() => void handlePickParentDir()}
									className="rounded-md border border-border px-2 py-0.5 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
								>
									更改位置
								</button>
							</div>
						</div>
					</div>

					<div className="space-y-2 border-t border-border pt-4">
						<p className="text-ui-12 font-medium">群聊怎么导入？</p>
						<div className="flex flex-wrap gap-2" role="group" aria-label="群聊来源">
							{([["local", "从本机 QQ 同步"], ["file", "选择已导出的文件"]] as const).map(([value, label]) => (
								<button key={value} type="button" aria-pressed={source === value}
									disabled={submitting || pickingExport}
									onClick={() => { setSource(value); setPhoneGuide(false); setError(null); }}
									className={`rounded-lg border px-3 py-1.5 text-ui-12 ${source === value ? "border-ink bg-hover" : "border-border"}`}>
									{label}
								</button>
							))}
						</div>
						<button type="button" aria-expanded={phoneGuide} disabled={submitting || pickingExport}
							onClick={() => { setPhoneGuide(!phoneGuide); setSource("local"); setError(null); }}
							className="rounded-lg border border-border px-3 py-1.5 text-ui-12 hover:bg-hover">
							记录只在手机上？
						</button>
						{phoneGuide && (
							<div className="space-y-2 text-ui-12 text-ink-dim">
								<ol className="ml-5 list-decimal space-y-1.5 leading-relaxed">
									<li>手机和电脑登录同一个 QQ，连同一个 Wi-Fi。</li>
									<li>手机 QQ 打开「设置 → 通用 → 聊天记录管理」，找「备份/迁移到电脑」。按 QQ 提示一次选所需的群，不用复制或转发消息。</li>
									<li>在电脑 QQ 搜一条手机上的旧消息。搜得到，刷新下面的群列表，再一次勾选多个群。</li>
								</ol>
								<p>电脑 QQ 搜不到旧消息时，请保留手机原记录和备份。司命目前打不开 QQ 原生备份包。</p>
								<button type="button" disabled={!ready || loadingInit || loadingGroups || submitting}
									onClick={() => {
										modeTouchedRef.current = true;
										setModeTouched(true);
										setBootstrapMode("zero_token");
										handleRefreshGroups();
									}}
									className="rounded-lg border border-border px-3 py-1.5 hover:bg-hover">
									电脑 QQ 能找到旧消息，刷新群列表
								</button>
							</div>
						)}
					</div>
					{source === "file" && (
						<div className="space-y-2 text-ui-12">
							<p className="text-ink-dim">可一次多选 .txt / .json / .jsonl 文件，每个不超过 64 MB。确认后整批导入，记录留在本机，不调用模型。</p>
							<button type="button" disabled={pickingExport || submitting} onClick={() => void pickChatExport()}
								className="rounded-lg border border-border px-3 py-1.5 hover:bg-hover">
								{pickingExport ? "正在读取…" : chatExport ? "更换文件" : "选择聊天记录文件"}
							</button>
							{chatExport && (
								<div>
									<p className="font-medium">预览：{chatExport.name}</p>
									<pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-canvas p-2 text-ui-11">{chatExport.preview}</pre>
								</div>
							)}
						</div>
					)}

					<div className="space-y-2 border-t border-border pt-4 text-ui-12">
						<button type="button" aria-pressed={splitScenario} disabled={submitting}
							onClick={() => setSplitScenario(!splitScenario)}
							className={'rounded-lg border px-3 py-1.5 ' + (splitScenario ? 'border-ink bg-hover' : 'border-border')}>
							同一个群开过多个剧本
						</button>
						{splitScenario && (
							<div className="space-y-2">
								<p className="text-ink-dim">原文照常入库。整理只用开本后有「【剧本名】」标签的发言，以及你确认的出处；没归属的发言仍可搜索。</p>
								<label className="block">剧本名<input className="ml-2 rounded border border-border px-2 py-1" value={scenarioLabel} onChange={(event) => setScenarioLabel(event.target.value)} /></label>
								<label className="block">开本消息出处编号<input className="ml-2 rounded border border-border px-2 py-1" value={scenarioOpen} onChange={(event) => setScenarioOpen(event.target.value)} /></label>
								<label className="block">结本消息出处编号（可不填）<input className="ml-2 rounded border border-border px-2 py-1" value={scenarioClose} onChange={(event) => setScenarioClose(event.target.value)} /></label>
								<label className="block">确认属于本剧本的其他出处（每行一个）<textarea className="mt-1 block w-full rounded border border-border px-2 py-1" rows={2} value={scenarioAssigned} onChange={(event) => setScenarioAssigned(event.target.value)} /></label>
							</div>
						)}
					</div>

					{/* 主要群聊绑定区 */}
					{source === "local" && <>
					<div className="space-y-2.5 border-t border-border pt-4">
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
							<div className="divide-y divide-border rounded-xl border border-border bg-canvas/50">
								{bindings.map((b) => (
									<div key={b.groupId} className="flex items-center justify-between gap-2 px-3 py-2 text-ui-12">
										<div className="min-w-0 flex-1">
											<span className="truncate font-medium text-ink">{b.groupName || b.groupId}</span>
											<span className="ml-2 font-mono text-ui-11 text-ink-faint">{b.groupId}</span>
										</div>
										<select
											aria-label={`设置 ${b.groupName || b.groupId} 群角色`}
											value={b.role}
											onChange={(e) => updateRole(b.groupId, e.target.value as GroupRole)}
											className="rounded-md border border-border bg-surface px-2 py-0.5 text-ui-11 text-ink outline-none focus:border-accent"
										>
											{ROLE_OPTIONS.map((opt) => (
												<option key={opt.value} value={opt.value}>
													{opt.label}
												</option>
											))}
										</select>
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
							<p className="py-4 text-center text-ui-12 text-ink-faint">正在检测本机 NTQQ 状态…</p>
						) : ready ? (
							<div className="space-y-2">
								<input
									type="text"
									value={search}
									onChange={(e) => setSearch(e.target.value)}
									placeholder="搜索本机 QQ 群名或群号，勾选主群 / 内阁群 / 骰子群…"
									className="w-full rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
								/>
								<div className="max-h-36 divide-y divide-border overflow-y-auto rounded-xl border border-border bg-canvas/40">
									{loadingGroups ? (
										<p className="py-5 text-center text-ui-12 text-ink-faint">正在只读读取本机群列表…</p>
									) : filteredGroups.length === 0 ? (
										<p className="py-5 text-center text-ui-12 text-ink-faint">未匹配到群，可在下方直接输入群号</p>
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
															className="accent-ink"
														/>
														<span className="truncate text-ink">{g.groupName}</span>
													</span>
													<span className="shrink-0 font-mono text-ui-11 text-ink-faint">{g.groupId}</span>
												</label>
											);
										})
									)}
								</div>
							</div>
						) : isOfflinePlatform ? (
							<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-canvas/50 px-3.5 py-2.5 text-ui-12">
								<span className="min-w-0 flex-1 text-ink-dim">
									当前系统暂不支持一键直采本机 QQ；创建世界后直接将导出的{" "}
									<code className="font-mono">.txt</code> / <code className="font-mono">.json</code>{" "}
									聊天记录放入 <code className="font-mono">00-群聊收集/</code> 即可交由司命梳理
								</span>
								<button
									type="button"
									onClick={() => {
										onClose();
										useUiPreferencesStore.getState().openOnboarding(2);
									}}
									className="shrink-0 rounded-lg border border-border bg-surface px-2.5 py-1 text-ui-11 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
								>
									手动导入密钥
								</button>
							</div>
						) : (
							<div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-canvas/50 px-3.5 py-2.5 text-ui-12">
								<span className="min-w-0 flex-1 text-ink-dim">
									本机 QQ 只读抓取未就绪。请确认电脑版 QQ 已登录；也可以直接选已导出的文件。
								</span>
								<button
									type="button"
									onClick={() => {
										onClose();
										useUiPreferencesStore.getState().openOnboarding(2);
									}}
									className="shrink-0 rounded-lg border border-border bg-surface px-2.5 py-1 text-ui-11 font-medium text-ink transition-colors hover:bg-hover"
								>
									去配置 QQ 号与密钥
								</button>
							</div>
						)}

						{/* 手动输入主群号（随时可用） */}
						<div className="flex items-center gap-2">
							<input
								type="text"
								value={manualGroupId}
								onChange={(e) => setManualGroupId(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") handleAddManual();
								}}
								placeholder="输入 QQ 群号（如 100000001）"
								className="w-56 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-ui-12 text-ink outline-none focus:border-accent"
							/>
							<input
								type="text"
								value={manualGroupName}
								onChange={(e) => setManualGroupName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") handleAddManual();
								}}
								placeholder="群备注名（可选）"
								className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
							/>
							<button
								type="button"
								onClick={handleAddManual}
								className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-12 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								添加
							</button>
						</div>

						{/* 群消息抽取起始日期开关（无嵌套框，一行紧凑胶囊） */}
						<div className="space-y-1.5 pt-1">
							<div className="flex flex-wrap items-center justify-between gap-2 text-ui-11">
								<span className="font-medium text-ink-2">抽取起始日期</span>
								{resolvedSince && (
									<span className="font-mono text-accent">仅拉取 {resolvedSince} 及之后消息</span>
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
											className={`rounded-full border px-2.5 py-0.5 text-ui-11 transition-colors ${
												active
													? "border-ink bg-ink font-medium text-on-ink"
													: "border-border bg-canvas text-ink-dim hover:bg-hover hover:text-ink"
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
										className="rounded-md border border-border bg-canvas px-2 py-0.5 font-mono text-ui-11 text-ink outline-none focus:border-accent"
									/>
								)}
							</div>
						</div>

						{ready && (
							<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-ui-11 text-ink-dim">
								<span>每群首批同步条数（默认 500 条，最多 20,000 条，不代表完整历史）</span>
								<select
									aria-label="首轮每群拉取历史条数"
									value={syncLimit}
									onChange={(e) => setSyncLimit(Number(e.target.value))}
									className="shrink-0 rounded-md border border-border bg-canvas px-2 py-1 text-ui-11 text-ink outline-none focus:border-accent"
								>
									{WENYOU_SYNC_LIMIT_OPTIONS.map((opt) => (
										<option key={opt.value} value={opt.value}>
											{opt.value === 20000 ? "20,000 条" : opt.label}
										</option>
									))}
								</select>
							</div>
						)}
					</div>

					{/* 建档模式选择（单行三选，严格单层轻边框） */}
					<div className="space-y-2 border-t border-border pt-4">
						<span className="text-ui-12 font-medium text-ink">建档模式</span>
						<div role="radiogroup" aria-label="建档模式" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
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
										className={`flex flex-col rounded-xl border px-3 py-2.5 text-left transition-colors ${
											active
												? "border-ink bg-ink/6 text-ink"
												: "border-border bg-canvas/40 text-ink-2 hover:bg-hover/60 hover:text-ink"
										}`}
									>
										<span className="text-ui-12 font-medium text-ink">{opt.title}</span>
										<span className="mt-1 text-ui-11 leading-snug text-ink-dim">{opt.desc}</span>
									</button>
								);
							})}
						</div>
					</div>

					</>}

					{error && (
						<p className="rounded-lg border border-err/30 bg-err/8 px-3 py-2 text-ui-12 text-err">
							{error}
						</p>
					)}
				</div>

				{/* 底栏 */}
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-canvas/40 px-5 py-3">
					<div className="flex items-center gap-3">
						<button
							type="button"
							disabled={submitting}
							onClick={onClose}
							className="rounded-lg px-2.5 py-1.5 text-ui-12 text-ink-dim hover:bg-hover hover:text-ink disabled:opacity-40"
						>
							取消
						</button>
						{source === "local" && effectiveGroupCount > 0 && (
							<span className="text-ui-11 text-ink-faint">已选 {effectiveGroupCount} 个群</span>
						)}
					</div>
					<button
						type="button"
						disabled={submitting || (source === "file" && (pickingExport || !chatExport))}
						onClick={() => void handleSubmit()}
						className="rounded-lg bg-ink px-4 py-1.5 text-ui-12 font-medium text-on-ink transition-opacity hover:opacity-90 disabled:opacity-40"
					>
						{submitLabel}
					</button>
				</div>
			</div>
		</div>,
		document.body,
	);
}
