import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvidenceMessageRecord, WenyouScenarioScope } from "@percho/shared";
import { evidenceSnapshot } from "./evidence-store";

/** Never infer a scenario from prose, dates, a nickname, or an embedded quotation. */
export function normalizeScenarioScope(scope: WenyouScenarioScope): WenyouScenarioScope {
	const label = scope.label.trim();
	const openingSourceId = scope.openingSourceId.trim();
	const closingSourceId = scope.closingSourceId?.trim();
	const assignedSourceIds = scope.assignedSourceIds?.map((id) => id.trim()).filter(Boolean);
	if (!label || /[【】\r\n]/.test(label) || !openingSourceId) {
		throw new Error("请填写剧本名和开本消息的出处编号");
	}
	return {
		label,
		openingSourceId,
		...(closingSourceId ? { closingSourceId } : {}),
		...(assignedSourceIds?.length ? { assignedSourceIds } : {}),
	};
}

export function scopeScenarioEvidence(
	records: readonly EvidenceMessageRecord[],
	scope: WenyouScenarioScope,
): EvidenceMessageRecord[] {
	const start = records.findIndex((rec) => rec.sourceId === scope.openingSourceId);
	const opening = records[start];
	if (!opening) return [];
	const groupId = opening.groupId;
	const end = scope.closingSourceId
		? records.findIndex((rec) => rec.sourceId === scope.closingSourceId && rec.groupId === groupId)
		: records.length - 1;
	if (end < start) return [];
	const assigned = new Set([
		scope.openingSourceId,
		...(scope.closingSourceId ? [scope.closingSourceId] : []),
		...(scope.assignedSourceIds ?? []),
	]);
	const tag = `【${scope.label}】`;
	return records
		.slice(start, end + 1)
		.filter(
			(rec) =>
				rec.groupId === groupId && (assigned.has(rec.sourceId) || rec.text.trimStart().startsWith(tag)),
		);
}

export async function readScenarioScope(cwd: string): Promise<WenyouScenarioScope | undefined> {
	const path = join(cwd, ".wenyou", "scenario-scope.json");
	if (!existsSync(path)) return undefined;
	return normalizeScenarioScope(JSON.parse(await readFile(path, "utf8")) as WenyouScenarioScope);
}

export async function scenarioEvidence(
	cwd: string,
	records: readonly EvidenceMessageRecord[],
	completeArchive = true,
): Promise<EvidenceMessageRecord[]> {
	const scope = await readScenarioScope(cwd);
	if (!scope) return [...records];
	if (completeArchive) return scopeScenarioEvidence(records, scope);
	const ids = new Set(
		scopeScenarioEvidence((await evidenceSnapshot(cwd)).records, scope).map((record) => record.sourceId),
	);
	return records.filter((record) => ids.has(record.sourceId));
}
