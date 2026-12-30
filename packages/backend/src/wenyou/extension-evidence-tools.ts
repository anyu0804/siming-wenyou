import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { initCampaignParams, lookupSourceParams, pullQqParams, readMemoryParams } from "./extension-schemas";
import type { WenyouToolContext } from "./extension-tool-context";
import { DEFAULT_PULL_EXPOSURE_LIMIT } from "./service";
import { formatWorldStateSummary } from "./world-state";

export function registerEvidenceTools(pi: ExtensionAPI, session: WenyouToolContext): void {
	const { service, cwd, currentWeightMode } = session;
	// 1. wenyou_init_campaign（轻量模式下若工作区已有 manifest.json 则跳过注册以节省工具 schema 开销）
	if (!(currentWeightMode() === "light" && existsSync(join(cwd, "manifest.json")))) {
		pi.registerTool(
			defineTool({
				name: "wenyou_init_campaign",
				label: "初始化文游工作区",
				annotations: { readOnlyHint: false, idempotentHint: true },
				description:
					"在当前项目目录初始化标准司命 (Siming) 文游战役目录结构（00-群聊收集 至 05-沙盘与图集、private、.wenyou 及 manifest.json）。",
				promptSnippet: "wenyou_init_campaign({worldTitle?, currentEra?})",
				parameters: initCampaignParams,
				execute: async (_id, params, _sig, _upd, ctx) => {
					const workDir = ctx.cwd || cwd;
					const overview = await service.initCampaign(workDir, {
						worldTitle: params.worldTitle,
						currentEra: params.currentEra,
						sessionId: session.activeSessionId,
					});
					return {
						content: [
							{
								type: "text",
								text: `已初始化文游工作区「${overview.worldTitle}」（轮次：${overview.currentEra ?? "未定"}），标准目录 00~05 与工作区元数据已就绪。`,
							},
						],
						details: { wenyouAction: "init_campaign", worldTitle: overview.worldTitle },
					};
				},
			}),
		);
	}

	// 2. wenyou_pull_qq
	pi.registerTool(
		defineTool({
			name: "wenyou_pull_qq",
			label: "增量拉取 QQ 群聊",
			annotations: { readOnlyHint: false, idempotentHint: true },
			description:
				"增量拉取已绑定本机 QQ 群与 00-群聊收集/ 群聊记录并按指纹幂等入库 L0；未汇报 <=80 条直接返回原样消息，>80 条在 auto/digest 模式下单次生成预提纯史料包与 digestId，避免循环拉取。",
			promptSnippet:
				"wenyou_pull_qq({groupId?, mode?, since?, until?, maxMessages?, historyLimit?, backfill?})",
			parameters: pullQqParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const res = await service.pullQq(workDir, params.groupId, session.activeSessionId, {
					historyLimit: params.historyLimit,
					backfill: params.backfill,
					since: params.since,
					until: params.until,
				});
				const cursorLines = res.cursors.map(
					(c) =>
						`- ${c.groupName} (${c.groupId}/${c.role}): 总入库 ${c.totalIngested}，未汇报 ${c.unreportedCount}（已报至 ${c.lastReportedSourceId ?? "无"}）`,
				);
				const requestedMode = params.mode ?? "auto";
				const useDigest =
					requestedMode === "digest" ||
					(requestedMode === "auto" && res.unreportedMessages.length > DEFAULT_PULL_EXPOSURE_LIMIT);

				if (useDigest) {
					const weightMode = currentWeightMode();
					const digest = await service.buildDigestForMessages(workDir, res.unreportedMessages, {
						mode: weightMode,
						since: params.since,
						until: params.until,
					});
					const summaryLines = [
						`增量采集完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（其中本机 NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，跳过重复 ${res.skippedDuplicates} 条，总证据 ${res.totalEvidenceCount} 条，本次未汇报范围 ${res.unreportedMessages.length} 条。`,
						...(res.ntqqWarning ? [`[本机 NTQQ 提示] ${res.ntqqWarning}`] : []),
						"",
						"各群游标：",
						...(cursorLines.length
							? cursorLines
							: ["（暂无群聊记录，可在右侧「局势书与台账」绑定本机 QQ 群或将聊天记录放入 00-群聊收集/）"]),
						"",
					];
					if (digest.digestId) {
						summaryLines.push(
							`已自动生成预提纯史料包（mode=${digest.mode}，digestId="${digest.digestId}"，原始 ${digest.rawMessageCount} 条 → 滤水 ${digest.noiseFilteredCount} 条 → 精华 ${digest.keptUnitCount} 单元，约 ${digest.estimatedTokensDs} DS tokens / ${digest.estimatedTokensOai} OAI tokens）：`,
							"",
							digest.digestText,
							"",
							`提示：发布局势简报时直接传入 digestId: "${digest.digestId}" 即可按快照一次性安全推进本批已覆盖各群游标。`,
						);
					} else {
						summaryLines.push(digest.emptyReason ?? "本次未汇报范围内暂无有效史料消息。");
					}
					return {
						content: [{ type: "text", text: summaryLines.join("\n") }],
						details: {
							wenyouAction: "pull_qq",
							mode: "digest",
							digestId: digest.digestId,
							newlyIngested: res.newlyIngested,
							unreportedCount: res.unreportedMessages.length,
							keptUnitCount: digest.keptUnitCount,
							noiseFilteredCount: digest.noiseFilteredCount,
						},
					};
				}

				const cap = params.maxMessages ?? DEFAULT_PULL_EXPOSURE_LIMIT;
				const eligible = await service.scenarioEvidence(workDir, res.unreportedMessages, false);
				const slice = eligible.slice(0, cap);
				service.recordExposedPullWindow(workDir, slice, session.activeSessionId);
				const msgLines = slice.map((m) =>
					m.timestamp
						? `[${m.sourceId}] (${m.groupName}) ${m.timestamp} ${m.sender}: ${m.text}`
						: `[${m.sourceId}] (${m.groupName}) ${m.sender}: ${m.text}`,
				);
				const remainingHidden = Math.max(0, eligible.length - slice.length);
				const summary = [
					`增量采集完成：新入库 ${res.newlyIngested} 条${res.ntqqSyncedCount ? `（其中本机 NTQQ 直读 ${res.ntqqSyncedCount} 条）` : ""}，跳过重复 ${res.skippedDuplicates} 条，总证据 ${res.totalEvidenceCount} 条，待汇报 ${res.unreportedMessages.length} 条。`,
					...(res.ntqqWarning ? [`[本机 NTQQ 提示] ${res.ntqqWarning}`] : []),
					"",
					"各群游标：",
					...(cursorLines.length
						? cursorLines
						: ["（暂无群聊记录，可在右侧「局势书与台账」绑定本机 QQ 群或将聊天记录放入 00-群聊收集/）"]),
					"",
					`未汇报新消息（展示 ${slice.length}/${eligible.length} 条）：`,
					...(msgLines.length ? msgLines : ["（无新增未汇报消息）"]),
					...(remainingHidden > 0
						? [
								"",
								`提示：尚有 ${remainingHidden} 条未展示消息；发布局势简报时默认仅推进本次已展示窗口内的游标，如需一次性总览全部积压可改用 wenyou_pull_qq({ mode: "digest" })。`,
							]
						: []),
				].join("\n");
				return {
					content: [{ type: "text", text: summary }],
					details: {
						wenyouAction: "pull_qq",
						mode: "raw",
						newlyIngested: res.newlyIngested,
						unreportedCount: res.unreportedMessages.length,
					},
				};
			},
		}),
	);

	// 3. wenyou_lookup_source
	pi.registerTool(
		defineTool({
			name: "wenyou_lookup_source",
			label: "回查群聊原文证据",
			annotations: { readOnlyHint: true, openWorldHint: false },
			description:
				"按 sourceId 取出同群前后 N（默认 30，最大 200，可连续分段追源覆盖最高 20000 条/群）条完整上下文，或按关键词/发言人/时间段全库检索 L0 群聊证据（支持 earliest 从最早原话还原传话走样链路），用于核实敌方宣传、玩家转述失真与 GM 正式裁定事实。",
			promptSnippet:
				"wenyou_lookup_source({sourceId?, window?, keyword?, sender?, groupId?, since?, until?, order?, limit?})",
			parameters: lookupSourceParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				if (params.sourceId) {
					const reqWindow = params.window ?? 30;
					const win = await service.lookupSource(workDir, params.sourceId, reqWindow, true);
					if (!win) {
						return {
							content: [{ type: "text", text: `未在 L0 证据库中找到 sourceId=${params.sourceId}` }],
							details: { wenyouAction: "lookup_source", found: false },
						};
					}
					if (params.focusInCanvas !== false) {
						service.emitCanvas({
							kind: "focus_source",
							cwd: workDir,
							sourceId: params.sourceId,
							window: win.windowSize ?? reqWindow,
							sessionId: session.activeSessionId,
						});
					}
					const lines = win.messages.map((m, idx) => {
						const mark = idx === win.targetIndex ? ">>> " : "    ";
						return m.timestamp
							? `${mark}[${m.sourceId}] ${m.timestamp} ${m.sender}: ${m.text}`
							: `${mark}[${m.sourceId}] ${m.sender}: ${m.text}`;
					});
					const totalInGroup = win.totalGroupMessages ?? win.messages.length;
					const beforeRem = win.beforeRemaining ?? 0;
					const afterRem = win.afterRemaining ?? 0;
					const navHints: string[] = [];
					if (beforeRem > 0 && win.messages[0]) {
						navHints.push(`更早尚有 ${beforeRem} 条（可对首条 ${win.messages[0].sourceId} 继续前溯）`);
					}
					const last = win.messages.at(-1);
					if (afterRem > 0 && last) {
						navHints.push(`之后尚有 ${afterRem} 条（可对末条 ${last.sourceId} 继续后查）`);
					}
					const header = `群「${win.groupName}」(${win.groupId}) 上下文（目标 ${win.targetSourceId}，前后 ±${win.windowSize ?? reqWindow}，展示 ${win.messages.length}/${totalInGroup} 条${navHints.length ? `；${navHints.join("，")}` : ""}）：`;
					return {
						content: [
							{
								type: "text",
								text: `${header}\n${lines.join("\n")}`,
							},
						],
						details: {
							wenyouAction: "lookup_source",
							sourceId: params.sourceId,
							count: win.messages.length,
							totalGroupMessages: totalInGroup,
							beforeRemaining: beforeRem,
							afterRemaining: afterRem,
						},
					};
				}
				const searchRes = await service.searchSourcesWithStats(
					workDir,
					{
						keyword: params.keyword,
						sender: params.sender,
						groupId: params.groupId,
						since: params.since,
						until: params.until,
						order: params.order ?? "latest",
						limit: params.limit ?? 50,
					},
					true,
				);
				const lines = searchRes.records.map((m) =>
					m.timestamp
						? `[${m.sourceId}] (${m.groupName}) ${m.timestamp} ${m.sender}: ${m.text}`
						: `[${m.sourceId}] (${m.groupName}) ${m.sender}: ${m.text}`,
				);
				const orderLabel = searchRes.order === "earliest" ? "最早优先" : "最近优先";
				const overflowHint =
					searchRes.totalMatched > searchRes.records.length
						? `\n提示：全库共命中 ${searchRes.totalMatched} 条，当前仅展示 ${searchRes.records.length} 条；可切换 order="earliest" 或配合 since/until 时间段追查最早原话与后续转述。`
						: "";
				return {
					content: [
						{
							type: "text",
							text:
								lines.length > 0
									? `全库扫描 ${searchRes.totalScanned} 条，共命中 ${searchRes.totalMatched} 条（${orderLabel}展示 ${lines.length} 条）：\n${lines.join("\n")}${overflowHint}`
									: `全库扫描 ${searchRes.totalScanned} 条，未命中匹配的群聊证据。`,
						},
					],
					details: {
						wenyouAction: "lookup_source",
						count: searchRes.records.length,
						totalScanned: searchRes.totalScanned,
						totalMatched: searchRes.totalMatched,
						order: searchRes.order,
					},
				};
			},
		}),
	);

	// 4. wenyou_read_memory
	pi.registerTool(
		defineTool({
			name: "wenyou_read_memory",
			label: "读取文游三层记忆",
			annotations: { readOnlyHint: true, openWorldHint: false },
			description:
				'渐进式读取工作区的局势简报（L1）、跨群滚动台账与设定/编年史索引（轻量模式默认 detail="index"，避免盲塞全文，可按需传 docPaths 或 detail="full" 精读）。',
			promptSnippet: "wenyou_read_memory({detail?, docPaths?, includeSettings?, maxBriefings?})",
			parameters: readMemoryParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const overview = await service.getOverview(workDir);
				const detail = params.detail ?? (currentWeightMode() === "light" ? "index" : "full");
				const maxB = params.maxBriefings ?? (detail === "index" ? 1 : 2);
				const recentBriefings = overview.briefings.slice(0, maxB);
				const sections: string[] = [
					`世界：${overview.worldTitle}｜当前轮次：${overview.currentEra ?? "未定"}｜总证据：${overview.totalEvidenceCount}｜未汇报：${overview.unreportedCount}｜详略档位：${detail}`,
				];

				if (overview.worldState) {
					sections.push(
						"\n## 结构化世界真相源（world-state.json）",
						formatWorldStateSummary(overview.worldState, { compact: detail === "index" }),
					);
				}

				if (recentBriefings.length > 0) {
					sections.push("\n## 最新局势简报（L1）");
					for (const b of recentBriefings) {
						if (detail === "index") {
							sections.push(
								`### ${b.title || b.id} (${b.turnLabel || "未定"}, ${b.id})\n核心结论：${b.headline || ""}${b.markdownPath ? `\n全文路径：${b.markdownPath}` : ""}`,
							);
						} else {
							sections.push(
								`### ${b.title || b.id} (${b.turnLabel || "未定"}, ${b.id})\n核心结论：${b.headline || ""}\n外交：${b.diplomacySummary || ""}\n判断：${b.strategicJudgment || ""}`,
							);
						}
					}
				}

				if (overview.rollingLedger.length > 0) {
					const ledgerCap = detail === "index" ? 15 : 30;
					const shownLedger = overview.rollingLedger.slice(-ledgerCap);
					const ledgerHeader =
						overview.rollingLedger.length > shownLedger.length
							? `\n## 跨群滚动台账（L1，展示最近 ${shownLedger.length}/${overview.rollingLedger.length} 条）`
							: `\n## 跨群滚动台账（L1，共 ${overview.rollingLedger.length} 条）`;
					sections.push(ledgerHeader);
					for (const entry of shownLedger) {
						const sourceRefs = Array.isArray(entry.sourceRefs) ? entry.sourceRefs : [];
						const refs = sourceRefs.length ? ` [${sourceRefs.join(", ")}]` : "";
						sections.push(
							`- ${entry.tag || "[fact]"}${entry.faction ? `(${entry.faction})` : ""} ${entry.summary || ""}${refs}`,
						);
					}
				}

				const requestedDocPaths = (params.docPaths ?? []).map((p) => p.trim()).filter(Boolean);
				const expandedPathSet = new Set<string>();
				if (requestedDocPaths.length > 0) {
					sections.push(`\n## 指定精读档案（共 ${requestedDocPaths.length} 篇）`);
					const MAX_REQUESTED_DOC_CHARS = 6_000;
					for (const reqPath of requestedDocPaths) {
						try {
							const safeDoc = await service.readCanonDoc(workDir, reqPath);
							expandedPathSet.add(safeDoc.relPath);
							const truncated = safeDoc.content.length > MAX_REQUESTED_DOC_CHARS;
							const body = truncated
								? `${safeDoc.content.slice(0, MAX_REQUESTED_DOC_CHARS)}\n…（已截断，原文共 ${safeDoc.content.length} 字；如需全文请用 read 读取 ${safeDoc.relPath}）`
								: safeDoc.content;
							sections.push(`### ${safeDoc.relPath}\n${body}`);
						} catch (err) {
							sections.push(
								`### ${reqPath}\n（读取失败：${err instanceof Error ? err.message : String(err)}）`,
							);
						}
					}
				}

				const settingDocsAll = overview.canonDocs.filter((d) => d.kind === "setting");
				const chronicleDocsAll = overview.canonDocs.filter((d) => d.kind !== "setting");

				if (detail === "index") {
					if (overview.canonDocs.length > 0) {
						sections.push(
							`\n## 全量设定与编年史档案索引（共 ${overview.canonDocs.length} 篇；按需用 read 或 wenyou_read_memory({ docPaths }) 精读）`,
						);
						for (const doc of overview.canonDocs) {
							const tag = doc.kind === "setting" ? "实册" : "编年史/条约";
							const charsPart = doc.charCount !== undefined ? `${doc.charCount}字` : "未知字数";
							const excerptPart = doc.excerpt ? `｜摘要：${doc.excerpt}` : "";
							sections.push(`- [${tag}] ${doc.title} (${doc.relPath}｜${charsPart}${excerptPart})`);
						}
					}
				} else {
					const maxInline = detail === "brief" ? 4 : 12;
					const maxDocChars = detail === "brief" ? 800 : 2500;
					if (
						params.includeSettings !== false &&
						settingDocsAll.length > 0 &&
						requestedDocPaths.length === 0
					) {
						const inlineDocs = settingDocsAll.slice(0, maxInline);
						sections.push(
							`\n## 01-设定与国力实册基线（已展开 ${inlineDocs.length}/${settingDocsAll.length} 篇）`,
						);
						for (const doc of inlineDocs) {
							try {
								const safeDoc = await service.readCanonDoc(workDir, doc.relPath);
								expandedPathSet.add(safeDoc.relPath);
								const truncated = safeDoc.content.length > maxDocChars;
								const excerpt = truncated
									? `${safeDoc.content.slice(0, maxDocChars)}\n…（已截断，原文共 ${safeDoc.content.length} 字；如需全文请用 read 读取 ${doc.relPath}）`
									: safeDoc.content;
								sections.push(`### ${doc.title} (${doc.relPath})\n${excerpt}`);
							} catch {
								// skip unreadable doc
							}
						}
					}

					if (overview.canonDocs.length > 0) {
						const unexpandedSettings = settingDocsAll.filter((d) => !expandedPathSet.has(d.relPath));
						const unexpandedChronicles = chronicleDocsAll.filter((d) => !expandedPathSet.has(d.relPath));
						if (unexpandedSettings.length > 0 || unexpandedChronicles.length > 0) {
							sections.push(
								`\n## 全量设定与编年史档案索引（共 ${overview.canonDocs.length} 篇，按需用 read 精读）`,
							);
							for (const doc of unexpandedSettings) {
								const charsPart = doc.charCount !== undefined ? `｜${doc.charCount}字` : "";
								const excerptPart = doc.excerpt ? `｜${doc.excerpt}` : "";
								sections.push(`- [未展开实册] ${doc.title} (${doc.relPath}${charsPart}${excerptPart})`);
							}
							for (const doc of unexpandedChronicles) {
								const charsPart = doc.charCount !== undefined ? `｜${doc.charCount}字` : "";
								const excerptPart = doc.excerpt ? `｜${doc.excerpt}` : "";
								sections.push(`- [编年史/条约] ${doc.title} (${doc.relPath}${charsPart}${excerptPart})`);
							}
						}
					}
				}

				return {
					content: [{ type: "text", text: sections.join("\n") }],
					details: {
						wenyouAction: "read_memory",
						detail,
						briefingCount: recentBriefings.length,
						ledgerCount: overview.rollingLedger.length,
						canonDocCount: overview.canonDocs.length,
					},
				};
			},
		}),
	);
}
