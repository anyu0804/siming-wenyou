import type {
	WenyouWorkspaceOverview,
	WorldEntityKind,
	WorldEntityState,
	WorldMetricState,
} from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import type { getExecutionApi } from "../../environment-api";
import { fillWenyouPrompt } from "../../stores/wenyou-canvas";
import { SourceHoverTrigger } from "./SourceHoverPreview";

const ENTITY_KIND_LABEL: Record<WorldEntityKind, string> = {
	faction: "阵营/国家",
	character: "人物/领袖",
	organization: "组织",
	region: "地区",
	other: "其他",
};

export function formatEntityMetricText(key: string, metric: WorldMetricState): string {
	const name = metric.label || key;
	const unit = metric.unit ?? "";
	const range = metric.min !== undefined && metric.max !== undefined ? ` (${metric.min}~${metric.max})` : "";
	return `${name} ${metric.value}${unit}${range}`;
}

type WorldValueEdit = Omit<
	Parameters<ReturnType<typeof getExecutionApi>["wenyouCorrectWorldValue"]>[0],
	"cwd" | "version" | "value"
>;
export type SaveWorldValue = (edit: WorldValueEdit, value: string) => Promise<void>;

function EditableWorldValue({
	label,
	value,
	edit,
	save,
	children,
}: {
	label: string;
	value: string | number;
	edit: WorldValueEdit;
	save: SaveWorldValue;
	children: React.ReactNode;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const saveAtEditStart = useRef(save);
	const field = useRef<HTMLInputElement>(null);
	const editing = draft !== null;
	useEffect(() => {
		if (editing) {
			field.current?.focus();
			field.current?.select();
		}
	}, [editing]);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	if (draft === null)
		return (
			<button
				type="button"
				className="rounded-md px-1 py-0.5 text-left tabular-nums transition-colors hover:bg-hover hover:text-accent focus-visible:bg-hover focus-visible:text-accent"
				aria-label={`修改${label}`}
				title={`点击修改${label}`}
				onClick={() => {
					saveAtEditStart.current = save;
					setError("");
					setDraft(String(value));
				}}
			>
				{children}
			</button>
		);
	return (
		<form
			className="inline-flex flex-wrap items-center gap-1.5"
			onSubmit={async (event) => {
				event.preventDefault();
				setSaving(true);
				setError("");
				try {
					await saveAtEditStart.current(edit, draft);
					setDraft(null);
				} catch (reason) {
					setError(reason instanceof Error ? reason.message : String(reason));
				} finally {
					setSaving(false);
				}
			}}
		>
			<input
				ref={field}
				aria-label={label}
				type="text"
				inputMode={edit.kind === "era" ? "text" : "decimal"}
				value={draft}
				required
				disabled={saving}
				onChange={(event) => setDraft(event.target.value)}
				className="wy-field w-28 tabular-nums"
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						setDraft(null);
					}
				}}
			/>
			<button
				type="submit"
				disabled={saving || !draft.trim() || draft.trim() === String(value)}
				className="wy-btn"
			>
				保存
			</button>
			<button type="button" disabled={saving} onClick={() => setDraft(null)} className="wy-btn">
				取消
			</button>
			{error && (
				<span role="alert" className="text-ui-11 text-err">
					{error}
				</span>
			)}
		</form>
	);
}

