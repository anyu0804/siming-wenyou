import type { GroupRole } from "@percho/shared";
import { createPortal } from "react-dom";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { Select } from "../ui/Select";

import { type DateFilterPreset, useNtqqGroupBinding } from "./use-ntqq-group-binding";

const DATE_FILTER_OPTIONS: ReadonlyArray<{ value: DateFilterPreset; label: string }> = [
	{ value: "all", label: "不限日期" },
	{ value: "today", label: "今天" },
	{ value: "3d", label: "近 3 天" },
	{ value: "7d", label: "近 7 天" },
	{ value: "custom", label: "自选开局日" },
];

const ROLE_OPTIONS: Array<{ value: GroupRole; label: string }> = [
	{ value: "main", label: "主群" },
	{ value: "dice", label: "骰子群" },
	{ value: "cabinet", label: "内阁密群" },
	{ value: "diplomacy", label: "外交群" },
	{ value: "other", label: "其他" },
];

const SYNC_LIMIT_OPTIONS = [
	{ value: 500, label: "500 条（快扫）" },
	{ value: 2000, label: "2,000 条（常规）" },
	{ value: 5000, label: "5,000 条（长程）" },
	{ value: 20000, label: "20,000 条（全量）" },
] as const;

function formatTokenEstimate(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 10_000) return `${(tokens / 10_000).toFixed(1)}万`;
	return tokens.toLocaleString("en-US");
}

