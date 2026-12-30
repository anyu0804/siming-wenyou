import type {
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
	WorldStateDocument,
} from "@percho/shared";
import { roundDecimal } from "./world-numbers";

const VALID_ENTITY_KINDS = new Set<WorldEntityKind>([
	"faction",
	"character",
	"organization",
	"region",
	"other",
]);
const VALID_ENTITY_STATUSES = new Set<WorldEntityStatus>(["active", "eliminated", "deceased", "archived"]);

export function normalizeEraSystems(raw: unknown): WorldEraSystem[] | undefined {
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

export function normalizeEntity(id: string, raw: unknown): WorldEntityState | null {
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

export function normalizeClocks(raw: unknown): WorldClockState[] {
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

export function normalizeConstraints(raw: unknown): WorldConstraintRules | undefined {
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

export function normalizeFormulas(raw: unknown): Record<string, WorldFormulaDef> | undefined {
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
