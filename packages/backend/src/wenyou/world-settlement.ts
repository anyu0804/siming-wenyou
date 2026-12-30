import { randomUUID } from "node:crypto";
import type {
	RollingLedgerCategory,
	RollingLedgerEntry,
	RollingLedgerNumericChange,
	WorldClockState,
	WorldEntityState,
	WorldSettleOperation,
	WorldStateDocument,
} from "@percho/shared";
import { evaluateWithResolver } from "./formula-parser";
import { formatMetricNumber, formatSignedDelta, roundDecimal } from "./world-numbers";

// ---------- 确定性数值结算与台账生成 ----------

function sanitizeIdentifier(raw: string): string {
	return raw.replace(/[^A-Za-z0-9_\u4e00-\u9fa5]+/g, "_");
}

// 变量表只在本批首次执行公式时构建。别名冲突按原遍历顺序后者优先，
// 例如 a-b 与 a_b 都会注册 a_b，且时钟覆盖同名实体指标。
class SettlementVariables {
	private readonly order = new Map<WorldEntityState | WorldClockState, number>();
	private readonly globals = new Map<string, { rank: number; value: number }>();
	private initialized = false;

	private set(name: string, rank: number, value: number): void {
		const existing = this.globals.get(name);
		if (!existing || rank >= existing.rank) this.globals.set(name, { rank, value });
	}

	updateMetric(entity: WorldEntityState, key: string, rawValue: number): void {
		const rank = this.order.get(entity);
		if (rank === undefined) return;
		const value = roundDecimal(rawValue);
		const safeId = sanitizeIdentifier(entity.id);
		this.set(`${entity.id}.${key}`, rank, value);
		if (safeId !== entity.id) this.set(`${safeId}.${key}`, rank, value);
	}

	updateClock(clock: WorldClockState): void {
		const rank = this.order.get(clock);
		if (rank === undefined) return;
		const value = roundDecimal(clock.current);
		const safeId = sanitizeIdentifier(clock.id);
		this.set(`clock.${clock.id}`, rank, value);
		if (safeId !== clock.id) this.set(`clock.${safeId}`, rank, value);
	}

	private initialize(state: WorldStateDocument): void {
		this.initialized = true;
		for (const entity of Object.values(state.entities)) {
			this.order.set(entity, this.order.size);
			for (const [key, metric] of Object.entries(entity.metrics)) {
				this.updateMetric(entity, key, metric.value);
			}
		}
		for (const clock of state.clocks) {
			this.order.set(clock, this.order.size);
			this.updateClock(clock);
		}
	}

	evaluate(
		expression: string,
		state: WorldStateDocument,
		entity: WorldEntityState | null,
		before: number,
		extraVars?: Record<string, number>,
	): number {
		if (!this.initialized) this.initialize(state);
		let overrides: Map<string, number> | undefined;
		if (extraVars) {
			overrides = new Map();
			for (const [key, value] of Object.entries(extraVars)) {
				const num = Number(value);
				if (!Number.isFinite(num)) throw new Error(`结算变量「${key}」不是有效数字`);
				overrides.set(key.trim(), roundDecimal(num));
			}
		}

		// 裸指标和临时变量仅在当前操作可见，按需查找以免复制整个目标实体。
		return evaluateWithResolver(expression, (key) => {
			const override = overrides?.get(key);
			if (override !== undefined) return override;
			const local = entity && Object.hasOwn(entity.metrics, key) ? entity.metrics[key] : undefined;
			if (local) return roundDecimal(local.value);
			const global = this.globals.get(key);
			if (global) return global.value;
			if (key === "current" || key === "self") return roundDecimal(before);
			if (key === "turn") return state.calendar.currentTurn;
			if (key === "baseYear") return state.calendar.baseYear;
			return undefined;
		});
	}
}

export interface ComputeWorldSettlementInput {
	state: WorldStateDocument;
	operations: readonly WorldSettleOperation[];
	turnLabel?: string;
	advanceTurn?: number;
	newEra?: string;
	newBaseYear?: number;
	summary?: string;
	faction?: string;
	category?: RollingLedgerCategory;
	sourceRefs?: string[];
	now?: string;
}

export interface ComputedWorldSettlement {
	nextState: WorldStateDocument;
	changes: RollingLedgerNumericChange[];
	ledgerEntry: RollingLedgerEntry;
}

/**
 * 纯函数确定性数值结算：
 * 在 state 克隆上依次执行四则/公式运算、上下界裁剪、回合/纪年推进，并生成结构化台账条目。
 */
