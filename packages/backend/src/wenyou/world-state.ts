import { randomUUID } from "node:crypto";
import { mkdir, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import type {
	RollingLedgerCategory,
	RollingLedgerEntry,
	RollingLedgerNumericChange,
	WorldCalendarState,
	WorldClockState,
	WorldConstraintRules,
	WorldEntityKind,
	WorldEntityState,
	WorldEntityStatus,
	WorldEraSystem,
	WorldForbiddenTermRule,
	WorldFormulaDef,
	WorldMetricState,
	WorldSettleOperation,
	WorldStateDocument,
} from "@percho/shared";

import {
	commitWorldFiles,
	isMissingWorldFile,
	withWorldFileLock,
	type WorldFileWrite,
} from "./world-state-transaction";

export const WORLD_STATE_FILENAME = "world-state.json";

const MAX_EXPR_LENGTH = 512;
const MAX_EXPR_TOKENS = 128;
const MAX_EXPR_DEPTH = 32;
const ROUND_SCALE = 1_000_000;

const VALID_ENTITY_KINDS = new Set<WorldEntityKind>([
	"faction",
	"character",
	"organization",
	"region",
	"other",
]);
const VALID_ENTITY_STATUSES = new Set<WorldEntityStatus>(["active", "eliminated", "deceased", "archived"]);

export function worldStatePath(cwd: string): string {
	return join(cwd, WORLD_STATE_FILENAME);
}

/** 定点舍入（保留最多 6 位小数并抹去 -0），消除 IEEE-754 0.1+0.2 尾差 */
export function roundDecimal(value: number): number {
	if (!Number.isFinite(value)) {
		throw new Error(`数值计算溢出或非有限数：${String(value)}`);
	}
	const rounded = Math.round((value + Math.sign(value) * Number.EPSILON) * ROUND_SCALE) / ROUND_SCALE;
	return Object.is(rounded, -0) ? 0 : rounded;
}

export function formatMetricNumber(value: number): string {
	const rounded = roundDecimal(value);
	return String(rounded);
}

export function formatSignedDelta(delta: number): string {
	const rounded = roundDecimal(delta);
	if (rounded > 0) return `+${rounded}`;
	return String(rounded);
}

function normalizeEraSystems(raw: unknown): WorldEraSystem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: WorldEraSystem[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Partial<WorldEraSystem>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		const name = typeof rec.name === "string" ? rec.name.trim() : "";
		const offset = Number(rec.offsetToBase);
		if (!id || !name || !Number.isFinite(offset) || seen.has(id)) continue;
		seen.add(id);
		const aliases = Array.isArray(rec.aliases)
			? rec.aliases
					.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
					.map((a) => a.trim())
			: undefined;
		out.push({
			id,
			name,
			offsetToBase: Math.trunc(offset),
			...(aliases && aliases.length > 0 ? { aliases } : {}),
		});
	}
	return out.length > 0 ? out : undefined;
}

function normalizeMetricState(raw: unknown): WorldMetricState | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return { value: roundDecimal(raw) };
	}
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Partial<WorldMetricState>;
	const val = Number(rec.value);
	if (!Number.isFinite(val)) return null;
	const min =
		rec.min !== undefined && Number.isFinite(Number(rec.min)) ? roundDecimal(Number(rec.min)) : undefined;
	const max =
		rec.max !== undefined && Number.isFinite(Number(rec.max)) ? roundDecimal(Number(rec.max)) : undefined;
	return {
		value: roundDecimal(val),
		...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
		...(typeof rec.unit === "string" && rec.unit.trim() ? { unit: rec.unit.trim() } : {}),
		...(min !== undefined ? { min } : {}),
		...(max !== undefined ? { max } : {}),
	};
}

