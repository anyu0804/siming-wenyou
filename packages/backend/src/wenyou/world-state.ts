import { lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	WorldCalendarState,
	WorldClockState,
	WorldConstraintRules,
	WorldEntityKind,
	WorldEntityState,
	WorldForbiddenTermRule,
	WorldFormulaDef,
	WorldMetricState,
	WorldStateDocument,
} from "@percho/shared";
import {
	normalizeClocks,
	normalizeConstraints,
	normalizeEntity,
	normalizeEraSystems,
	normalizeFormulas,
	normalizeWorldStateDocument,
} from "./world-normalize";
import { formatMetricNumber } from "./world-numbers";
import {
	commitWorldFiles,
	isMissingWorldFile,
	type WorldFileWrite,
	withWorldFileLock,
} from "./world-state-transaction";

export { evaluateFormulaExpression } from "./formula-parser";
export { normalizeWorldStateDocument } from "./world-normalize";
export { formatMetricNumber, formatSignedDelta, roundDecimal } from "./world-numbers";
export {
	type ComputedWorldSettlement,
	type ComputeWorldSettlementInput,
	computeWorldSettlement,
} from "./world-settlement";

export const WORLD_STATE_FILENAME = "world-state.json";

export function worldStatePath(cwd: string): string {
	return join(cwd, WORLD_STATE_FILENAME);
}

export interface WorldStateReadDiagnostic {
	exists: boolean;
	state: WorldStateDocument | null;
	parseError?: string;
}