export function computeWorldSettlement(input: ComputeWorldSettlementInput): ComputedWorldSettlement {
	if (input.operations.length === 0) {
		throw new Error("结算操作列表 operations 不能为空");
	}
	const now = input.now ?? new Date().toISOString();
	const nextState = structuredClone(input.state);
	const changes: RollingLedgerNumericChange[] = [];
	const variables = new SettlementVariables();
	const clocksById = new Map<string, WorldClockState>();
	for (const clock of nextState.clocks) {
		if (!clocksById.has(clock.id)) clocksById.set(clock.id, clock);
	}

	for (const [idx, op] of input.operations.entries()) {
		const targetKind = op.targetKind ?? "entity";
		const targetId = op.targetId.trim();
		if (!targetId) {
			throw new Error(`第 ${idx + 1} 条结算操作缺少 targetId`);
		}

		if (targetKind === "clock") {
			const clock = clocksById.get(targetId);
			if (!clock) {
				throw new Error(`未在 world-state.json 中找到时钟「${targetId}」`);
			}
			const before = roundDecimal(clock.current);
			const { rawAfter, expressionUsed } = evaluateSingleOperation(
				op,
				nextState,
				variables,
				null,
				before,
				idx,
			);
			const clampedAfter = roundDecimal(Math.min(clock.max, Math.max(0, rawAfter)));
			const clamped = clampedAfter !== rawAfter;
			clock.current = clampedAfter;
			variables.updateClock(clock);
			changes.push({
				targetId: clock.id,
				targetName: clock.title,
				targetKind: "clock",
				metric: "current",
				label: clock.title,
				unit: `/${clock.max}`,
				op: op.op,
				...(expressionUsed ? { expression: expressionUsed } : {}),
				before,
				delta: roundDecimal(clampedAfter - before),
				after: clampedAfter,
				...(clamped ? { clamped: true } : {}),
				...(op.reason?.trim() ? { reason: op.reason.trim() } : {}),
			});
			continue;
		}

		const entity = nextState.entities[targetId];
		if (!entity) {
			throw new Error(`未在 world-state.json 中找到实体「${targetId}」，请先用 upsert 建档`);
		}
		const metricKey = op.metric?.trim();
		if (!metricKey) {
			throw new Error(`第 ${idx + 1} 条实体结算操作（${targetId}）缺少 metric 字段`);
		}

		const existingMetric = entity.metrics[metricKey];
		if (!existingMetric && op.op !== "set" && op.op !== "add" && op.op !== "sub" && op.op !== "formula") {
			throw new Error(`实体「${entity.name}」尚无指标「${metricKey}」`);
		}

		const before = existingMetric ? roundDecimal(existingMetric.value) : 0;
		const { rawAfter, expressionUsed } = evaluateSingleOperation(
			op,
			nextState,
			variables,
			entity,
			before,
			idx,
		);

		const minBound =
			op.min !== undefined && Number.isFinite(op.min) ? roundDecimal(op.min) : existingMetric?.min;
		const maxBound =
			op.max !== undefined && Number.isFinite(op.max) ? roundDecimal(op.max) : existingMetric?.max;
		if (minBound !== undefined && maxBound !== undefined && minBound > maxBound) {
			throw new Error(`实体「${entity.name}」指标「${metricKey}」下限(${minBound})大于上限(${maxBound})`);
		}

		let after = rawAfter;
		if (minBound !== undefined) after = Math.max(minBound, after);
		if (maxBound !== undefined) after = Math.min(maxBound, after);
		after = roundDecimal(after);
		const clamped = after !== rawAfter;

		const mergedLabel = op.label?.trim() || existingMetric?.label;
		const mergedUnit = op.unit?.trim() || existingMetric?.unit;
		entity.metrics[metricKey] = {
			value: after,
			...(mergedLabel ? { label: mergedLabel } : {}),
			...(mergedUnit ? { unit: mergedUnit } : {}),
			...(minBound !== undefined ? { min: minBound } : {}),
			...(maxBound !== undefined ? { max: maxBound } : {}),
		};
		variables.updateMetric(entity, metricKey, after);

		changes.push({
			targetId: entity.id,
			targetName: entity.name,
			targetKind: "entity",
			metric: metricKey,
			...(mergedLabel ? { label: mergedLabel } : {}),
			...(mergedUnit ? { unit: mergedUnit } : {}),
			op: op.op,
			...(expressionUsed ? { expression: expressionUsed } : {}),
			before,
			delta: roundDecimal(after - before),
			after,
			...(clamped ? { clamped: true } : {}),
			...(op.reason?.trim() ? { reason: op.reason.trim() } : {}),
		});
	}

	if (input.advanceTurn !== undefined && Number.isFinite(input.advanceTurn) && input.advanceTurn !== 0) {
		nextState.calendar.currentTurn = Math.max(
			0,
			nextState.calendar.currentTurn + Math.trunc(input.advanceTurn),
		);
	}
	if (input.newEra?.trim()) {
		nextState.calendar.currentEra = input.newEra.trim();
	}
	if (input.newBaseYear !== undefined && Number.isFinite(input.newBaseYear)) {
		nextState.calendar.baseYear = Math.trunc(input.newBaseYear);
	}
	nextState.updatedAt = now;

	const category: RollingLedgerCategory = input.category ?? "settlement";
	const tag = category === "unconfirmed_draft" ? "[未定案草案]" : `[${category}]`;
	const autoSummaryParts = changes.map((c) => {
		const metricTitle = c.label || c.metric;
		const unitSuffix = c.unit ? c.unit : "";
		const targetPrefix =
			c.targetKind === "clock" ? `时钟「${c.targetName}」` : `${c.targetName}·${metricTitle}`;
		const reasonPart = c.reason ? `（${c.reason}）` : "";
		const clampPart = c.clamped ? "[触及边界]" : "";
		return `${targetPrefix} ${formatMetricNumber(c.before)}→${formatMetricNumber(c.after)}${unitSuffix}（${formatSignedDelta(c.delta)}）${clampPart}${reasonPart}`;
	});
	const turnPrefix = input.turnLabel?.trim() || nextState.calendar.currentEra;
	const baseSummary = input.summary?.trim()
		? `${input.summary.trim()}｜${autoSummaryParts.join("；")}`
		: `[${turnPrefix}] 确定性结算：${autoSummaryParts.join("；")}`;
	const finalSummary =
		category === "unconfirmed_draft" && !baseSummary.includes("[未定案草案]")
			? `[未定案草案] ${baseSummary}`
			: baseSummary;

	const inferredFaction =
		input.faction?.trim() ||
		(new Set(changes.filter((c) => c.targetKind === "entity").map((c) => c.targetName)).size === 1
			? changes.find((c) => c.targetKind === "entity")?.targetName
			: undefined);

	const ledgerEntry: RollingLedgerEntry = {
		id: `ledger-${randomUUID().slice(0, 8)}`,
		category,
		tag,
		...(inferredFaction ? { faction: inferredFaction } : {}),
		summary: finalSummary,
		updatedAt: now,
		sourceRefs: input.sourceRefs?.filter((r) => typeof r === "string" && r.trim()).map((r) => r.trim()) ?? [],
		numericChanges: changes,
	};

	return { nextState, changes, ledgerEntry };
}