function normalizeEntity(id: string, raw: unknown): WorldEntityState | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Partial<WorldEntityState>;
	const cleanId = (typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : id).trim();
	const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : cleanId;
	if (!cleanId || !name) return null;
	const kind: WorldEntityKind =
		typeof rec.kind === "string" && VALID_ENTITY_KINDS.has(rec.kind as WorldEntityKind)
			? (rec.kind as WorldEntityKind)
			: "other";
	const status: WorldEntityStatus | undefined =
		typeof rec.status === "string" && VALID_ENTITY_STATUSES.has(rec.status as WorldEntityStatus)
			? (rec.status as WorldEntityStatus)
			: undefined;
	const metrics: Record<string, WorldMetricState> = {};
	if (rec.metrics && typeof rec.metrics === "object" && !Array.isArray(rec.metrics)) {
		for (const [k, v] of Object.entries(rec.metrics)) {
			const cleanKey = k.trim();
			if (!cleanKey) continue;
			const norm = normalizeMetricState(v);
			if (norm) metrics[cleanKey] = norm;
		}
	}
	const aliases = Array.isArray(rec.aliases)
		? [
				...new Set(
					rec.aliases
						.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
						.map((a) => a.trim()),
				),
			]
		: undefined;
	const tags = Array.isArray(rec.tags)
		? [
				...new Set(
					rec.tags
						.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
						.map((t) => t.trim()),
				),
			]
		: undefined;
	const sourceRefs = Array.isArray(rec.sourceRefs)
		? [
				...new Set(
					rec.sourceRefs
						.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
						.map((r) => r.trim()),
				),
			]
		: undefined;
	const birthYear =
		rec.birthYear !== undefined && Number.isFinite(Number(rec.birthYear))
			? Math.trunc(Number(rec.birthYear))
			: undefined;
	return {
		id: cleanId,
		kind,
		name,
		...(aliases && aliases.length > 0 ? { aliases } : {}),
		...(status ? { status } : {}),
		...(birthYear !== undefined ? { birthYear } : {}),
		metrics,
		...(tags && tags.length > 0 ? { tags } : {}),
		...(typeof rec.notes === "string" && rec.notes.trim() ? { notes: rec.notes.trim() } : {}),
		...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
	};
}

function normalizeClocks(raw: unknown): WorldClockState[] {
	if (!Array.isArray(raw)) return [];
	const out: WorldClockState[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Partial<WorldClockState>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		const title = typeof rec.title === "string" ? rec.title.trim() : "";
		const current = Number(rec.current);
		const max = Number(rec.max);
		if (!id || !title || !Number.isFinite(current) || !Number.isFinite(max) || seen.has(id)) continue;
		seen.add(id);
		const sourceRefs = Array.isArray(rec.sourceRefs)
			? rec.sourceRefs
					.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
					.map((r) => r.trim())
			: undefined;
		out.push({
			id,
			title,
			current: roundDecimal(current),
			max: roundDecimal(max),
			...(rec.visibility === "public" || rec.visibility === "secret" ? { visibility: rec.visibility } : {}),
			...(typeof rec.note === "string" && rec.note.trim() ? { note: rec.note.trim() } : {}),
			...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
		});
	}
	return out;
}

function normalizeConstraints(raw: unknown): WorldConstraintRules | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Partial<WorldConstraintRules>;
	const forbiddenTerms: WorldForbiddenTermRule[] = [];
	const seenTerms = new Set<string>();
	if (Array.isArray(rec.forbiddenTerms)) {
		for (const item of rec.forbiddenTerms) {
			if (!item || typeof item !== "object") continue;
			const rule = item as Partial<WorldForbiddenTermRule>;
			const term = typeof rule.term === "string" ? rule.term.trim() : "";
			if (!term || seenTerms.has(term)) continue;
			seenTerms.add(term);
			forbiddenTerms.push({
				term,
				reason:
					typeof rule.reason === "string" && rule.reason.trim() ? rule.reason.trim() : `禁用概念「${term}」`,
				...(typeof rule.allowPattern === "string" && rule.allowPattern.trim()
					? { allowPattern: rule.allowPattern.trim() }
					: {}),
				...(rule.severity === "warning" || rule.severity === "error" ? { severity: rule.severity } : {}),
			});
		}
	}
	const numericTolerancePct =
		rec.numericTolerancePct !== undefined && Number.isFinite(Number(rec.numericTolerancePct))
			? Math.max(0, roundDecimal(Number(rec.numericTolerancePct)))
			: undefined;
	const ageTolerance =
		rec.ageTolerance !== undefined && Number.isFinite(Number(rec.ageTolerance))
			? Math.max(0, Math.trunc(Number(rec.ageTolerance)))
			: undefined;
	if (forbiddenTerms.length === 0 && numericTolerancePct === undefined && ageTolerance === undefined) {
		return undefined;
	}
	return {
		...(forbiddenTerms.length > 0 ? { forbiddenTerms } : {}),
		...(numericTolerancePct !== undefined ? { numericTolerancePct } : {}),
		...(ageTolerance !== undefined ? { ageTolerance } : {}),
	};
}