export function NtqqGroupBindForm({ onClose }: { onClose: () => void }) {
	const {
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
	} = useNtqqGroupBinding(onClose);
	return createPortal(
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 px-4"
			role="dialog"
			aria-modal="true"
			aria-label="绑定本机 QQ 群"
		>
			<div className="flex max-h-[min(88vh,700px)] w-[600px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface text-ink shadow-dialog">
				<div className="flex shrink-0 items-start justify-between gap-3 fade-rule px-5 py-4">
					<div>
						<h3 className="wy-title text-ui-18 font-semibold text-ink">绑定本机 QQ 群</h3>
						<p className="mt-0.5 text-ui-11 text-ink-dim">
							{snapshot?.config.qqUin
								? `本机 QQ ${snapshot.config.qqUin} · 仅在当前世界生效`
								: "仅在当前世界生效"}
						</p>
					</div>
					<button
						type="button"
						onClick={onClose}
						className="rounded-lg px-2 py-1 text-ui-12 text-ink-dim hover:bg-hover hover:text-ink"
					>
						关闭
					</button>
				</div>

				<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
					{loading ? (
						<p className="py-8 text-center text-ui-12 text-ink-faint">正在读取本机 NTQQ 状态…</p>
					) : !ready ? (
						isOfflinePlatform ? (
							<div className="space-y-3 rounded-xl bg-canvas/60 p-4">
								<p className="text-ui-13 font-medium text-ink">当前系统推荐离线导入聊天记录</p>
								<p className="text-ui-12 leading-relaxed text-ink-dim">
									macOS / Linux 暂不支持一键提取本机 QQ 密钥。可将聊天记录文件离线导入。
								</p>
								<details className="text-ui-11 text-ink-dim">
									<summary className="cursor-pointer">手动导入说明</summary>
									<p className="py-1">
										将 .txt 或 .json 放入当前世界的 <code>00-群聊收集/</code> 目录，随后同步群聊。已有
										key_map.json 时也可手动指定密钥和 nt_db 数据目录。
									</p>
								</details>
								<button
									type="button"
									onClick={() => {
										onClose();
										useUiPreferencesStore.getState().openOnboarding(2);
									}}
									className="wy-btn"
								>
									手动配置密钥与数据目录
								</button>
							</div>
						) : (
							<div className="space-y-3 rounded-xl bg-canvas/60 p-4">
								<p className="text-ui-13 font-medium text-ink">
									{keyMismatchForCurrent ? "当前 QQ 账号尚未提取解密密钥" : "本机 NTQQ 只读环境尚未就绪"}
								</p>
								<ul className="list-disc space-y-1 pl-4 text-ui-12 text-ink-dim">
									{(status?.missingReasons ?? ["尚未完成 QQ 号与密钥配置"]).map((r) => (
										<li key={r}>{r}</li>
									))}
								</ul>
								<div className="flex flex-wrap items-center gap-2">
									{canQuickExtract && (
										<button
											type="button"
											disabled={extractingKey}
											onClick={() => void handleExtractCurrentKey()}
											className="wy-primary"
										>
											{extractingKey ? "提取中…" : "一键提取当前 QQ 密钥"}
										</button>
									)}
									<button
										type="button"
										disabled={extractingKey}
										onClick={() => {
											onClose();
											useUiPreferencesStore.getState().openOnboarding(2);
										}}
										className={canQuickExtract ? "wy-btn" : "wy-primary"}
									>
										去配置 QQ 号与密钥
									</button>
								</div>
							</div>
						)
					) : (
						<>
							{/* 已绑定群列表 */}
							<div className="space-y-2">
								<div className="flex items-center justify-between text-ui-12">
									<span className="font-medium text-ink">当前战役已绑定（{bindings.length}）</span>
									<button
										type="button"
										disabled={loadingGroups}
										onClick={handleRefreshGroups}
										className="text-ui-11 text-ink-dim hover:text-ink disabled:opacity-40"
									>
										{loadingGroups ? "读取群列表…" : "刷新本机群列表"}
									</button>
								</div>

								{bindings.length > 0 ? (
									<div className="divide-y divide-border rounded-xl bg-canvas/50">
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
								) : (
									<p className="rounded-xl bg-canvas/40 px-3.5 py-3 text-ui-12 text-ink-faint">
										暂未绑定 QQ 群，请在下方勾选或手动输入群号。
									</p>
								)}
							</div>

							{/* 本机群搜索与勾选 */}
							<div className="space-y-2">
								<input
									type="text"
									value={search}
									onChange={(e) => setSearch(e.target.value)}
									placeholder="搜索本机 QQ 群名或群号…"
									className="w-full rounded-lg border border-border bg-canvas px-3 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
								/>
								<div className="max-h-40 divide-y divide-border overflow-y-auto rounded-xl bg-canvas/40">
									{loadingGroups ? (
										<p className="py-6 text-center text-ui-12 text-ink-faint">正在只读解密本机群列表…</p>
									) : filteredGroups.length === 0 ? (
										<p className="py-6 text-center text-ui-12 text-ink-faint">未匹配到群</p>
									) : (
										filteredGroups.slice(0, 80).map((g) => {
											const checked = boundMap.has(g.groupId);
											return (
												<label
													key={g.groupId}
													className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-ui-12 hover:bg-hover/60"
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
													<span className="shrink-0 tabular-nums text-ui-11 text-ink-faint">{g.groupId}</span>
												</label>
											);
										})
									)}
								</div>
							</div>

							{/* 手动输入群号兜底 */}
							<div className="flex items-center gap-2">
								<input
									type="text"
									inputMode="numeric"
									value={manualGroupId}
									onChange={(e) => setManualGroupId(e.target.value.replace(/[^\d]/g, "").slice(0, 15))}
									placeholder="手动输入群号"
									className="w-36 rounded-lg border border-border bg-canvas px-2.5 py-1.5 font-mono text-ui-12 text-ink outline-none focus:border-accent"
								/>
								<input
									type="text"
									value={manualGroupName}
									onChange={(e) => setManualGroupName(e.target.value)}
									placeholder="可选备注群名"
									className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-ui-12 text-ink outline-none focus:border-accent"
								/>
								<button
									type="button"
									onClick={addManualGroup}
									className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink"
								>
									添加
								</button>
							</div>

							{/* 抽取起始日期 + 条数上限 + 轻量 Token 预估 */}
							<div className="space-y-2.5 border-t border-border pt-3 text-ui-12">
								<div className="space-y-1.5">
									<div className="flex flex-wrap items-center justify-between gap-2 text-ui-11">
										<span className="font-medium text-ink-2">抽取起始日期</span>
										{resolvedSince && (
											<span className="font-mono text-accent">仅抽取 {resolvedSince} 及之后消息</span>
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
													className={`wy-btn ${active ? "bg-hover font-medium text-accent" : "text-ink-dim"}`}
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
												className="rounded-md border border-border bg-canvas px-2 py-0.5 tabular-nums text-ui-11 text-ink outline-none focus:border-accent"
											/>
										)}
									</div>
								</div>

								<div className="flex flex-wrap items-center justify-between gap-2">
									{/* biome-ignore lint/a11y/noLabelWithoutControl: Select 内部的触发按钮与上限文字共用此标签。 */}
									<label className="flex items-center gap-2 text-ink-2">
										<span>单群拉取上限</span>
										<Select
											ariaLabel="单群拉取历史条数上限"
											variant="ghost"
											value={String(syncLimit)}
											options={SYNC_LIMIT_OPTIONS.map(({ value, label }) => ({
												value: String(value),
												label,
											}))}
											onChange={(limit) => setSyncLimit(Number(limit))}
										/>
									</label>
									<span className="text-ui-11 text-ink-faint">本地只读同步，不调用模型</span>
								</div>

								<label className="flex cursor-pointer items-center gap-1.5 text-ui-11 text-ink-dim hover:text-ink">
									<input
										type="checkbox"
										checked={forceBackfill}
										onChange={(e) => setForceBackfill(e.target.checked)}
										className="accent-ink"
									/>
									<span>回溯补抓更早历史（按时间线去重补齐）</span>
								</label>

								{(loadingPreview || digestPreview) && (
									<details>
										<summary className="cursor-pointer text-ui-11 text-ink-dim">整理用量估算</summary>
										<p className="text-ui-11 leading-relaxed text-ink-dim">
											{loadingPreview && !digestPreview ? (
												"正在估算整理用量…"
											) : digestPreview && digestPreview.rawMessageCount > 0 ? (
												<>
													司命整理预估（{digestPreview.mode === "heavy" ? "重量全开" : "轻量省流"}）：已入库{" "}
													{digestPreview.rawMessageCount} 条 → 提纯 {digestPreview.keptUnitCount} 条（滤水{" "}
													{digestPreview.noiseFilteredCount} 条），约{" "}
													<span className="font-mono text-ink">
														{formatTokenEstimate(digestPreview.estimatedTokensDs)}
													</span>{" "}
													DS /{" "}
													<span className="font-mono text-ink">
														{formatTokenEstimate(digestPreview.estimatedTokensOai)}
													</span>{" "}
													OAI Tokens
												</>
											) : (
												"此时段暂无待整理消息。同步仅在本地进行。"
											)}
										</p>
									</details>
								)}
							</div>
						</>
					)}

					{error && <p className="rounded-lg bg-err/10 px-3 py-2 text-ui-12 text-err">{error}</p>}
				</div>

				<div className="flex shrink-0 items-center justify-end gap-2 bg-canvas/40 px-5 py-3">
					<button
						type="button"
						onClick={onClose}
						className="rounded-lg px-3 py-1.5 text-ui-12 text-ink-dim hover:bg-hover hover:text-ink"
					>
						取消
					</button>
					{ready && (
						<>
							<button
								type="button"
								disabled={loading || saving}
								onClick={() => void handleSave(false)}
								className="wy-btn"
							>
								仅保存绑定
							</button>
							<button
								type="button"
								disabled={loading || saving || (!bindings.length && !manualGroupId.trim())}
								onClick={() => void handleSave(true)}
								className="wy-primary"
							>
								{saving ? "同步中…" : "保存并立即同步"}
							</button>
						</>
					)}
				</div>
			</div>
		</div>,
		document.body,
	);
}