function evaluateSingleOperation(
	op: WorldSettleOperation,
	state: WorldStateDocument,
	variables: SettlementVariables,
	entity: WorldEntityState | null,
	before: number,
	idx: number,
): { rawAfter: number; expressionUsed?: string } {
	switch (op.op) {
		case "add": {
			const amt = Number(op.amount);
			if (!Number.isFinite(amt)) throw new Error(`第 ${idx + 1} 条 add 操作缺少有效数值 amount`);
			return { rawAfter: roundDecimal(before + amt), expressionUsed: `${before} + ${amt}` };
		}
		case "sub": {
			const amt = Number(op.amount);
			if (!Number.isFinite(amt)) throw new Error(`第 ${idx + 1} 条 sub 操作缺少有效数值 amount`);
			return { rawAfter: roundDecimal(before - amt), expressionUsed: `${before} - ${amt}` };
		}
		case "set": {
			const amt = Number(op.amount);
			if (!Number.isFinite(amt)) throw new Error(`第 ${idx + 1} 条 set 操作缺少有效数值 amount`);
			return { rawAfter: roundDecimal(amt), expressionUsed: `= ${amt}` };
		}
		case "mul": {
			const amt = Number(op.amount);
			if (!Number.isFinite(amt)) throw new Error(`第 ${idx + 1} 条 mul 操作缺少有效数值 amount`);
			return { rawAfter: roundDecimal(before * amt), expressionUsed: `${before} * ${amt}` };
		}
		case "formula": {
			const rawExpr = op.expression?.trim();
			if (!rawExpr) throw new Error(`第 ${idx + 1} 条 formula 操作缺少 expression`);
			const formulaDef =
				state.formulas && Object.hasOwn(state.formulas, rawExpr) ? state.formulas[rawExpr] : undefined;
			const resolvedExpr = formulaDef ? formulaDef.expression : rawExpr;
			const result = variables.evaluate(resolvedExpr, state, entity, before, op.vars);
			return { rawAfter: result, expressionUsed: formulaDef ? `${rawExpr}: ${resolvedExpr}` : resolvedExpr };
		}
		default:
			throw new Error(`不支持的结算运算类型：${String(op.op)}`);
	}
}