function normalizeFormulas(raw: unknown): Record<string, WorldFormulaDef> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, WorldFormulaDef> = {};
	for (const [key, val] of Object.entries(raw)) {
		const cleanKey = key.trim();
		if (!cleanKey) continue;
		if (typeof val === "string" && val.trim()) {
			out[cleanKey] = { expression: val.trim() };
			continue;
		}
		if (val && typeof val === "object") {
			const rec = val as Partial<WorldFormulaDef>;
			if (typeof rec.expression === "string" && rec.expression.trim()) {
				out[cleanKey] = {
					...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
					expression: rec.expression.trim(),
					...(typeof rec.description === "string" && rec.description.trim()
						? { description: rec.description.trim() }
						: {}),
				};
			}
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeWorldStateDocument(raw: unknown, fallbackEra = "第一回合"): WorldStateDocument {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const rawCal =
		rec.calendar && typeof rec.calendar === "object" ? (rec.calendar as Partial<WorldCalendarState>) : {};
	const currentTurn =
		rawCal.currentTurn !== undefined && Number.isFinite(Number(rawCal.currentTurn))
			? Math.max(0, Math.trunc(Number(rawCal.currentTurn)))
			: 1;
	const currentEra =
		typeof rawCal.currentEra === "string" && rawCal.currentEra.trim()
			? rawCal.currentEra.trim()
			: fallbackEra;
	const baseYear =
		rawCal.baseYear !== undefined && Number.isFinite(Number(rawCal.baseYear))
			? Math.trunc(Number(rawCal.baseYear))
			: undefined;
	const eraSystems = normalizeEraSystems(rawCal.eraSystems);

	const entities: Record<string, WorldEntityState> = {};
	if (rec.entities && typeof rec.entities === "object" && !Array.isArray(rec.entities)) {
		for (const [id, val] of Object.entries(rec.entities)) {
			const normalized = normalizeEntity(id, val);
			if (normalized) entities[normalized.id] = normalized;
		}
	} else if (Array.isArray(rec.entities)) {
		for (const val of rec.entities) {
			if (val && typeof val === "object" && typeof (val as { id?: unknown }).id === "string") {
				const normalized = normalizeEntity((val as { id: string }).id, val);
				if (normalized) entities[normalized.id] = normalized;
			}
		}
	}

	const clocks = normalizeClocks(rec.clocks);
	const constraints = normalizeConstraints(rec.constraints);
	const formulas = normalizeFormulas(rec.formulas);

	return {
		schemaVersion: 1,
		updatedAt:
			typeof rec.updatedAt === "string" && rec.updatedAt.trim()
				? rec.updatedAt.trim()
				: new Date().toISOString(),
		calendar: {
			currentTurn,
			currentEra,
			...(baseYear !== undefined ? { baseYear } : {}),
			...(eraSystems ? { eraSystems } : {}),
		},
		clocks,
		entities,
		...(constraints ? { constraints } : {}),
		...(formulas ? { formulas } : {}),
	};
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

// ---------- 零 eval 安全数学表达式求值器 ----------

type ExprToken =
	| { kind: "number"; value: number }
	| { kind: "ident"; value: string }
	| { kind: "op"; value: "+" | "-" | "*" | "/" }
	| { kind: "lparen" }
	| { kind: "rparen" }
	| { kind: "comma" };

function tokenizeFormula(expr: string): ExprToken[] {
	const trimmed = expr.trim();
	if (!trimmed) throw new Error("公式表达式不能为空");
	if (trimmed.length > MAX_EXPR_LENGTH) {
		throw new Error(`公式表达式过长（上限 ${MAX_EXPR_LENGTH} 字符）`);
	}

	const tokens: ExprToken[] = [];
	let i = 0;
	while (i < trimmed.length) {
		const ch = trimmed[i]!;
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (tokens.length >= MAX_EXPR_TOKENS) {
			throw new Error(`公式词法单元超过上限（${MAX_EXPR_TOKENS}）`);
		}
		if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < trimmed.length && /\d/.test(trimmed[i + 1]!))) {
			let end = i;
			let seenDot = false;
			while (end < trimmed.length) {
				const c = trimmed[end]!;
				if (c >= "0" && c <= "9") {
					end += 1;
				} else if (c === "." && !seenDot) {
					seenDot = true;
					end += 1;
				} else {
					break;
				}
			}
			const rawNum = trimmed.slice(i, end);
			const num = Number(rawNum);
			if (!Number.isFinite(num)) throw new Error(`非法数字字面量：${rawNum}`);
			tokens.push({ kind: "number", value: num });
			i = end;
			continue;
		}
		if (/[A-Za-z_\u4e00-\u9fa5]/.test(ch)) {
			let end = i + 1;
			while (end < trimmed.length && /[A-Za-z0-9_.\u4e00-\u9fa5]/.test(trimmed[end]!)) {
				end += 1;
			}
			tokens.push({ kind: "ident", value: trimmed.slice(i, end) });
			i = end;
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
			tokens.push({ kind: "op", value: ch });
			i += 1;
			continue;
		}
		if (ch === "(") {
			tokens.push({ kind: "lparen" });
			i += 1;
			continue;
		}
		if (ch === ")") {
			tokens.push({ kind: "rparen" });
			i += 1;
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma" });
			i += 1;
			continue;
		}
		throw new Error(`公式包含不支持的字符「${ch}」（仅支持四则运算、括号、变量与白名单数学函数）`);
	}
	return tokens;
}

const SAFE_MATH_FUNCTIONS: Readonly<Record<string, (args: number[]) => number>> = {
	min: (args) => {
		if (args.length < 1) throw new Error("min() 至少需要 1 个参数");
		return Math.min(...args);
	},
	max: (args) => {
		if (args.length < 1) throw new Error("max() 至少需要 1 个参数");
		return Math.max(...args);
	},
	clamp: (args) => {
		if (args.length !== 3) throw new Error("clamp(x, min, max) 需要 3 个参数");
		const [x, lo, hi] = args as [number, number, number];
		if (lo > hi) throw new Error(`clamp 下限(${lo})大于上限(${hi})`);
		return Math.min(hi, Math.max(lo, x));
	},
	round: (args) => {
		if (args.length < 1 || args.length > 2) throw new Error("round(x, digits?) 需要 1～2 个参数");
		const x = args[0]!;
		const digits = args[1] !== undefined ? Math.max(0, Math.min(6, Math.trunc(args[1]))) : 0;
		const factor = 10 ** digits;
		return Math.round((x + Math.sign(x) * Number.EPSILON) * factor) / factor;
	},
	floor: (args) => {
		if (args.length !== 1) throw new Error("floor(x) 需要 1 个参数");
		return Math.floor(args[0]!);
	},
	ceil: (args) => {
		if (args.length !== 1) throw new Error("ceil(x) 需要 1 个参数");
		return Math.ceil(args[0]!);
	},
	abs: (args) => {
		if (args.length !== 1) throw new Error("abs(x) 需要 1 个参数");
		return Math.abs(args[0]!);
	},
};

/**
 * 零 eval / 零 Function 的确定性递归下降数学表达式求值器：
 * 支持 + - * / ( )、一元正负号、变量字典与 min/max/clamp/round/floor/ceil/abs。
 */
export function evaluateFormulaExpression(
	expression: string,
	variables: ReadonlyMap<string, number>,
): number {
	const tokens = tokenizeFormula(expression);
	let pos = 0;

	const peek = (): ExprToken | undefined => tokens[pos];
	const consume = (): ExprToken | undefined => tokens[pos++];

	const parseExpression = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式括号嵌套层数过深");
		let left = parseTerm(depth + 1);
		while (true) {
			const tok = peek();
			if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
				consume();
				const right = parseTerm(depth + 1);
				left = tok.value === "+" ? roundDecimal(left + right) : roundDecimal(left - right);
			} else {
				break;
			}
		}
		return left;
	};

	const parseTerm = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		let left = parseUnary(depth + 1);
		while (true) {
			const tok = peek();
			if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
				consume();
				const right = parseUnary(depth + 1);
				if (tok.value === "/") {
					if (right === 0) throw new Error("公式计算出现除以 0");
					left = roundDecimal(left / right);
				} else {
					left = roundDecimal(left * right);
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseUnary = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		const tok = peek();
		if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
			consume();
			const val = parseUnary(depth + 1);
			return tok.value === "-" ? roundDecimal(-val) : val;
		}
		return parsePrimary(depth + 1);
	};

	const parsePrimary = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		const tok = consume();
		if (!tok) throw new Error("公式意外结束，缺少操作数");
		if (tok.kind === "number") return roundDecimal(tok.value);
		if (tok.kind === "lparen") {
			const inner = parseExpression(depth + 1);
			const close = consume();
			if (close?.kind !== "rparen") throw new Error("公式缺少右括号 )");
			return inner;
		}
		if (tok.kind === "ident") {
			if (peek()?.kind === "lparen") {
				consume(); // consume "("
				const fnName = tok.value.toLowerCase();
				const fn = Object.hasOwn(SAFE_MATH_FUNCTIONS, fnName) ? SAFE_MATH_FUNCTIONS[fnName] : undefined;
				if (!fn) {
					throw new Error(`公式包含未授权函数「${tok.value}」（仅允许 min/max/clamp/round/floor/ceil/abs）`);
				}
				const args: number[] = [];
				if (peek()?.kind !== "rparen") {
					while (true) {
						args.push(parseExpression(depth + 1));
						if (peek()?.kind === "comma") {
							consume();
							continue;
						}
						break;
					}
				}
				const close = consume();
				if (close?.kind !== "rparen") throw new Error(`函数 ${tok.value}() 缺少右括号 )`);
				return roundDecimal(fn(args));
			}
			const resolved = variables.get(tok.value);
			if (resolved === undefined) {
				throw new Error(`公式变量「${tok.value}」未定义（请检查指标名或通过 vars 传入）`);
			}
			return roundDecimal(resolved);
		}
		throw new Error(`公式语法错误：意外标记 ${tok.kind}`);
	};

	const result = parseExpression(0);
	if (pos < tokens.length) {
		throw new Error(`公式尾端存在多余内容（第 ${pos + 1} 个标记起无法解析）`);
	}
	return roundDecimal(result);
}

