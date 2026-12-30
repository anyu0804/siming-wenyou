import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
	BriefingIntelCheck,
	BriefingProgressItem,
	RollingLedgerCategory,
	SituationBriefing,
	WenyouCanvasEvent,
	WorldLintSummary,
} from "@percho/shared";
import { nextBriefingSeqNumber } from "./artifact-store";
import { atomicWriteArtifact, createQqDocumentRedactor, slugSafe } from "./artifact-write";
import { findStoredDigest } from "./digest-service";
import { evidenceSnapshot } from "./evidence-store";
import { loadCursors, refreshCursorStats, saveCursors } from "./qq-ingest";
import { loadRollingLedger, serializeRollingLedger } from "./rolling-ledger";
import { readScenarioScope, scopeScenarioEvidence } from "./scenario-scope";
import { lintWenyouWorld, summarizeLintReport } from "./world-lint";
import { commitWorldFiles } from "./world-state-transaction";

export interface PublishBriefingInput {
	cwd: string;
	title: string;
	turnLabel: string;
	headline: string;
	progressItems: BriefingProgressItem[];
	diplomacySummary: string;
	intelChecks: BriefingIntelCheck[];
	strategicJudgment: string;
	coveredSourceIds?: string[];
	digestId?: string;
	advanceUpTo?: Array<{ groupId: string; upToSourceId: string }>;
	ledgerUpdates?: Array<{
		category: RollingLedgerCategory;
		faction?: string;
		summary: string;
		sourceRefs?: string[];
	}>;
	sessionId?: string;
}

function renderBriefingMarkdown(b: SituationBriefing): string {
	const lines: string[] = [
		`# ${b.title}`,
		"",
		`> 轮次：${b.turnLabel}｜生成时间：${b.createdAt}｜编号：${b.id}`,
		"",
		`## 核心结论`,
		"",
		b.headline,
		"",
		`## 【进度】`,
		"",
	];
	for (const item of b.progressItems) {
		const refs = item.sourceRefs.length ? ` ${item.sourceRefs.map((r) => `[${r}]`).join(" ")}` : "";
		lines.push(`- **${item.title}**（${item.status}）：${item.detail}${refs}`);
	}
	lines.push("", `## 【外交局势】`, "", b.diplomacySummary, "", `## 【情报核查】`, "");
	for (const check of b.intelChecks) {
		const refs = check.sourceRefs.length ? ` ${check.sourceRefs.map((r) => `[${r}]`).join(" ")}` : "";
		lines.push(`- [${check.reliability}] **${check.claim}** — ${check.verdict}${refs}`);
	}
	lines.push("", `## 战略判断`, "", b.strategicJudgment, "");
	return lines.join("\n");
}

interface BriefingContext {
	getExposedWindow(): Set<string> | undefined;
	clearExposedWindow(): void;
	emitCanvas(event: WenyouCanvasEvent): void;
}

