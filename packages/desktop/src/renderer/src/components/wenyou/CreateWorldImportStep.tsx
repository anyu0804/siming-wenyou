import type { GroupRole } from "@percho/shared";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChevronDownIcon } from "../icons";
import { Select } from "../ui/Select";
import { type CreateWorldForm, SOURCES } from "./use-create-world-form";
import { WorldFilePicker } from "./WorldFilePicker";
import { WENYOU_GROUP_ROLE_LABELS } from "./world-bootstrap";

const ROLE_OPTIONS: Array<{ value: GroupRole; label: string }> = [
	{ value: "main", label: WENYOU_GROUP_ROLE_LABELS.main },
	{ value: "cabinet", label: WENYOU_GROUP_ROLE_LABELS.cabinet },
	{ value: "dice", label: WENYOU_GROUP_ROLE_LABELS.dice },
	{ value: "diplomacy", label: WENYOU_GROUP_ROLE_LABELS.diplomacy },
	{ value: "other", label: WENYOU_GROUP_ROLE_LABELS.other },
];

export function CreateWorldImportStep({
	onClose,
	setManualTitle,
	setSource,
	phoneGuide,
	setPhoneGuide,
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
	setBootstrapMode,
	setModeTouched,
	loadingInit,
	loadingGroups,
	submitting,
	setError,
	modeTouchedRef,
	boundMap,
	filteredGroups,
	ready,
	source,
	worldTitle,
	toggleGroup,
	updateRole,
	handleAddManual,
	handleRefreshGroups,
	pickChatExport,
	isOfflinePlatform,
	fromFile,
	fromLocal,
	empty,
	busy,
}: CreateWorldForm) {
	return (
		<>
			<fieldset className="grid min-w-0 grid-cols-3 gap-3" aria-label="开局方式">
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
			</fieldset>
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
				<div id="wy-phone-guide" className="space-y-2 rounded-xl bg-canvas px-4 py-3 text-ui-15 text-ink-2">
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
			{fromFile && <WorldFilePicker file={chatExport} picking={pickingExport} onPick={pickChatExport} />}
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
								<div key={b.groupId} className="flex items-center justify-between gap-2 px-3 py-2 text-ui-15">
									<div className="min-w-0 flex-1">
										<span className="truncate font-medium text-ink">{b.groupName || b.groupId}</span>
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
										onClick={() => setBindings((prev) => prev.filter((item) => item.groupId !== b.groupId))}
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
												<span className="shrink-0 tabular-nums text-ui-13 text-ink-dim">{g.groupId}</span>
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
						<summary className="cursor-pointer py-1 text-ink-dim hover:text-ink">手动登记群号</summary>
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
	);
}