// ---------- 确定性数值结算与台账生成 ----------

function sanitizeIdentifier(raw: string): string {
	return raw.replace(/[^A-Za-z0-9_\u4e00-\u9fa5]+/g, "_");
}

function buildFormulaVariableMap(
	state: WorldStateDocument,
	targetEntity: WorldEntityState | null,
	currentValue: number,
	extraVars?: Record<string, number>,
): Map<string, number> {
	const vars = new Map<string, number>();
	vars.set("current", roundDecimal(currentValue));
	vars.set("self", roundDecimal(currentValue));
	vars.set("turn", state.calendar.currentTurn);
	if (state.calendar.baseYear !== undefined) {
		vars.set("baseYear", state.calendar.baseYear);
	}

	// 全局实体与时钟指标（用下划线安全标识和原 ID 点号两套键注入）
	for (const entity of Object.values(state.entities)) {
		const safeId = sanitizeIdentifier(entity.id);
		for (const [mKey, mVal] of Object.entries(entity.metrics)) {
			vars.set(`${safeId}.${mKey}`, roundDecimal(mVal.value));
			vars.set(`${entity.id}.${mKey}`, roundDecimal(mVal.value));
		}
	}
	for (const clock of state.clocks) {
		const safeId = sanitizeIdentifier(clock.id);
		vars.set(`clock.${safeId}`, roundDecimal(clock.current));
		vars.set(`clock.${clock.id}`, roundDecimal(clock.current));
	}

	// 当前目标实体的全部指标直接以裸指标名注入（如 treasury, hp, influence）
	if (targetEntity) {
		for (const [mKey, mVal] of Object.entries(targetEntity.metrics)) {
			vars.set(mKey, roundDecimal(mVal.value));
		}
	}

	// 显式传入的临时变量优先级最高
	if (extraVars) {
		for (const [k, v] of Object.entries(extraVars)) {
			const num = Number(v);
			if (!Number.isFinite(num)) throw new Error(`结算变量「${k}」不是有效数字`);
			vars.set(k.trim(), roundDecimal(num));
		}
	}
	return vars;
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

	for (let idx = 0; idx < input.operations.length; idx += 1) {
		const op = input.operations[idx]!;
		const targetKind = op.targetKind ?? "entity";
		const targetId = op.targetId.trim();
		if (!targetId) {
			throw new Error(`第 ${idx + 1} 条结算操作缺少 targetId`);
		}

		if (targetKind === "clock") {
			const clock = nextState.clocks.find((c) => c.id === targetId);
			if (!clock) {
				throw new Error(`未在 world-state.json 中找到时钟「${targetId}」`);
			}
			const before = roundDecimal(clock.current);
			const { rawAfter, expressionUsed } = evaluateSingleOperation(op, nextState, null, before, idx);
			const clampedAfter = roundDecimal(Math.min(clock.max, Math.max(0, rawAfter)));
			const clamped = clampedAfter !== rawAfter;
			clock.current = clampedAfter;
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
		const { rawAfter, expressionUsed } = evaluateSingleOperation(op, nextState, entity, before, idx);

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
			const vars = buildFormulaVariableMap(state, entity, before, op.vars);
			const result = evaluateFormulaExpression(resolvedExpr, vars);
			return { rawAfter: result, expressionUsed: formulaDef ? `${rawExpr}: ${resolvedExpr}` : resolvedExpr };
		}
		default:
			throw new Error(`不支持的结算运算类型：${String(op.op)}`);
	}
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
