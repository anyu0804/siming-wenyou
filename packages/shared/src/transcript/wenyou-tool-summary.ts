/**
 * 文游工具结构化展示摘要（供实时流与 JSONL 历史回放共用，渲染去工程化的宣纸 Agent 工具行与产物条）。
 * 严格白名单提取安全展示字段，不保存群聊全文、地图工程大对象、DOCX 字节或绝对工作区路径。
 */
export type WenyouToolSummary =
	| {
			action: "init_campaign";
			worldTitle?: string;
	  }
	| {
			action: "pull_qq";
			mode?: "auto" | "raw" | "digest";
			digestId?: string;
			newlyIngested?: number;
			unreportedCount?: number;
			keptUnitCount?: number;
			noiseFilteredCount?: number;
	  }
	| {
			action: "lookup_source";
			sourceId?: string;
			found?: boolean;
			count?: number;
			totalMatched?: number;
			totalGroupMessages?: number;
	  }
	| {
			action: "read_memory";
			detail?: "index" | "brief" | "full";
			briefingCount?: number;
			ledgerCount?: number;
			canonDocCount?: number;
	  }
	| {
			action: "publish_briefing";
			briefingId?: string;
			title?: string;
			turnLabel?: string;
			markdownPath?: string;
			remainingUnreportedCount?: number;
			lintErrors?: number;
			lintWarnings?: number;
	  }
	| {
			action: "write_canon_markdown";
			path?: string;
	  }
	| {
			action: "write_policy_docx";
			artifactId?: string;
			title?: string;
			turnLabel?: string;
			markdownPath?: string;
			docxPath?: string;
			failed?: boolean;
	  }
	| {
			action: "open_maps";
			mode?: string;
			mapCount?: number;
			snapshotCount?: number;
	  }
	| {
			action: "inspect_map";
			subAction?: string;
			relPath?: string;
			stateCount?: number;
			burgCount?: number;
			unitCount?: number;
	  }
	| {
			action: "world_state";
			ok?: boolean;
			subAction?: string;
			currentTurn?: number;
			currentEra?: string;
			entityCount?: number;
			clockCount?: number;
			dryRun?: boolean;
			changeCount?: number;
			lintErrors?: number;
			lintWarnings?: number;
	  }
	| {
			action: "lint_world";
			ok?: boolean;
			errorCount?: number;
			warningCount?: number;
			infoCount?: number;
			scannedFiles?: number;
			hasWorldState?: boolean;
	  };

