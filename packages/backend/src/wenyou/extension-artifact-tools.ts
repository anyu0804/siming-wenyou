import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { publishBriefingParams, writeCanonMarkdownParams, writePolicyDocxParams } from "./extension-schemas";
import { formatLintHintLine, type WenyouToolContext } from "./extension-tool-context";

export function registerArtifactTools(pi: ExtensionAPI, session: WenyouToolContext): void {
	const { service, cwd } = session;
	// 5. wenyou_publish_briefing
	pi.registerTool(
		defineTool({
			name: "wenyou_publish_briefing",
			label: "发布局势简报并推游标",
			annotations: { readOnlyHint: false },
			description:
				"落盘结构化三段式【进度/外交局势/情报核查】局势书（JSON+Markdown）并追加 L1 滚动台账，按 digestId / advanceUpTo / 引用范围安全推进各群汇报游标，同时自动在右侧画布切到「局势书」面板。",
			promptSnippet:
				"wenyou_publish_briefing({title, turnLabel, headline, progressItems, diplomacySummary, intelChecks, strategicJudgment, digestId?, advanceUpTo?})",
			parameters: publishBriefingParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const result = await service.publishBriefing({
					cwd: workDir,
					title: params.title,
					turnLabel: params.turnLabel,
					headline: params.headline,
					progressItems: params.progressItems,
					diplomacySummary: params.diplomacySummary,
					intelChecks: params.intelChecks,
					strategicJudgment: params.strategicJudgment,
					coveredSourceIds: params.coveredSourceIds,
					digestId: params.digestId,
					advanceUpTo: params.advanceUpTo,
					ledgerUpdates: params.ledgerUpdates,
					sessionId: session.activeSessionId,
				});
				const remainHint =
					result.remainingUnreportedCount > 0
						? `（尚余 ${result.remainingUnreportedCount} 条未汇报消息，可按需使用 wenyou_pull_qq({ mode: "digest" }) 或右侧搜索模式查阅）`
						: "";
				const lintHint = formatLintHintLine(result.lintSummary);
				return {
					content: [
						{
							type: "text",
							text: `局势书已落盘：${result.briefing.markdownPath}（编号 ${result.briefing.id}），已推进 ${result.advancedGroups.length} 个群的汇报游标，追加台账 ${result.addedLedgerCount} 条${remainHint}，右侧「局势书」画布已自动打开。${lintHint}`,
						},
					],
					details: {
						wenyouAction: "publish_briefing",
						briefingId: result.briefing.id,
						title: result.briefing.title,
						turnLabel: result.briefing.turnLabel,
						markdownPath: result.briefing.markdownPath,
						remainingUnreportedCount: result.remainingUnreportedCount,
						...(result.lintSummary ? { lintSummary: result.lintSummary } : {}),
					},
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "wenyou_write_canon_markdown",
			label: "生成设定或编年史",
			annotations: { readOnlyHint: false },
			description:
				"新建设定、实册、编年史 Markdown，自动移除 QQ 账号并保留出处。仅限 01-设定与国力实册 和 04-编年史与条约，不覆盖旧文件。",
			promptSnippet: "生成新设定、实册、编年史文件时使用 wenyou_write_canon_markdown，勿用通用 write。",
			parameters: writeCanonMarkdownParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const path = await service.writeCanonMarkdown(ctx.cwd || cwd, params.relPath, params.content);
				return { content: [{ type: "text", text: `已生成：${path}` }], details: { path } };
			},
		}),
	);

	// 6. wenyou_write_policy_docx
	pi.registerTool(
		defineTool({
			name: "wenyou_write_policy_docx",
			label: "生成国策 DOCX",
			annotations: { readOnlyHint: false },
			description:
				"将国策正文写入 03-国策与文书/*.md 并生成思源宋体 .docx 文书，同时刷新右侧「国策书案」面板。",
			promptSnippet: "wenyou_write_policy_docx({title, content, actor?, turnLabel?, serialNo?, author?})",
			parameters: writePolicyDocxParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const res = await service.writePolicyDocx({
					cwd: workDir,
					title: params.title,
					content: params.content,
					actor: params.actor,
					turnLabel: params.turnLabel,
					serialNo: params.serialNo,
					author: params.author,
					sessionId: session.activeSessionId,
				});
				if (!res.ok || !res.artifact) {
					return {
						content: [
							{
								type: "text",
								text: res.error ?? "生成国策文书失败。",
							},
						],
						details: {
							wenyouAction: "write_policy_docx_failed",
						},
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `国策文书已写出：\n- Markdown：${res.artifact.markdownPath}\n- Word 文书：${res.artifact.docxPath}（思源宋体五号 10.5pt、首行缩进 2 字符、1.25 倍行距、居中 15pt 标题）\n右侧「国策书案」画布已自动更新。`,
						},
					],
					details: {
						wenyouAction: "write_policy_docx",
						artifactId: res.artifact.id,
						title: res.artifact.title,
						turnLabel: res.artifact.turnLabel,
						markdownPath: res.artifact.markdownPath,
						docxPath: res.artifact.docxPath,
					},
				};
			},
		}),
	);
}
