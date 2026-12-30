import type { WenyouWeightMode, WorldLintSummary } from "@percho/shared";
import type { WenyouService } from "./service";

export interface WenyouToolContext {
	service: WenyouService;
	cwd: string;
	currentWeightMode: () => WenyouWeightMode;
	readonly activeSessionId: string | undefined;
}

export function formatLintHintLine(summary?: WorldLintSummary): string {
	if (!summary || summary.ok) return "";
	return `\n[世界观体检提醒] 当前工作区检出 ${summary.errorCount} 个错误、${summary.warningCount} 个警告（共扫描 ${summary.scannedFiles} 份档案），建议调用 wenyou_lint_world 查看明细。`;
}