export async function publishBriefingLocked(input: PublishBriefingInput, context: BriefingContext) {
	const archive = (await evidenceSnapshot(input.cwd)).records;
	const redact = createQqDocumentRedactor(archive);
	const scope = await readScenarioScope(input.cwd);
	const allEvidence = scope ? scopeScenarioEvidence(archive, scope) : archive;
	if (scope) {
		const allowed = new Set(allEvidence.map((record) => record.sourceId));
		const referencedItems = [...input.progressItems, ...input.intelChecks, ...(input.ledgerUpdates ?? [])];
		const cited = [
			...(input.coveredSourceIds ?? []),
			...(input.advanceUpTo ?? []).map((entry) => entry.upToSourceId),
			...referencedItems.flatMap((item) => item.sourceRefs ?? []),
		];
		if (
			!allowed.size ||
			!cited.length ||
			referencedItems.some((item) => !item.sourceRefs?.length) ||
			cited.some((id) => !allowed.has(id))
		) {
			throw new Error("暂无本剧本出处，或引用了其他剧本的原文；未写入局势书");
		}
	}
	const briefingsDir = join(input.cwd, "02-局势简报与台账", "briefings");
	await mkdir(briefingsDir, { recursive: true });
	const nextNum = await nextBriefingSeqNumber(briefingsDir);
	const seq = String(nextNum).padStart(3, "0");
	const id = `briefing-${seq}`;
	const now = new Date().toISOString();
	const headline = redact(input.headline.trim());

	const cursors = refreshCursorStats(allEvidence, await loadCursors(input.cwd));

	const exposedWindow = context.getExposedWindow();

	const storedDigest = input.digestId ? await findStoredDigest(input.cwd, input.digestId) : null;
	const advanceUpToMap = new Map<string, string>();
	for (const entry of input.advanceUpTo ?? []) {
		if (entry?.groupId && entry.upToSourceId) {
			advanceUpToMap.set(entry.groupId, entry.upToSourceId);
		}
	}
	const hasDigestAdvance = Boolean(storedDigest && storedDigest.groups.length > 0);
	const hasAdvanceUpTo = advanceUpToMap.size > 0;
	const explicitCoveredIds = Boolean(input.coveredSourceIds && input.coveredSourceIds.length > 0);
	const explicitCovered = explicitCoveredIds || hasDigestAdvance || hasAdvanceUpTo;

	// 引用与已实际返回的原文是两种覆盖证据；不要用全量待报列表推断模型见过哪些消息。
	const referenced = new Set<string>(input.coveredSourceIds ?? []);
	for (const item of input.progressItems) for (const r of item.sourceRefs) referenced.add(r);
	for (const chk of input.intelChecks) for (const r of chk.sourceRefs) referenced.add(r);
	const implicitCoveredIds = !explicitCovered && exposedWindow ? new Set(exposedWindow) : undefined;
	if (referenced.size === 0 && implicitCoveredIds) {
		for (const sourceId of implicitCoveredIds) referenced.add(sourceId);
	}

	// 除了主动指定的 advanceUpTo，游标只推进已覆盖的连续前缀。
	// digest 快照仍是该群的安全上限，避免引用越过补抓形成的空洞。
	const advancedGroups: string[] = [];
	const coveredRanges: NonNullable<SituationBriefing["coveredRanges"]> = [];
	const byGroup = new Map<string, string[]>();
	for (const rec of allEvidence) {
		const arr = byGroup.get(rec.groupId) ?? [];
		arr.push(rec.sourceId);
		byGroup.set(rec.groupId, arr);
	}
	for (const [gid, cursor] of Object.entries(cursors)) {
		const ids = byGroup.get(gid) ?? [];
		const prevIdx = cursor.lastReportedSourceId ? ids.indexOf(cursor.lastReportedSourceId) : -1;
		const digestSnap = storedDigest?.groups.find((g) => g.groupId === gid);
		const explicitUpTo = advanceUpToMap.get(gid);

		let targetIdx = -1;
		if (digestSnap && !explicitCoveredIds && !explicitUpTo) {
			const toIdx = ids.indexOf(digestSnap.toSourceId);
			const fromIdx = digestSnap.fromSourceId ? ids.indexOf(digestSnap.fromSourceId) : -1;
			const hasEarlierUnreportedGap = Boolean(storedDigest?.since) && fromIdx > prevIdx + 1;
			if (!hasEarlierUnreportedGap && toIdx > prevIdx) {
				const coveredSet = new Set(digestSnap.rawSourceIds);
				const spanStart = prevIdx + 1;
				if (coveredSet.size > 0) {
					let contiguousIdx = prevIdx;
					for (let i = spanStart; i <= toIdx; i += 1) {
						const sourceId = ids[i];
						if (sourceId === undefined || !coveredSet.has(sourceId)) break;
						contiguousIdx = i;
					}
					targetIdx = contiguousIdx;
				} else if (toIdx - spanStart + 1 === digestSnap.rawCount) {
					targetIdx = toIdx;
				}
			}
		} else {
			// advanceUpTo 是主动确认该范围已处理，唯一允许跨过未单独覆盖的条目。
			targetIdx = Math.max(prevIdx, explicitUpTo ? ids.indexOf(explicitUpTo) : -1);
			for (let i = targetIdx + 1; i < ids.length; i += 1) {
				const sourceId = ids[i];
				if (sourceId === undefined) break;
				if (!referenced.has(sourceId) && !implicitCoveredIds?.has(sourceId)) break;
				targetIdx = i;
			}
		}

		const nextIdx = Math.max(prevIdx, targetIdx);
		const toSourceId = ids[nextIdx];
		if (toSourceId !== undefined && nextIdx > prevIdx) {
			const rangeFromIdx = prevIdx + 1;
			coveredRanges.push({
				groupId: gid,
				fromSourceId: ids[rangeFromIdx] ?? null,
				toSourceId,
				count: Math.max(0, nextIdx - rangeFromIdx + 1),
			});
			cursor.lastReportedSourceId = toSourceId;
			cursor.lastReportedAt = now;
			cursor.unreportedCount = Math.max(0, ids.length - 1 - nextIdx);
			advancedGroups.push(gid);
		} else if (prevIdx >= 0) {
			cursor.unreportedCount = Math.max(0, ids.length - 1 - prevIdx);
		}
	}
	const title = redact(input.title.trim());
	const slug = slugSafe(title);
	const jsonRel = `02-局势简报与台账/briefings/${id}-${slug}.json`;
	const mdRel = `02-局势简报与台账/briefings/${id}-${slug}.md`;

	const briefing: SituationBriefing = {
		id,
		title,
		turnLabel: redact(input.turnLabel.trim()),
		createdAt: now,
		headline,
		progressItems: input.progressItems.map((item) => ({
			...item,
			title: redact(item.title),
			detail: redact(item.detail),
		})),
		diplomacySummary: redact(input.diplomacySummary.trim()),
		intelChecks: input.intelChecks.map((item) => ({
			...item,
			claim: redact(item.claim),
			verdict: redact(item.verdict),
		})),
		strategicJudgment: redact(input.strategicJudgment.trim()),
		coveredSourceIds: [...referenced],
		...(coveredRanges.length > 0 ? { coveredRanges } : {}),
		markdownPath: mdRel,
		jsonPath: jsonRel,
	};

	let addedLedgerCount = 0;
	// Validate before publishing or advancing the cursor. A corrupt
	// ledger must never be treated as empty by a briefing append.
	const ledger = input.ledgerUpdates?.length
		? await loadRollingLedger(input.cwd, { strict: true })
		: undefined;

	await atomicWriteArtifact(join(input.cwd, jsonRel), `${JSON.stringify(briefing, null, 2)}\n`);
	await atomicWriteArtifact(join(input.cwd, mdRel), renderBriefingMarkdown(briefing));

	// 追加 L1 滚动台账，强制标记 [未定案草案]
	if (ledger && input.ledgerUpdates) {
		for (const upd of input.ledgerUpdates) {
			const tag = upd.category === "unconfirmed_draft" ? "[未定案草案]" : `[${upd.category}]`;
			ledger.push({
				id: `ledger-${randomUUID().slice(0, 8)}`,
				category: upd.category,
				tag,
				...(upd.faction ? { faction: upd.faction } : {}),
				summary:
					upd.category === "unconfirmed_draft" && !upd.summary.includes("[未定案草案]")
						? `[未定案草案] ${upd.summary.trim()}`
						: upd.summary.trim(),
				updatedAt: now,
				sourceRefs: upd.sourceRefs ?? [],
			});
			addedLedgerCount += 1;
		}
		await commitWorldFiles(input.cwd, [{ key: "ledger", content: serializeRollingLedger(ledger) }]);
	}
	await saveCursors(input.cwd, cursors);
	if (exposedWindow) {
		if (implicitCoveredIds) {
			for (const sourceId of implicitCoveredIds) exposedWindow.delete(sourceId);
		} else {
			for (const range of coveredRanges) {
				const ids = byGroup.get(range.groupId) ?? [];
				const end = ids.indexOf(range.toSourceId);
				for (let i = 0; i <= end; i += 1) {
					const sourceId = ids[i];
					if (sourceId !== undefined) exposedWindow.delete(sourceId);
				}
			}
		}
		if (exposedWindow.size === 0) context.clearExposedWindow();
	}
	const remainingUnreportedCount = Object.values(cursors).reduce((sum, c) => sum + c.unreportedCount, 0);

	context.emitCanvas({
		kind: "briefing_published",
		cwd: input.cwd,
		briefing,
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
	});

	let lintSummary: WorldLintSummary | undefined;
	try {
		lintSummary = summarizeLintReport(await lintWenyouWorld(input.cwd));
	} catch {
		// 体检提醒绝不阻断简报发布
	}

	return {
		briefing,
		advancedGroups,
		addedLedgerCount,
		remainingUnreportedCount,
		...(lintSummary ? { lintSummary } : {}),
	};
}