function EntityStateRow({ entity, save }: { entity: WorldEntityState; save: SaveWorldValue }) {
	const metricEntries = Object.entries(entity.metrics);
	return (
		<SourceHoverTrigger sourceIds={entity.sourceRefs} fallbackQuery={entity.name} className="px-3.5 py-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="text-ui-13 font-medium text-ink">{entity.name}</span>
					<span className="text-ui-11 text-ink-dim">{ENTITY_KIND_LABEL[entity.kind] ?? entity.kind}</span>
					{entity.status && entity.status !== "active" && (
						<span className="wy-status" data-tone="warn">
							{entity.status}
						</span>
					)}
				</div>
				{entity.birthYear !== undefined && (
					<span className="tabular-nums text-ui-11 text-ink-dim">生于 {entity.birthYear}</span>
				)}
			</div>
			{metricEntries.length > 0 ? (
				<div className="mt-1.5 flex flex-wrap gap-1.5">
					{metricEntries.map(([key, metric]) => (
						<span key={key} className="inline-flex items-center text-ui-13 text-ink-2">
							<EditableWorldValue
								label={`${entity.name}的${metric.label || key}`}
								value={metric.value}
								edit={{ kind: "metric", id: entity.id, metric: key }}
								save={save}
							>
								{formatEntityMetricText(key, metric)}
							</EditableWorldValue>
						</span>
					))}
				</div>
			) : (
				<p className="mt-1 text-ui-11 text-ink-faint">暂无登记指标</p>
			)}
			{entity.notes && <p className="mt-1 text-ui-11 text-ink-dim">{entity.notes}</p>}
		</SourceHoverTrigger>
	);
}

