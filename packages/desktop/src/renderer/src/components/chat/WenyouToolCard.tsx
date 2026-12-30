import type { UIToolCall, WenyouCanvasTab, WenyouToolSummary } from "@percho/shared";
import { memo, useMemo } from "react";
import { useT } from "../../i18n";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { ExpandArrowIcon } from "../icons";
import { DeferredDetails } from "../ui/DeferredDetails";
import { SelectableText } from "../ui/SelectableText";
import { displayName } from "./tool-label";

type Tone = "ok" | "warn" | "err" | "accent" | "neutral";

interface WenyouPresentation {
	/** 产物/结算/体检类用轻纸面条呈现；常规检索/阅读用极简单行轨迹呈现 */
	variant: "artifact" | "line";
	tone: Tone;
	headline: string;
	meta?: string;
	nav?: { label: string; tab: WenyouCanvasTab; onJump: () => void };
}

function parseArgsRecord(raw: string): Record<string, unknown> | null {
	if (!raw || raw === "{}") return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function strArg(rec: Record<string, unknown> | null, key: string): string | undefined {
	const v = rec?.[key];
	return typeof v === "string" && v.trim() && !/\d{5,}/.test(v) ? v.trim() : undefined;
}

function fileTitle(relPath?: string): string | undefined {
	if (!relPath) return undefined;
	const base = relPath.split(/[\\/]/).at(-1);
	return base && !/\d{5,}/.test(base) ? base.replace(/\.(md|docx|json|map)$/i, "") : undefined;
}

function jumpToTab(
	tab: WenyouCanvasTab,
	extra?: (store: ReturnType<typeof useWenyouCanvasStore.getState>) => void,
) {
	const store = useWenyouCanvasStore.getState();
	if (!store.open) store.setOpen(true);
	if (store.searchModeOpen) store.closeSearch();
	store.setActiveTab(tab);
	extra?.(store);
}

function buildPresentation(
	tool: UIToolCall,
	name: string,
	argsObj: Record<string, unknown> | null,
): WenyouPresentation {
	const w: WenyouToolSummary | undefined = tool.wenyou;
	if (tool.state === "running") {
		// 标题与轮次须等后端脱敏后才展示，旧记录缺少摘要时也不回读原始参数。
		const title = strArg(argsObj, "worldTitle") ?? strArg(argsObj, "keyword");
		const target = title ?? fileTitle(strArg(argsObj, "relPath") ?? strArg(argsObj, "path"));
		return {
			variant: "line",
			tone: "accent",
			headline: name,
			...(target ? { meta: target } : {}),
		};
	}

	if (tool.state === "error") {
		return {
			variant: "line",
			tone: "err",
			headline: name,
			meta: "未能完成",
		};
	}

	if (!w) {
		const title = strArg(argsObj, "worldTitle") ?? strArg(argsObj, "keyword");
		return {
			variant: "line",
			tone: "ok",
			headline: name,
			...(title ? { meta: title } : {}),
		};
	}

	switch (w.action) {
		case "init_campaign":
			return {
				variant: "line",
				tone: "ok",
				headline: name,
				...(w.worldTitle ? { meta: w.worldTitle } : {}),
			};
		case "pull_qq": {
			const parts: string[] = [];
			if (w.newlyIngested !== undefined) parts.push(`新增 ${w.newlyIngested} 条`);
			if (w.unreportedCount !== undefined) parts.push(`未报 ${w.unreportedCount} 条`);
			if (w.noiseFilteredCount && w.noiseFilteredCount > 0) parts.push(`滤噪 ${w.noiseFilteredCount}`);
			else if (w.keptUnitCount !== undefined) parts.push(`提纯 ${w.keptUnitCount} 段`);
			return {
				variant: "line",
				tone: "ok",
				headline: name,
				meta: parts.join(" · ") || undefined,
			};
		}
		case "lookup_source": {
			const parts: string[] = [];
			if (w.totalMatched !== undefined) parts.push(`命中 ${w.totalMatched} 条`);
			else if (w.found === false) parts.push("未找到对应原话");
			else if (w.count !== undefined) parts.push(`${w.sourceId ? "上下文" : "命中"} ${w.count} 条`);
			else if (w.sourceId) parts.push("已定位上下文");
			if (w.totalGroupMessages !== undefined) parts.push(`共 ${w.totalGroupMessages} 条`);
			return {
				variant: "line",
				tone: w.found === false ? "warn" : "ok",
				headline: name,
				meta: parts.join(" · ") || strArg(argsObj, "keyword"),
				...(w.sourceId
					? {
							nav: {
								label: "看上下文",
								tab: "briefing",
								onJump: () => {
									const store = useWenyouCanvasStore.getState();
									if (!store.open) store.setOpen(true);
									void store.openSourceContext(w.sourceId as string);
								},
							},
						}
					: {}),
			};
		}
		case "read_memory": {
			const parts: string[] = [];
			if (w.briefingCount !== undefined) parts.push(`${w.briefingCount} 份局势书`);
			if (w.canonDocCount !== undefined) parts.push(`${w.canonDocCount} 份档案`);
			if (w.ledgerCount !== undefined) parts.push(`${w.ledgerCount} 条台账`);
			return {
				variant: "line",
				tone: "neutral",
				headline: name,
				meta: parts.join(" · ") || undefined,
			};
		}
		case "publish_briefing": {
			const title = w.title ?? fileTitle(w.markdownPath) ?? "已发布局势书";
			const parts: string[] = [];
			if (w.turnLabel) parts.push(w.turnLabel);
			if (w.remainingUnreportedCount !== undefined) {
				parts.push(w.remainingUnreportedCount === 0 ? "积压已清" : `余未报 ${w.remainingUnreportedCount}`);
			}
			const hasLintWarn = (w.lintErrors ?? 0) > 0 || (w.lintWarnings ?? 0) > 0;
			if (hasLintWarn) parts.push(`体检 ${(w.lintErrors ?? 0) + (w.lintWarnings ?? 0)} 项提示`);
			return {
				variant: "artifact",
				tone: hasLintWarn ? "warn" : "accent",
				headline: title,
				meta: parts.filter(Boolean).join(" · ") || "局势书已落盘",
				nav: {
					label: "翻阅局势书",
					tab: "briefing",
					onJump: () =>
						jumpToTab("briefing", (store) => {
							store.setBriefingSubView("briefing");
							if (w.briefingId) store.setSelectedBriefingId(w.briefingId);
						}),
				},
			};
		}
		case "write_canon_markdown": {
			const path = w.path;
			const doc = fileTitle(path ?? strArg(argsObj, "path"));
			return {
				variant: "line",
				tone: "ok",
				headline: name,
				meta: doc,
				...(path
					? {
							nav: {
								label: "看档案",
								tab: "archive-export",
								onJump: () => jumpToTab("archive-export", (store) => store.openCanonDoc(path)),
							},
						}
					: {}),
			};
		}
		case "write_policy_docx": {
			const title = w.title ?? fileTitle(w.docxPath ?? w.markdownPath) ?? "国策文书";
			if (w.failed) {
				return { variant: "artifact", tone: "err", headline: title, meta: "Word 文档生成未完成" };
			}
			const parts: string[] = [];
			if (w.turnLabel) parts.push(w.turnLabel);
			parts.push("思源宋体 .docx 已就绪");
			return {
				variant: "artifact",
				tone: "accent",
				headline: title,
				meta: parts.join(" · "),
				nav: {
					label: "审阅书案",
					tab: "policy-desk",
					onJump: () =>
						jumpToTab("policy-desk", (store) => {
							if (w.artifactId) store.setSelectedPolicyId(w.artifactId);
						}),
				},
			};
		}
		case "open_maps": {
			const parts: string[] = [];
			if (w.mapCount !== undefined) parts.push(`${w.mapCount} 张态势图`);
			if (w.snapshotCount !== undefined) parts.push(`${w.snapshotCount} 份沙盘快照`);
			return {
				variant: "artifact",
				tone: "ok",
				headline: name,
				meta: parts.join(" · ") || "已定位地图沙盘",
				nav: {
					label: "查看沙盘",
					tab: "atlas-compare",
					onJump: () => jumpToTab("atlas-compare"),
				},
			};
		}
		case "inspect_map": {
			const parts: string[] = [];
			const target = fileTitle(w.relPath);
			if (target) parts.push(target);
			if (w.stateCount !== undefined) parts.push(`${w.stateCount} 政权`);
			if (w.burgCount !== undefined) parts.push(`${w.burgCount} 城池`);
			if (w.unitCount !== undefined) parts.push(`${w.unitCount} 编制`);
			return {
				variant: "line",
				tone: "ok",
				headline: name,
				meta: parts.join(" · ") || undefined,
				nav: {
					label: "看沙盘",
					tab: "atlas-compare",
					onJump: () => jumpToTab("atlas-compare"),
				},
			};
		}
		case "world_state": {
			if (w.ok === false) {
				return { variant: "line", tone: "err", headline: name, meta: "未执行结算" };
			}
			const parts: string[] = [];
			if (w.currentEra) parts.push(w.currentEra);
			if (w.currentTurn !== undefined) parts.push(`第 ${w.currentTurn} 回合`);
			if (w.changeCount !== undefined) parts.push(`${w.dryRun ? "试算" : "落盘"} ${w.changeCount} 项变动`);
			else if (w.entityCount !== undefined) parts.push(`${w.entityCount} 实体`);
			const isMutation = w.subAction === "settle" || w.subAction === "upsert";
			return {
				variant: isMutation ? "artifact" : "line",
				tone: w.dryRun ? "warn" : "ok",
				headline: w.subAction === "settle" ? (w.dryRun ? "回合结算试算" : "回合数值已结算") : name,
				meta: parts.join(" · ") || undefined,
				nav: {
					label: "核对实册",
					tab: "archive-export",
					onJump: () => jumpToTab("archive-export", (store) => store.setArchiveSubTab("state")),
				},
			};
		}
		case "lint_world": {
			const errs = w.errorCount ?? 0;
			const warns = w.warningCount ?? 0;
			const ok = w.ok === true && errs === 0 && warns === 0;
			const parts: string[] = [];
			if (w.scannedFiles !== undefined) parts.push(`扫描 ${w.scannedFiles} 份档案`);
			parts.push(ok ? "0 错误 · 0 警告" : `${errs} 错误 · ${warns} 警告`);
			return {
				variant: "artifact",
				tone: errs > 0 ? "err" : warns > 0 ? "warn" : "ok",
				headline: ok ? "世界观体检通过" : "世界观体检发现差异",
				meta: parts.join(" · "),
				nav: {
					label: "查看体检",
					tab: "archive-export",
					onJump: () =>
						jumpToTab("archive-export", (store) => {
							store.setArchiveSubTab("lint");
							if (!store.worldLintReport && !store.lintingWorld) void store.runWorldLint();
						}),
				},
			};
		}
	}
}

function dotToneClass(tone: Tone, running: boolean): string {
	if (running) return "meta-dot-running";
	if (tone === "ok") return "bg-ok";
	if (tone === "warn") return "bg-warn";
	if (tone === "err") return "bg-err";
	if (tone === "accent") return "bg-accent";
	return "bg-ink-faint";
}

/** 判定已完成且适合在折叠轨迹下方直接浮出轻产物条的文游工具（局势书/国策/沙盘/结算/体检） */
export function isWenyouArtifactTool(tool: UIToolCall): boolean {
	if (tool.state !== "done" || !tool.wenyou) return false;
	switch (tool.wenyou.action) {
		case "publish_briefing":
		case "write_policy_docx":
		case "open_maps":
		case "lint_world":
			return true;
		case "world_state":
			if (tool.wenyou.ok === false) return false;
			return tool.wenyou.subAction === "settle" || tool.wenyou.subAction === "upsert";
		default:
			return false;
	}
}

/** 折叠态下浮出的单层文游产物条（不套娃、零额外 details，点击直达对应案头卷册） */
export const WenyouArtifactStrip = memo(function WenyouArtifactStrip({ tool }: { tool: UIToolCall }) {
	const t = useT();
	const name = displayName(tool.name, t);
	const argsObj = useMemo(() => parseArgsRecord(tool.args), [tool.args]);
	const view = useMemo(() => buildPresentation(tool, name, argsObj), [tool, name, argsObj]);

	return (
		<div className="wy-agent-artifact flex w-full min-w-0 items-center justify-between gap-2.5 px-3 py-2">
			<div className="flex min-w-0 flex-1 items-center gap-2.5">
				<span
					className={`size-2 shrink-0 rounded-full ${dotToneClass(view.tone, false)}`}
					aria-hidden="true"
				/>
				<div className="min-w-0 flex-1">
					<div className="wy-title truncate text-ui-13 font-semibold text-ink">{view.headline}</div>
					{view.meta && <div className="truncate text-ui-12 text-ink-dim tabular-nums">{view.meta}</div>}
				</div>
			</div>
			{view.nav && (
				<button
					type="button"
					className="shrink-0 rounded-md px-2 py-1 text-ui-12 font-medium text-accent transition-colors hover:bg-accent/10"
					onClick={() => view.nav?.onJump()}
				>
					{view.nav.label} ›
				</button>
			)}
		</div>
	);
});

/** 文游工具专属去工程化渲染卡：检索类用安静单行，产物/结算/体检类用轻宣纸产物条，展开仍看完整原始详情 */
export const WenyouToolCard = memo(function WenyouToolCard({ tool }: { tool: UIToolCall }) {
	const t = useT();
	const name = displayName(tool.name, t);
	const argsObj = useMemo(() => parseArgsRecord(tool.args), [tool.args]);
	const view = useMemo(() => buildPresentation(tool, name, argsObj), [tool, name, argsObj]);
	const running = tool.state === "running";

	const summaryNode =
		view.variant === "artifact" ? (
			<div className="wy-agent-artifact flex w-full min-w-0 items-center justify-between gap-2.5 px-3 py-2">
				<div className="flex min-w-0 flex-1 items-center gap-2.5">
					<span
						className={`size-2 shrink-0 rounded-full ${dotToneClass(view.tone, running)}`}
						aria-hidden="true"
					/>
					<div className="min-w-0 flex-1">
						<div className="wy-title truncate text-ui-13 font-semibold text-ink">{view.headline}</div>
						{view.meta && <div className="truncate text-ui-12 text-ink-dim tabular-nums">{view.meta}</div>}
					</div>
				</div>
				{view.nav && (
					<button
						type="button"
						className="shrink-0 rounded-md px-2 py-1 text-ui-12 font-medium text-accent transition-colors hover:bg-accent/10"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							view.nav?.onJump();
						}}
					>
						{view.nav.label} ›
					</button>
				)}
				<ExpandArrowIcon className="shrink-0 text-ink-faint opacity-55 transition-[opacity,transform,color] group-hover/row:opacity-100 group-hover/row:text-ink-2 group-open/dets:rotate-90" />
			</div>
		) : (
			<div className="flex w-full min-w-0 items-center gap-2 py-0.5">
				<span
					className={`size-1.5 shrink-0 rounded-full ${dotToneClass(view.tone, running)}`}
					aria-hidden="true"
				/>
				<span
					className={`shrink-0 text-ui-13 font-medium text-ink-2 transition-colors group-hover/row:text-ink${
						running ? " shimmer-sweep" : ""
					}`}
				>
					{view.headline}
				</span>
				{view.meta && (
					<span className="min-w-0 flex-1 truncate text-ui-12 text-ink-dim tabular-nums">{view.meta}</span>
				)}
				{view.nav && (
					<button
						type="button"
						className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-ui-12 text-accent transition-colors hover:bg-accent/10"
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							view.nav?.onJump();
						}}
					>
						{view.nav.label}
					</button>
				)}
				<ExpandArrowIcon className="shrink-0 text-ink-faint opacity-0 transition-[opacity,transform,color] group-hover/row:opacity-100 group-hover/row:text-ink-2 group-open/dets:rotate-90" />
			</div>
		);

	return (
		<DeferredDetails
			className="group/dets drawer-details"
			viewKey={`tool:${tool.key}`}
			summaryClassName="group/row flex w-full cursor-pointer items-center select-none [&::-webkit-details-marker]:hidden"
			summary={summaryNode}
			bodyClassName="flex flex-col gap-1.5 py-1.5 pl-4"
		>
			{() => (
				<>
					{tool.args && tool.args !== "{}" && (
						<pre className="max-h-48 overflow-y-auto rounded-lg bg-canvas/80 px-2.5 py-2 font-mono text-ui-12 leading-relaxed break-all whitespace-pre-wrap text-ink-dim select-text">
							<SelectableText text={tool.args} />
						</pre>
					)}
					{tool.output && (
						<pre className="max-h-56 overflow-y-auto rounded-lg bg-canvas/80 px-2.5 py-2 font-mono text-ui-12 leading-relaxed break-all whitespace-pre-wrap text-ink-2 select-text">
							<SelectableText text={tool.output} />
						</pre>
					)}
				</>
			)}
		</DeferredDetails>
	);
});
