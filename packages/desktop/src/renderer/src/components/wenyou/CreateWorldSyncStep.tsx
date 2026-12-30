import { SlidersIcon } from "../icons";
import { Select } from "../ui/Select";
import type { CreateWorldForm } from "./use-create-world-form";
import { WorldFileCard } from "./WorldFilePicker";
import {
	DATE_FILTER_OPTIONS,
	WENYOU_GROUP_ROLE_LABELS,
	WENYOU_SYNC_LIMIT_OPTIONS,
	type WenyouBootstrapMode,
} from "./world-bootstrap";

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

export function CreateWorldSyncStep({
	customParentDir,
	setCustomParentDir,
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
	bindings,
	syncLimit,
	setSyncLimit,
	datePreset,
	setDatePreset,
	customSinceDate,
	setCustomSinceDate,
	bootstrapMode,
	setBootstrapMode,
	setModeTouched,
	submitting,
	modeTouchedRef,
	resolvedSince,
	ready,
	worldTitle,
	handlePickParentDir,
	targetLocation,
	fromFile,
	fromLocal,
	empty,
	split,
}: CreateWorldForm) {
	return (
		<>
			{fromFile && chatExport ? (
				<WorldFileCard file={chatExport} title={worldTitle.trim()} />
			) : (
				<div className="rounded-xl bg-canvas px-4 py-3">
					<h3 className="wy-title break-words text-ui-18 font-semibold">{worldTitle.trim() || "新世界"}</h3>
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
						<div role="radiogroup" aria-label="建档模式" className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							{BOOTSTRAP_MODE_OPTIONS.map((opt) => {
								const active = bootstrapMode === opt.value;
								return (
									// biome-ignore lint/a11y/useSemanticElements: 保留建档模式按钮的键盘操作与 radio 选中状态。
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
								className={`wy-btn ${splitScenario ? "text-accent bg-hover" : ""}`}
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
	);
}