// 标识符、路径必须完整保留供跳转使用。仅展示文案指定码点上限。
function str(value: unknown, maxLen?: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (maxLen === undefined || trimmed.length <= maxLen) return trimmed;
	let prefix = "";
	let count = 0;
	for (const point of trimmed) {
		if (count++ === maxLen) return `${prefix}…`;
		prefix += point;
	}
	return trimmed;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function lintCounts(raw: unknown): { lintErrors?: number; lintWarnings?: number } {
	if (!raw || typeof raw !== "object") return {};
	const rec = raw as Record<string, unknown>;
	const lintErrors = num(rec.errorCount);
	const lintWarnings = num(rec.warningCount);
	return {
		...(lintErrors !== undefined ? { lintErrors } : {}),
		...(lintWarnings !== undefined ? { lintWarnings } : {}),
	};
}

/** 从工具 result.details 提取白名单文游展示摘要；非文游工具或无有效字段时返回 undefined */
export function extractWenyouToolSummary(toolName: string, details: unknown): WenyouToolSummary | undefined {
	if (!toolName.startsWith("wenyou_")) return undefined;
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	const action = str(d.wenyouAction, 48);

	if (toolName === "wenyou_init_campaign" || action === "init_campaign") {
		const worldTitle = str(d.worldTitle, 80);
		return { action: "init_campaign", ...(worldTitle ? { worldTitle } : {}) };
	}

	if (toolName === "wenyou_pull_qq" || action === "pull_qq" || action === "pull_qq_digest") {
		const modeRaw = str(d.mode, 16);
		const mode = modeRaw === "auto" || modeRaw === "raw" || modeRaw === "digest" ? modeRaw : undefined;
		const digestId = str(d.digestId);
		const newlyIngested = num(d.newlyIngested);
		const unreportedCount = num(d.unreportedCount);
		const keptUnitCount = num(d.keptUnitCount);
		const noiseFilteredCount = num(d.noiseFilteredCount);
		return {
			action: "pull_qq",
			...(mode ? { mode } : {}),
			...(digestId ? { digestId } : {}),
			...(newlyIngested !== undefined ? { newlyIngested } : {}),
			...(unreportedCount !== undefined ? { unreportedCount } : {}),
			...(keptUnitCount !== undefined ? { keptUnitCount } : {}),
			...(noiseFilteredCount !== undefined ? { noiseFilteredCount } : {}),
		};
	}

	if (toolName === "wenyou_lookup_source" || action === "lookup_source" || action === "search_source") {
		const sourceId = str(d.sourceId);
		const found = bool(d.found);
		const count = num(d.count) ?? num(d.matchedCount);
		const totalMatched = num(d.totalMatched);
		const totalGroupMessages = num(d.totalGroupMessages);
		return {
			action: "lookup_source",
			...(sourceId ? { sourceId } : {}),
			...(found !== undefined ? { found } : {}),
			...(count !== undefined ? { count } : {}),
			...(totalMatched !== undefined ? { totalMatched } : {}),
			...(totalGroupMessages !== undefined ? { totalGroupMessages } : {}),
		};
	}

	if (toolName === "wenyou_read_memory" || action === "read_memory") {
		const detailRaw = str(d.detail, 16);
		const detail =
			detailRaw === "index" || detailRaw === "brief" || detailRaw === "full" ? detailRaw : undefined;
		const briefingCount = num(d.briefingCount);
		const ledgerCount = num(d.ledgerCount);
		const canonDocCount = num(d.canonDocCount);
		return {
			action: "read_memory",
			...(detail ? { detail } : {}),
			...(briefingCount !== undefined ? { briefingCount } : {}),
			...(ledgerCount !== undefined ? { ledgerCount } : {}),
			...(canonDocCount !== undefined ? { canonDocCount } : {}),
		};
	}

	if (toolName === "wenyou_publish_briefing" || action === "publish_briefing") {
		const briefingId = str(d.briefingId);
		const title = str(d.title, 100);
		const turnLabel = str(d.turnLabel, 48);
		const markdownPath = str(d.markdownPath);
		const remainingUnreportedCount = num(d.remainingUnreportedCount);
		return {
			action: "publish_briefing",
			...(briefingId ? { briefingId } : {}),
			...(title ? { title } : {}),
			...(turnLabel ? { turnLabel } : {}),
			...(markdownPath ? { markdownPath } : {}),
			...(remainingUnreportedCount !== undefined ? { remainingUnreportedCount } : {}),
			...lintCounts(d.lintSummary),
		};
	}

	if (toolName === "wenyou_write_canon_markdown" || action === "write_canon_markdown") {
		const path = str(d.path);
		return { action: "write_canon_markdown", ...(path ? { path } : {}) };
	}

	if (
		toolName === "wenyou_write_policy_docx" ||
		action === "write_policy_docx" ||
		action === "write_policy_docx_failed"
	) {
		const artifactId = str(d.artifactId);
		const title = str(d.title, 100);
		const turnLabel = str(d.turnLabel, 48);
		const markdownPath = str(d.markdownPath);
		const docxPath = str(d.docxPath);
		const failed = action === "write_policy_docx_failed" || d.ok === false;
		return {
			action: "write_policy_docx",
			...(artifactId ? { artifactId } : {}),
			...(title ? { title } : {}),
			...(turnLabel ? { turnLabel } : {}),
			...(markdownPath ? { markdownPath } : {}),
			...(docxPath ? { docxPath } : {}),
			...(failed ? { failed: true } : {}),
		};
	}

	if (toolName === "wenyou_open_maps" || action === "open_maps") {
		const mode = str(d.mode, 32);
		const mapCount = num(d.mapCount);
		const snapshotCount = num(d.snapshotCount);
		return {
			action: "open_maps",
			...(mode ? { mode } : {}),
			...(mapCount !== undefined ? { mapCount } : {}),
			...(snapshotCount !== undefined ? { snapshotCount } : {}),
		};
	}

	if (toolName === "wenyou_inspect_map" || action === "inspect_map") {
		const subAction = str(d.action, 32);
		const relPath = str(d.relPath);
		const stateCount = num(d.stateCount);
		const burgCount = num(d.burgCount);
		const unitCount = num(d.unitCount);
		return {
			action: "inspect_map",
			...(subAction ? { subAction } : {}),
			...(relPath ? { relPath } : {}),
			...(stateCount !== undefined ? { stateCount } : {}),
			...(burgCount !== undefined ? { burgCount } : {}),
			...(unitCount !== undefined ? { unitCount } : {}),
		};
	}

	if (toolName === "wenyou_world_state" || action === "world_state") {
		const ok = bool(d.ok);
		const subAction = str(d.action, 32);
		const currentTurn = num(d.currentTurn);
		const currentEra = str(d.currentEra, 48);
		const entityCount = num(d.entityCount);
		const clockCount = num(d.clockCount);
		const dryRun = bool(d.dryRun);
		const changeCount = num(d.changeCount);
		return {
			action: "world_state",
			...(ok !== undefined ? { ok } : {}),
			...(subAction ? { subAction } : {}),
			...(currentTurn !== undefined ? { currentTurn } : {}),
			...(currentEra ? { currentEra } : {}),
			...(entityCount !== undefined ? { entityCount } : {}),
			...(clockCount !== undefined ? { clockCount } : {}),
			...(dryRun !== undefined ? { dryRun } : {}),
			...(changeCount !== undefined ? { changeCount } : {}),
			...lintCounts(d.lintSummary),
		};
	}

	if (toolName === "wenyou_lint_world" || action === "lint_world") {
		const ok = bool(d.ok);
		const errorCount = num(d.errorCount);
		const warningCount = num(d.warningCount);
		const infoCount = num(d.infoCount);
		const scannedFiles = num(d.scannedFiles);
		const hasWorldState = bool(d.hasWorldState);
		return {
			action: "lint_world",
			...(ok !== undefined ? { ok } : {}),
			...(errorCount !== undefined ? { errorCount } : {}),
			...(warningCount !== undefined ? { warningCount } : {}),
			...(infoCount !== undefined ? { infoCount } : {}),
			...(scannedFiles !== undefined ? { scannedFiles } : {}),
			...(hasWorldState !== undefined ? { hasWorldState } : {}),
		};
	}

	return undefined;
}