export async function readWorldStateDiagnostic(cwd: string): Promise<WorldStateReadDiagnostic> {
	const file = worldStatePath(cwd);
	try {
		if (!(await lstat(file)).isFile()) throw new Error("world-state.json 不是普通文件");
		const rawText = await readFile(file, "utf8");
		const parsed = JSON.parse(rawText.replace(/^\uFEFF/, "")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { exists: true, state: null, parseError: "world-state.json 根节点必须是 JSON 对象" };
		}
		return { exists: true, state: normalizeWorldStateDocument(parsed) };
	} catch (error) {
		if (isMissingWorldFile(error)) return { exists: false, state: null };
		return {
			exists: true,
			state: null,
			parseError: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function loadWorldState(cwd: string): Promise<WorldStateDocument | null> {
	return (await readWorldStateDiagnostic(cwd)).state;
}

export async function loadWorldStateForWrite(cwd: string): Promise<WorldStateDocument | null> {
	const diagnostic = await readWorldStateDiagnostic(cwd);
	if (diagnostic.exists && !diagnostic.state) {
		throw new Error(`world-state.json 无法读取或解析，已保留原文件：${diagnostic.parseError ?? "格式无效"}`);
	}
	return diagnostic.state;
}

export function serializeWorldState(state: WorldStateDocument): string {
	const normalized = normalizeWorldStateDocument({
		...state,
		schemaVersion: 1,
		updatedAt: state.updatedAt || new Date().toISOString(),
	});
	return `${JSON.stringify(normalized, null, 2)}\n`;
}

export async function saveWorldState(cwd: string, state: WorldStateDocument): Promise<void> {
	await mkdir(cwd, { recursive: true });
	await withWorldFileLock(cwd, async () => {
		await loadWorldStateForWrite(cwd);
		await commitWorldFiles(cwd, [{ key: "state", content: serializeWorldState(state) }]);
	});
}

export interface UpsertWorldStatePatch {
	calendar?: Partial<WorldCalendarState>;
	clocks?: WorldClockState[];
	removeClockIds?: string[];
	entities?: WorldEntityState[];
	removeEntityIds?: string[];
	replaceEntityMetrics?: boolean;
	constraints?: WorldConstraintRules;
	replaceForbiddenTerms?: boolean;
	formulas?: Record<string, WorldFormulaDef>;
	removeFormulaKeys?: string[];
	syncManifestEra?: boolean;
}

export interface WorldValueCorrection {
	version: string;
	kind: "era" | "turn" | "clock" | "metric";
	value: string;
	id?: string;
	metric?: string;
}

export async function correctWorldValue(
	cwd: string,
	edit: WorldValueCorrection,
): Promise<WorldStateDocument> {
	return withWorldFileLock(cwd, async () => {
		const state = await loadWorldStateForWrite(cwd);
		if (!state || state.updatedAt !== edit.version) throw new Error("面板数据已更新，请刷新后重试。");
		const text = edit.value.trim();
		if (!text) throw new Error("请输入新值。");
		const patch: UpsertWorldStatePatch = {};
		if (edit.kind === "era") {
			if (text.length > 128 || /[\r\n]/.test(text)) throw new Error("纪年必须是一行且不超过 128 字。");
			patch.calendar = { currentEra: text };
			patch.syncManifestEra = true;
		} else {
			const value = Number(text);
			if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)
				throw new Error("请输入有效数字。");
			if (edit.kind === "turn") {
				if (!Number.isSafeInteger(value) || value < 0) throw new Error("回合必须是非负整数。");
				patch.calendar = { currentTurn: value };
			} else if (edit.kind === "clock") {
				const clock = state.clocks.find((item) => item.id === edit.id);
				if (!clock || value < 0 || value > clock.max) throw new Error("时钟进度超出范围，或该时钟已不存在。");
				patch.clocks = [{ ...clock, current: value }];
			} else {
				const entity =
					edit.id && Object.hasOwn(state.entities, edit.id) ? state.entities[edit.id] : undefined;
				const metric =
					edit.metric && entity && Object.hasOwn(entity.metrics, edit.metric)
						? entity.metrics[edit.metric]
						: undefined;
				if (!entity || !edit.metric || !metric) throw new Error("该数值已不存在。");
				if (
					(metric.min !== undefined && value < metric.min) ||
					(metric.max !== undefined && value > metric.max)
				) {
					throw new Error("新值超出该指标的范围。");
				}
				patch.entities = [{ ...entity, metrics: { [edit.metric]: { ...metric, value } } }];
			}
		}
		return upsertWorldStateLocked(cwd, patch, state.calendar.currentEra, state);
	});
}

/** 创建或合并更新 world-state.json（原子落盘，可选同步 manifest.json.currentEra） */
export async function upsertWorldState(
	cwd: string,
	patch: UpsertWorldStatePatch,
	fallbackEra = "第一回合",
): Promise<WorldStateDocument> {
	await mkdir(cwd, { recursive: true });
	return withWorldFileLock(cwd, () => upsertWorldStateLocked(cwd, patch, fallbackEra));
}

async function upsertWorldStateLocked(
	cwd: string,
	patch: UpsertWorldStatePatch,
	fallbackEra: string,
	loadedState?: WorldStateDocument,
): Promise<WorldStateDocument> {
	const existing = loadedState ?? (await loadWorldStateForWrite(cwd));
	const now = new Date().toISOString();
	const base: WorldStateDocument = existing
		? structuredClone(existing)
		: {
				schemaVersion: 1,
				updatedAt: now,
				calendar: { currentTurn: 1, currentEra: fallbackEra },
				clocks: [],
				entities: {},
			};

	if (patch.calendar) {
		const nextTurn =
			patch.calendar.currentTurn !== undefined && Number.isFinite(Number(patch.calendar.currentTurn))
				? Math.max(0, Math.trunc(Number(patch.calendar.currentTurn)))
				: base.calendar.currentTurn;
		const nextEra =
			typeof patch.calendar.currentEra === "string" && patch.calendar.currentEra.trim()
				? patch.calendar.currentEra.trim()
				: base.calendar.currentEra;
		const nextBaseYear =
			patch.calendar.baseYear !== undefined && Number.isFinite(Number(patch.calendar.baseYear))
				? Math.trunc(Number(patch.calendar.baseYear))
				: base.calendar.baseYear;
		const nextSystems =
			patch.calendar.eraSystems !== undefined
				? normalizeEraSystems(patch.calendar.eraSystems)
				: base.calendar.eraSystems;
		base.calendar = {
			currentTurn: nextTurn,
			currentEra: nextEra,
			...(nextBaseYear !== undefined ? { baseYear: nextBaseYear } : {}),
			...(nextSystems ? { eraSystems: nextSystems } : {}),
		};
	}

	if (patch.removeClockIds && patch.removeClockIds.length > 0) {
		const removeSet = new Set(patch.removeClockIds.map((id) => id.trim()).filter(Boolean));
		base.clocks = base.clocks.filter((c) => !removeSet.has(c.id));
	}
	if (patch.clocks && patch.clocks.length > 0) {
		const clockMap = new Map(base.clocks.map((c) => [c.id, c]));
		for (const rawClock of normalizeClocks(patch.clocks)) {
			clockMap.set(rawClock.id, rawClock);
		}
		base.clocks = [...clockMap.values()];
	}

	if (patch.removeEntityIds && patch.removeEntityIds.length > 0) {
		for (const id of patch.removeEntityIds) {
			delete base.entities[id.trim()];
		}
	}
	if (patch.entities && patch.entities.length > 0) {
		for (const rawEntity of patch.entities) {
			const norm = normalizeEntity(rawEntity.id, rawEntity);
			if (!norm) continue;
			const prev = base.entities[norm.id];
			if (prev && !patch.replaceEntityMetrics) {
				const mergedMetrics: Record<string, WorldMetricState> = { ...prev.metrics };
				for (const [metricKey, metricVal] of Object.entries(norm.metrics)) {
					const prevMetric = prev.metrics[metricKey];
					mergedMetrics[metricKey] = {
						...(prevMetric ?? {}),
						...metricVal,
					};
				}
				base.entities[norm.id] = {
					...prev,
					...norm,
					metrics: mergedMetrics,
					...(norm.aliases ? { aliases: norm.aliases } : prev.aliases ? { aliases: prev.aliases } : {}),
					...(norm.tags ? { tags: norm.tags } : prev.tags ? { tags: prev.tags } : {}),
					...(norm.sourceRefs
						? { sourceRefs: norm.sourceRefs }
						: prev.sourceRefs
							? { sourceRefs: prev.sourceRefs }
							: {}),
				};
			} else {
				base.entities[norm.id] = norm;
			}
		}
	}

	if (patch.constraints) {
		const prevConstraints = base.constraints ?? {};
		const nextNorm = normalizeConstraints(patch.constraints);
		const mergedTerms: WorldForbiddenTermRule[] = patch.replaceForbiddenTerms
			? [...(nextNorm?.forbiddenTerms ?? [])]
			: [...(prevConstraints.forbiddenTerms ?? [])];
		if (!patch.replaceForbiddenTerms && nextNorm?.forbiddenTerms) {
			const termMap = new Map(mergedTerms.map((t) => [t.term, t]));
			for (const rule of nextNorm.forbiddenTerms) {
				termMap.set(rule.term, rule);
			}
			mergedTerms.splice(0, mergedTerms.length, ...termMap.values());
		}
		const merged: WorldConstraintRules = {
			...(mergedTerms.length > 0 ? { forbiddenTerms: mergedTerms } : {}),
			...(nextNorm?.numericTolerancePct !== undefined
				? { numericTolerancePct: nextNorm.numericTolerancePct }
				: prevConstraints.numericTolerancePct !== undefined
					? { numericTolerancePct: prevConstraints.numericTolerancePct }
					: {}),
			...(nextNorm?.ageTolerance !== undefined
				? { ageTolerance: nextNorm.ageTolerance }
				: prevConstraints.ageTolerance !== undefined
					? { ageTolerance: prevConstraints.ageTolerance }
					: {}),
		};
		if (Object.keys(merged).length > 0) base.constraints = merged;
		else delete base.constraints;
	}

	if (patch.removeFormulaKeys && patch.removeFormulaKeys.length > 0 && base.formulas) {
		for (const key of patch.removeFormulaKeys) {
			delete base.formulas[key.trim()];
		}
		if (Object.keys(base.formulas).length === 0) delete base.formulas;
	}
	if (patch.formulas) {
		const normalizedFormulas = normalizeFormulas(patch.formulas);
		if (normalizedFormulas) {
			base.formulas = { ...(base.formulas ?? {}), ...normalizedFormulas };
		}
	}

	base.updatedAt = now;
	const writes: WorldFileWrite[] = [{ key: "state", content: serializeWorldState(base) }];
	if (patch.syncManifestEra !== false && patch.calendar?.currentEra?.trim()) {
		const manifest = await prepareManifestEraWrite(cwd, base.calendar.currentEra, now);
		if (manifest) writes.push(manifest);
	}
	await commitWorldFiles(cwd, writes);
	return base;
}

export async function prepareManifestEraWrite(
	cwd: string,
	currentEra: string,
	updatedAt: string,
): Promise<WorldFileWrite | null> {
	const manifestFile = join(cwd, "manifest.json");
	let text: string;
	try {
		if (!(await lstat(manifestFile)).isFile()) throw new Error("manifest.json 不是普通文件");
		text = await readFile(manifestFile, "utf8");
	} catch (error) {
		if (isMissingWorldFile(error)) return null;
		throw error;
	}
	const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown> | null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest.json 格式无效");
	if (raw.currentEra === currentEra) return null;
	raw.currentEra = currentEra;
	raw.updatedAt = updatedAt;
	if (Array.isArray(raw.branches) && raw.branches.length > 0) {
		const first = raw.branches[0];
		if (first && typeof first === "object" && !Array.isArray(first)) {
			(first as Record<string, unknown>).currentEra = currentEra;
		}
	}
	return { key: "manifest", content: `${JSON.stringify(raw, null, 2)}\n` };
}

export async function syncManifestCurrentEra(
	cwd: string,
	currentEra: string,
	updatedAt: string,
): Promise<void> {
	if (
		!(await lstat(cwd).catch((error) => {
			if (isMissingWorldFile(error)) return null;
			throw error;
		}))
	)
		return;
	await withWorldFileLock(cwd, async () => {
		const write = await prepareManifestEraWrite(cwd, currentEra, updatedAt);
		if (write) await commitWorldFiles(cwd, [write]);
	});
}

/** 格式化紧凑结构化世界状态摘要（供 wenyou_read_memory 与 wenyou_world_state(read) 返回） */
export function formatWorldStateSummary(
	state: WorldStateDocument,
	options?: { entityId?: string; kind?: WorldEntityKind; compact?: boolean },
): string {
	const lines: string[] = [];
	const eraSysDesc = state.calendar.eraSystems?.length
		? `｜历法：${state.calendar.eraSystems.map((s) => `${s.name}(+${s.offsetToBase})`).join(" / ")}`
		: "";
	const baseYearPart = state.calendar.baseYear !== undefined ? `｜基准年：${state.calendar.baseYear}` : "";
	lines.push(
		`当前纪年：${state.calendar.currentEra}（第 ${state.calendar.currentTurn} 回合${baseYearPart}${eraSysDesc}）`,
	);

	if (state.clocks.length > 0 && !options?.entityId) {
		const clockParts = state.clocks.map((c) => {
			const vis = c.visibility === "secret" ? "[暗线]" : "";
			return `${vis}${c.title} ${c.current}/${c.max}`;
		});
		lines.push(`时钟：${clockParts.join("；")}`);
	}

	const entities = Object.values(state.entities).filter((e) => {
		if (options?.entityId && e.id !== options.entityId && e.name !== options.entityId) return false;
		if (options?.kind && e.kind !== options.kind) return false;
		return true;
	});

	if (entities.length > 0) {
		lines.push("核心硬数值（以 world-state.json 为唯一真相源）：");
		const cap = options?.compact ? 20 : 100;
		for (const entity of entities.slice(0, cap)) {
			const statusTag = entity.status && entity.status !== "active" ? `[${entity.status}]` : "";
			const birthTag = entity.birthYear !== undefined ? ` 生于${entity.birthYear}` : "";
			const metricParts = Object.entries(entity.metrics).map(([k, m]) => {
				const name = m.label ? `${m.label}(${k})` : k;
				const unit = m.unit ?? "";
				const bounds =
					m.min !== undefined || m.max !== undefined ? `[${m.min ?? "-∞"}..${m.max ?? "+∞"}]` : "";
				return `${name}=${formatMetricNumber(m.value)}${unit}${bounds}`;
			});
			lines.push(
				`- ${entity.name} (${entity.id}/${entity.kind}${statusTag}${birthTag})：${metricParts.length > 0 ? metricParts.join("，") : "暂无指标"}`,
			);
		}
		if (entities.length > cap) {
			lines.push(`…（其余 ${entities.length - cap} 个实体请调 wenyou_world_state({ action: "read" }) 查阅）`);
		}
	}

	const forbidden = state.constraints?.forbiddenTerms ?? [];
	if (forbidden.length > 0 && !options?.entityId) {
		lines.push(`禁用概念约束：${forbidden.map((f) => f.term).join("、")}`);
	}

	if (!options?.compact && state.formulas && Object.keys(state.formulas).length > 0 && !options?.entityId) {
		lines.push(
			`已注册公式：${Object.entries(state.formulas)
				.map(([k, f]) => `${k}=${f.expression}`)
				.join("；")}`,
		);
	}

	return lines.join("\n");
}