export function WorldStateArchiveTab({
	cwd,
	worldState,
	saveWorldValue,
}: {
	cwd: string | null;
	worldState: WenyouWorkspaceOverview["worldState"] | null;
	saveWorldValue: SaveWorldValue;
}) {
	const entities = worldState ? Object.values(worldState.entities) : [];
	const clocks = worldState?.clocks ?? [];
	const forbiddenTerms = worldState?.constraints?.forbiddenTerms ?? [];
	const formulas = worldState?.formulas ? Object.entries(worldState.formulas) : [];
	const handlePromptExtractState = () => {
		fillWenyouPrompt(
			'请读取设定与国力实册，调用 wenyou_world_state({ action: "upsert", ... }) 将当前纪年与历法换算（calendar）、公开时钟（clocks）、各国与领袖硬数值（entities）以及禁用概念约束（constraints.forbiddenTerms）整理为核心状态，完成后顺手调用 wenyou_lint_world 检查一致性。',
			"archive-export",
		);
	};

	const handlePromptSettleTurn = () => {
		fillWenyouPrompt(
			'请先调用 wenyou_world_state({ action: "read" }) 核对当前硬数值基线，再用 wenyou_world_state({ action: "settle", dryRun: true, operations: [...] }) 试算本轮财政、兵力、健康或时钟变动，确认无误后保存并同步更新滚动台账。',
			"archive-export",
		);
	};

	return worldState ? (
		<div className="mx-auto max-w-[48rem] space-y-4">
			{/* 纪年与快捷操作 */}
			<div className="flex flex-wrap items-center justify-between gap-2 wy-card px-3.5 py-3">
				<div className="space-y-0.5">
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-ui-14 font-semibold text-ink">
							<EditableWorldValue
								key={cwd}
								label="当前纪年"
								value={worldState.calendar.currentEra}
								edit={{ kind: "era" }}
								save={saveWorldValue}
							>
								{worldState.calendar.currentEra}
							</EditableWorldValue>
						</span>
						<span className="tabular-nums text-ui-12 text-ink-dim">
							<EditableWorldValue
								key={cwd}
								label="当前回合"
								value={worldState.calendar.currentTurn}
								edit={{ kind: "turn" }}
								save={saveWorldValue}
							>
								第 {worldState.calendar.currentTurn} 回合
							</EditableWorldValue>
						</span>
						{worldState.calendar.baseYear !== undefined && (
							<span className="font-mono text-ui-11 text-ink-faint">
								基准年 {worldState.calendar.baseYear}
							</span>
						)}
					</div>
					{worldState.calendar.eraSystems && worldState.calendar.eraSystems.length > 0 && (
						<p className="text-ui-11 text-ink-dim">
							历法换算：
							{worldState.calendar.eraSystems.map((s) => `${s.name}(+${s.offsetToBase})`).join(" · ")}
						</p>
					)}
				</div>
				<div className="flex items-center gap-1.5">
					<button type="button" onClick={handlePromptSettleTurn} className="wy-primary">
						本轮结算
					</button>
					<button type="button" onClick={handlePromptExtractState} className="wy-btn">
						同步更新
					</button>
				</div>
			</div>

			{/* 公开与暗线时钟 */}
			{clocks.length > 0 && (
				<section className="space-y-2">
					<h3 className="wy-title text-ui-14 font-semibold text-ink">局势时钟 ({clocks.length})</h3>
					<div className="wy-card">
						{clocks.map((clock) => {
							const pct = clock.max > 0 ? Math.min(100, Math.max(0, (clock.current / clock.max) * 100)) : 0;
							return (
								<SourceHoverTrigger
									key={`${cwd}:${clock.id}`}
									sourceIds={clock.sourceRefs}
									fallbackQuery={clock.title}
									className="space-y-1.5 px-3.5 py-2.5"
								>
									<div className="flex items-center justify-between gap-2 text-ui-12">
										<span className="font-medium text-ink">
											{clock.visibility === "secret" && (
												<span className="wy-status mr-1.5" data-tone="warn">
													[暗线]
												</span>
											)}
											{clock.title}
										</span>
										<span className="font-mono text-ui-11 text-ink-dim">
											<EditableWorldValue
												label={`${clock.title}进度`}
												value={clock.current}
												edit={{ kind: "clock", id: clock.id }}
												save={saveWorldValue}
											>
												{clock.current} / {clock.max}
											</EditableWorldValue>
										</span>
									</div>
									<div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
										<div
											className="h-full rounded-full bg-accent transition-all"
											style={{ width: `${pct}%` }}
										/>
									</div>
									{clock.note && <p className="text-ui-11 text-ink-faint">{clock.note}</p>}
								</SourceHoverTrigger>
							);
						})}
					</div>
				</section>
			)}

			{/* 实体硬数值列表 */}
			<section className="space-y-2">
				<h3 className="wy-title text-ui-14 font-semibold text-ink">国力与人物 ({entities.length})</h3>
				{entities.length === 0 ? (
					<p className="text-ui-12 text-ink-faint">尚未登记国家或人物数值。</p>
				) : (
					<div className="wy-card">
						{entities.map((entity) => (
							<EntityStateRow key={`${cwd}:${entity.id}`} entity={entity} save={saveWorldValue} />
						))}
					</div>
				)}
			</section>

			{/* 次要规则信息折叠（控制首屏密度） */}
			{(forbiddenTerms.length > 0 || formulas.length > 0) && (
				<details className="wy-card px-3.5 py-2.5 text-ui-12">
					<summary className="cursor-pointer select-none font-medium text-ink-2">
						校验约束与结算公式（禁用词 {forbiddenTerms.length} · 公式 {formulas.length}）
					</summary>
					<div className="mt-2.5 space-y-2.5 pt-2.5">
						{forbiddenTerms.length > 0 && (
							<div className="space-y-1">
								<p className="text-ui-11 font-medium text-ink-dim">禁用概念词表</p>
								<div className="flex flex-wrap gap-1.5">
									{forbiddenTerms.map((rule) => (
										<span key={rule.term} title={rule.reason} className="wy-status" data-tone="err">
											{rule.term}
										</span>
									))}
								</div>
							</div>
						)}
						{formulas.length > 0 && (
							<div className="space-y-1">
								<p className="text-ui-11 font-medium text-ink-dim">已注册确定性公式</p>
								{formulas.map(([key, def]) => (
									<div key={key} className="text-ui-11 text-ink-2">
										<span className="font-medium text-ink">{def.label || key}</span>：
										<code className="font-mono text-ink-dim">{def.expression}</code>
									</div>
								))}
							</div>
						)}
					</div>
				</details>
			)}
		</div>
	) : (
		<div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
			<p className="text-ui-14 font-medium text-ink">尚未整理核心状态</p>
			<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
				从实册中提取纪年、时钟、国力和人物数值，供推演和结算时核对。
			</p>
			<button type="button" onClick={handlePromptExtractState} className="wy-primary">
				让司命提取核心状态
			</button>
		</div>
	);
}
