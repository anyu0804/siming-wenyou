import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WenyouCanvasEvent } from "@percho/shared";
import { inspectMapParams, lintWorldParams, openMapsParams, worldStateParams } from "./extension-schemas";
import { formatLintHintLine, type WenyouToolContext } from "./extension-tool-context";
import { formatWorldLintReportText } from "./world-lint";
import { formatMetricNumber, formatSignedDelta, formatWorldStateSummary } from "./world-state";

export function registerMapWorldTools(pi: ExtensionAPI, session: WenyouToolContext): void {
	const { service, cwd } = session;
	// 7. wenyou_open_maps
	pi.registerTool(
		defineTool({
			name: "wenyou_open_maps",
			label: "打开地图双屏比对/沙盘",
			annotations: { readOnlyHint: true, openWorldHint: false },
			description:
				"检索 05-沙盘与图集/ 或 maps/ 下的战略地图，在右侧动态画布打开单图查看、左右双图同步缩放比对、卷帘比对或切入 wenyou-pixi-app 交互沙盘模式。",
			promptSnippet: "wenyou_open_maps({mode, leftMap?, rightMap?, pixiUrl?})",
			parameters: openMapsParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const [maps, snapshots] = await Promise.all([
					service.listMaps(workDir),
					service.listMapSnapshots(workDir).then((list) => list.filter((s) => !s.intentionallyEmpty)),
				]);
				const matchMap = (query?: string) => {
					if (!query) return undefined;
					const q = query.trim().toLowerCase();
					return maps.find(
						(m) =>
							m.relPath.toLowerCase() === q ||
							m.relPath.toLowerCase().includes(q) ||
							m.name.toLowerCase().includes(q),
					);
				};
				const left = matchMap(params.leftMap) ?? maps[0];
				const right = matchMap(params.rightMap) ?? (maps.length > 1 ? maps[maps.length - 1] : maps[0]);
				const effectiveMode =
					maps.length === 0 && snapshots.length > 0 && params.mode !== "pixi-sandbox"
						? "pixi-sandbox"
						: params.mode;

				const event: WenyouCanvasEvent = {
					kind: "open_maps",
					cwd: workDir,
					mode: effectiveMode,
					...(left ? { leftMapPath: left.relPath } : {}),
					...(right && (effectiveMode === "side-by-side" || effectiveMode === "slider")
						? { rightMapPath: right.relPath }
						: {}),
					...(params.pixiUrl ? { pixiUrl: params.pixiUrl } : {}),
					...(session.activeSessionId ? { sessionId: session.activeSessionId } : {}),
				};
				service.emitCanvas(event);
				const snapshotHint =
					snapshots.length > 0
						? ` 另检出 ${snapshots.length} 份结构化快照，可调 wenyou_inspect_map 读取政权方位、海港、邻国与跨回合疆域差分。`
						: "";
				const replyText =
					effectiveMode !== params.mode
						? `当前工作区暂无 PNG/JPG 等静态地图图片，但检出 ${snapshots.length} 份结构化沙盘文件，已自动在右侧画布切入动态沙盘展示。${snapshotHint}`
						: effectiveMode === "pixi-sandbox"
							? `已在右侧画布切入 wenyou-pixi-app 沙盘模式（共检出 ${maps.length} 张静态图集）。${snapshotHint}`
							: `已在右侧画布打开地图模式「${effectiveMode}」：左图=${left?.relPath ?? "无"}，右图=${right?.relPath ?? "无"}（共 ${maps.length} 张地图可用）。${snapshotHint}`;
				return {
					content: [
						{
							type: "text",
							text: replyText,
						},
					],
					details: {
						wenyouAction: "open_maps",
						mode: effectiveMode,
						mapCount: maps.length,
						snapshotCount: snapshots.length,
					},
				};
			},
		}),
	);

	// 8. wenyou_inspect_map
	pi.registerTool(
		defineTool({
			name: "wenyou_inspect_map",
			label: "核对沙盘地图与疆域差分",
			annotations: { readOnlyHint: true, openWorldHint: false },
			description:
				"只读解析 05-沙盘与图集/、maps/ 或 assets/maps/ 下的结构化推演工程 JSON（wenyou-project）与 FMG .map 文件，返回真实政权地块、邻国接壤、城邦八方位与海港/首都标识、部队部署兵力及两期跨回合疆域差分，用于审国策核账与写战报防地理错位。",
			promptSnippet: "wenyou_inspect_map({action, target?, compareTo?, theaterId?, faction?, maxBurgs?})",
			parameters: inspectMapParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const snapshots = (await service.listMapSnapshots(workDir)).filter((s) => !s.intentionallyEmpty);
				const resolveSnapshotPath = (query?: string): string | undefined => {
					if (!query?.trim()) return undefined;
					const q = query.trim().toLowerCase();
					const matched = snapshots.find(
						(s) =>
							s.relPath.toLowerCase() === q ||
							s.relPath.toLowerCase().includes(q) ||
							s.name.toLowerCase().includes(q),
					);
					return matched ? matched.relPath : query.trim();
				};
				const sign = (n: number) => (n > 0 ? `+${n}` : String(n));

				if (params.action === "list") {
					if (snapshots.length === 0) {
						return {
							content: [
								{
									type: "text",
									text: "当前工作区（05-沙盘与图集/、maps/、assets/maps/）尚无结构化地图快照（.json / .map）。",
								},
							],
							details: { wenyouAction: "inspect_map", action: "list", count: 0 },
						};
					}
					const lines = snapshots.map((s) => {
						const theaterDesc = s.theaters
							.map((t) => `${t.name}(${t.mapId}): ${t.stateCount}国/${t.burgCount}城/${t.unitCount}军`)
							.join("；");
						const ver = s.version !== undefined ? ` v${s.version}` : "";
						const year = s.yearLabel ? ` [${s.yearLabel}]` : "";
						return `- ${s.relPath}（${s.format}${ver}${year}）— ${theaterDesc}`;
					});
					return {
						content: [
							{
								type: "text",
								text: `共检出 ${snapshots.length} 份结构化地图快照：\n${lines.join("\n")}`,
							},
						],
						details: { wenyouAction: "inspect_map", action: "list", count: snapshots.length },
					};
				}

				if (params.action === "inspect") {
					const relPath = resolveSnapshotPath(params.target) ?? snapshots[snapshots.length - 1]?.relPath;
					if (!relPath) {
						return {
							content: [
								{
									type: "text",
									text: "未找到可检视的地图快照，请先在 05-沙盘与图集/ 放入工程 .json 或 .map 文件。",
								},
							],
							details: { wenyouAction: "inspect_map", action: "inspect", found: false },
						};
					}
					const res = await service.inspectMap(workDir, relPath, {
						theaterId: params.theaterId,
						factionQuery: params.faction,
						maxBurgs: params.maxBurgs ?? 40,
					});
					service.emitCanvas({
						kind: "open_maps",
						cwd: workDir,
						mode: "pixi-sandbox",
						...(session.activeSessionId ? { sessionId: session.activeSessionId } : {}),
					});
					const baseLabel = res.baseKind === "image" ? "静态图片底图" : "FMG 矢量";
					const scalePart =
						res.mapWidthKm !== undefined
							? `｜比例尺：全图宽 ${res.mapWidthKm} km`
							: res.kmPerPixel !== undefined
								? `｜比例尺：${res.kmPerPixel} km/px`
								: "";
					const sections: string[] = [
						`快照：${res.relPath}（${res.format}｜${baseLabel}）｜战区：${res.theaterName} (${res.theaterId})｜画幅：${res.width}×${res.height}${scalePart}｜陆地格：${res.totalLandCells}｜战线 ${res.frontlineCount} / 箭头 ${res.arrowCount} / 野战 ${res.fieldBattleCount}`,
					];
					if (res.states.length > 0) {
						sections.push("\n## 政权态势");
						for (const s of res.states) {
							const cap = s.capitalName ? `，首都 ${s.capitalName}` : "";
							const nb =
								s.neighborStateNames.length > 0 ? s.neighborStateNames.join("、") : "无/未提供邻接表";
							sections.push(
								`- ${s.name} (#${s.stateId})：地块 ${s.cellCount}｜城邦 ${s.burgCount}${cap}｜方位 ${s.sector ?? "未知"}｜兵力 ${s.totalPersonnel}（${s.unitCount}支）｜邻国：${nb}`,
							);
						}
					}
					if (res.burgs.length > 0) {
						sections.push(`\n## 城邦坐标与港口（展示 ${res.burgs.length} 座）`);
						for (const b of res.burgs) {
							const flags = `${b.isCapital ? "[首都]" : ""}${b.isPort ? "[海港]" : ""}`;
							sections.push(
								`- ${b.name}${flags}（${b.stateName}）：方位 ${b.sector}（norm ${b.normX.toFixed(2)}, ${b.normY.toFixed(2)}；坐标 ${b.x}, ${b.y}）｜人口 ${b.population}`,
							);
						}
					}
					if (res.units.length > 0) {
						sections.push(`\n## 兵牌与驻军（共 ${res.units.length} 支）`);
						for (const u of res.units) {
							const meta = [u.side, u.branch, u.echelon, u.status].filter(Boolean).join("/");
							const nearText = u.nearestBurgName
								? u.nearestBurgDistanceKm !== undefined
									? `近城 ${u.nearestBurgName}（约 ${u.nearestBurgDistanceKm} km）`
									: `近城 ${u.nearestBurgName}`
								: "";
							const loc = [u.sector ? `方位 ${u.sector}` : "", nearText].filter(Boolean).join("，");
							sections.push(
								`- ${u.name}${meta ? `（${meta}）` : ""}：兵力 ${u.personnel}${loc ? `｜${loc}` : ""}`,
							);
						}
					}
					if (res.keyDistancesKm && res.keyDistancesKm.length > 0) {
						sections.push("\n## 关键城际直线距离（km）");
						for (const pair of res.keyDistancesKm) {
							sections.push(`- ${pair.from} ↔ ${pair.to}：约 ${pair.distanceKm} km`);
						}
					}
					return {
						content: [{ type: "text", text: sections.join("\n") }],
						details: {
							wenyouAction: "inspect_map",
							action: "inspect",
							relPath: res.relPath,
							baseKind: res.baseKind,
							...(res.mapWidthKm !== undefined ? { mapWidthKm: res.mapWidthKm } : {}),
							theaterId: res.theaterId,
							stateCount: res.states.length,
							burgCount: res.burgs.length,
							unitCount: res.units.length,
						},
					};
				}

				// action === "diff"
				const fromPath = resolveSnapshotPath(params.target) ?? snapshots.at(-2)?.relPath;
				const toPath =
					resolveSnapshotPath(params.compareTo) ??
					(snapshots.length >= 2 ? snapshots.at(-1)?.relPath : undefined);
				if (!fromPath || !toPath) {
					return {
						content: [
							{
								type: "text",
								text: "跨回合差分至少需要 2 份结构化地图快照，或显式提供 target 与 compareTo 路径。",
							},
						],
						details: { wenyouAction: "inspect_map", action: "diff", found: false },
					};
				}
				const diff = await service.diffMaps(workDir, fromPath, toPath, params.theaterId);
				service.emitCanvas({
					kind: "open_maps",
					cwd: workDir,
					mode: "pixi-sandbox",
					...(session.activeSessionId ? { sessionId: session.activeSessionId } : {}),
				});
				const lines: string[] = [
					diff.summaryText,
					`对比：${diff.fromRelPath} → ${diff.toRelPath}（战区 ${diff.theaterName} / ${diff.theaterId}）`,
					`变动地块：${diff.changedCellCount} 格｜总兵力：${diff.beforeTotalPersonnel}→${diff.afterTotalPersonnel}（净 ${sign(diff.netTotalPersonnel)}）｜战线变化：${sign(diff.frontlineDelta)}`,
				];
				if (diff.stateDeltas.length > 0) {
					lines.push("\n## 各国领土与兵力变化");
					for (const d of diff.stateDeltas) {
						lines.push(
							`- ${d.stateName} (#${d.stateId})：地块 ${d.beforeCells}→${d.afterCells}（净 ${sign(d.netCells)}，得 +${d.gainedCells} / 失 -${d.lostCells}）｜兵力 ${d.beforePersonnel}→${d.afterPersonnel}（净 ${sign(d.netPersonnel)}）`,
						);
					}
				}
				if (diff.transferredBurgs.length > 0) {
					lines.push("\n## 易手城邦");
					for (const b of diff.transferredBurgs) {
						const flags = `${b.isCapital ? "[首都]" : ""}${b.isPort ? "[海港]" : ""}`;
						lines.push(`- ${b.burgName}${flags}：${b.fromStateName} → ${b.toStateName}（方位：${b.sector}）`);
					}
				}
				if (diff.addedBurgs.length > 0) {
					lines.push(`\n新增城邦：${diff.addedBurgs.join("、")}`);
				}
				if (diff.removedBurgs.length > 0) {
					lines.push(`\n毁弃/移除城邦：${diff.removedBurgs.join("、")}`);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						wenyouAction: "inspect_map",
						action: "diff",
						fromRelPath: diff.fromRelPath,
						toRelPath: diff.toRelPath,
						changedCellCount: diff.changedCellCount,
						transferredBurgCount: diff.transferredBurgs.length,
					},
				};
			},
		}),
	);

	// 9. wenyou_world_state（单一真相源 world-state.json + 确定性数值/公式结算引擎）
	pi.registerTool(
		defineTool({
			name: "wenyou_world_state",
			label: "维护世界硬状态与确定性结算",
			annotations: { readOnlyHint: false },
			description:
				"管理工作区根目录 world-state.json 单一真相源（纪年/多历法/公开与暗线时钟/国家与人物硬数值/禁用概念规则/公式），并执行零心算确定性四则与公式结算（自动边界裁剪并同步写入 rolling-ledger.json 数值明细）。",
			promptSnippet:
				"wenyou_world_state({action: 'read'|'upsert'|'settle', calendar?, clocks?, entities?, constraints?, formulas?, operations?, dryRun?, summary?})",
			parameters: worldStateParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				if (params.action === "read") {
					const state = await service.getWorldState(workDir);
					if (!state) {
						return {
							content: [
								{
									type: "text",
									text: '当前工作区尚未建立 world-state.json。可调用 wenyou_world_state({ action: "upsert", calendar, entities, clocks, constraints }) 初始化结构化核心状态，避免多份 Markdown 手抄数字漂移。',
								},
							],
							details: { wenyouAction: "world_state", action: "read", exists: false },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: formatWorldStateSummary(state, {
									entityId: params.entityId,
									kind: params.kind,
								}),
							},
						],
						details: {
							wenyouAction: "world_state",
							action: "read",
							exists: true,
							entityCount: Object.keys(state.entities).length,
							clockCount: state.clocks.length,
							currentTurn: state.calendar.currentTurn,
							currentEra: state.calendar.currentEra,
						},
					};
				}

				if (params.action === "upsert") {
					const res = await service.upsertWorldState(
						workDir,
						{
							calendar: params.calendar,
							clocks: params.clocks,
							removeClockIds: params.removeClockIds,
							entities: params.entities,
							removeEntityIds: params.removeEntityIds,
							replaceEntityMetrics: params.replaceEntityMetrics,
							constraints: params.constraints,
							replaceForbiddenTerms: params.replaceForbiddenTerms,
							formulas: params.formulas,
							removeFormulaKeys: params.removeFormulaKeys,
						},
						session.activeSessionId,
					);
					const lintHint = formatLintHintLine(res.lintSummary);
					return {
						content: [
							{
								type: "text",
								text: `已更新 world-state.json：\n${formatWorldStateSummary(res.state)}${lintHint}`,
							},
						],
						details: {
							wenyouAction: "world_state",
							action: "upsert",
							entityCount: Object.keys(res.state.entities).length,
							clockCount: res.state.clocks.length,
							currentTurn: res.state.calendar.currentTurn,
							currentEra: res.state.calendar.currentEra,
							...(res.lintSummary ? { lintSummary: res.lintSummary } : {}),
						},
					};
				}

				// action === "settle"
				if (!params.operations || params.operations.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: "settle 操作必须提供非空的 operations 列表（每项指定 targetId、metric、op 及 amount/expression）。",
							},
						],
						details: { wenyouAction: "world_state", action: "settle", ok: false },
					};
				}
				const settled = await service.settleWorldState({
					cwd: workDir,
					operations: params.operations,
					dryRun: params.dryRun,
					turnLabel: params.turnLabel,
					advanceTurn: params.advanceTurn,
					newEra: params.newEra,
					newBaseYear: params.newBaseYear,
					summary: params.summary,
					faction: params.faction,
					category: params.category,
					sourceRefs: params.sourceRefs,
					sessionId: session.activeSessionId,
				});
				const lines: string[] = [
					settled.dryRun
						? `确定性结算试算完成（dryRun=true，未写盘），共 ${settled.changes.length} 项变动：`
						: `确定性结算已落盘（world-state.json + rolling-ledger.json），共 ${settled.changes.length} 项变动：`,
				];
				for (const c of settled.changes) {
					const label = c.label ? `${c.label}(${c.metric})` : c.metric;
					const unit = c.unit ?? "";
					const expr = c.expression ? ` [${c.expression}]` : "";
					const clamped = c.clamped ? " [已触发上下界裁剪]" : "";
					const reason = c.reason ? ` — ${c.reason}` : "";
					lines.push(
						`- ${c.targetName}·${label}：${formatMetricNumber(c.before)} → ${formatMetricNumber(c.after)}${unit}（${formatSignedDelta(c.delta)}）${expr}${clamped}${reason}`,
					);
				}
				if (settled.ledgerEntry) {
					lines.push(`台账编号：${settled.ledgerEntry.id}（已写入 02-局势简报与台账/rolling-ledger.json）`);
				}
				const lintHint = formatLintHintLine(settled.lintSummary);
				return {
					content: [{ type: "text", text: `${lines.join("\n")}${lintHint}` }],
					details: {
						wenyouAction: "world_state",
						action: "settle",
						dryRun: settled.dryRun,
						changeCount: settled.changes.length,
						...(settled.ledgerEntry ? { ledgerId: settled.ledgerEntry.id } : {}),
						...(settled.lintSummary ? { lintSummary: settled.lintSummary } : {}),
					},
				};
			},
		}),
	);

	// 10. wenyou_lint_world（0-Token 世界观一致性体检）
	pi.registerTool(
		defineTool({
			name: "wenyou_lint_world",
			label: "世界观一致性体检",
			annotations: { readOnlyHint: true, openWorldHint: false },
			description:
				"0-Token 确定性世界观体检：检查禁用概念残留（含例外放行）、多历法纪年换算（中/阿数字）、world-state.json 与 manifest.json 及设定集 frontmatter 纪年同步、人物出生年与年龄、指标与时钟上下界、跨 Markdown 文件硬数值漂移及已消亡实体在任残留。",
			promptSnippet: "wenyou_lint_world({scope?, extraForbiddenTerms?, maxIssues?})",
			parameters: lintWorldParams,
			execute: async (_id, params, _sig, _upd, ctx) => {
				const workDir = ctx.cwd || cwd;
				const report = await service.lintWorld(workDir, {
					scope: params.scope,
					extraForbiddenTerms: params.extraForbiddenTerms,
				});
				return {
					content: [
						{
							type: "text",
							text: formatWorldLintReportText(report, params.maxIssues ?? 40),
						},
					],
					details: {
						wenyouAction: "lint_world",
						ok: report.ok,
						errorCount: report.errorCount,
						warningCount: report.warningCount,
						infoCount: report.infoCount,
						scannedFiles: report.scannedFiles,
						hasWorldState: report.hasWorldState,
					},
				};
			},
		}),
	);
}
