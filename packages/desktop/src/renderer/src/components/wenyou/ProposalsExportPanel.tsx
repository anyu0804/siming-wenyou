import { useCallback, useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";

import { CanonDocsTab } from "./CanonDocsTab";
import { WorldLintReportCard } from "./WorldLintReportCard";
import { type SaveWorldValue, WorldStateArchiveTab } from "./WorldStateArchiveTab";

export { buildLintFixPrompt, formatLintRuleLabel } from "./WorldLintReportCard";
export { formatEntityMetricText } from "./WorldStateArchiveTab";

/** Tab 4 — 设定与编年史（设定档案只读速览 / 结构化核心硬状态 / 世界观体检） */
export function ProposalsExportPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const pendingCanonDoc = useWenyouCanvasStore((s) => s.pendingCanonDoc);
	const worldLintReport = useWenyouCanvasStore((s) => s.worldLintReport);
	const worldLintScope = useWenyouCanvasStore((s) => s.worldLintScope);
	const lintingWorld = useWenyouCanvasStore((s) => s.lintingWorld);
	const runWorldLint = useWenyouCanvasStore((s) => s.runWorldLint);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);

	const subView = useWenyouCanvasStore((s) => s.archiveSubTab ?? "canon");
	const setSubView = useWenyouCanvasStore((s) => s.setArchiveSubTab);
	const [previewDocPath, setPreviewDocPath] = useState<string | null>(null);
	const [previewDocContent, setPreviewDocContent] = useState<string | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const previewRequestSeqRef = useRef(0);
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;

	const canonDocs = overview?.canonDocs ?? [];
	const worldState = overview?.worldState ?? null;
	const saveWorldValue: SaveWorldValue = async (edit, value) => {
		if (!cwd || !worldState || cwdRef.current !== cwd) throw new Error("工作区已切换，请重新打开面板。");
		await getExecutionApi(cwd).wenyouCorrectWorldValue({
			cwd,
			version: worldState.updatedAt,
			...edit,
			value,
		});
		if (cwdRef.current === cwd) {
			await refreshOverview(cwd, { silent: true });
		}
	};
	const entities = worldState ? Object.values(worldState.entities) : [];
	const lintIssueTotal = worldLintReport ? worldLintReport.errorCount + worldLintReport.warningCount : 0;

	const loadCanonDoc = useCallback(async (targetCwd: string, relPath: string) => {
		const seq = ++previewRequestSeqRef.current;
		setPreviewLoading(true);
		setPreviewError(null);
		try {
			const res = await getExecutionApi(targetCwd).wenyouReadCanonDoc({
				cwd: targetCwd,
				relPath,
			});
			if (seq !== previewRequestSeqRef.current || cwdRef.current !== targetCwd) return;
			setPreviewDocContent(res.content);
			setPreviewError(null);
		} catch (error) {
			if (seq !== previewRequestSeqRef.current || cwdRef.current !== targetCwd) return;
			const msg = error instanceof Error ? error.message : String(error);
			setPreviewDocContent(null);
			setPreviewError(msg);
			pushExtensionToast("error", `读取档案失败：${msg}`, "司命");
		} finally {
			if (seq === previewRequestSeqRef.current) {
				setPreviewLoading(false);
			}
		}
	}, []);

	// 切换世界时清空档案预览与在途请求
	useEffect(() => {
		void cwd;
		previewRequestSeqRef.current += 1;
		setPreviewDocPath(null);
		setPreviewDocContent(null);
		setPreviewError(null);
		setPreviewLoading(false);
	}, [cwd]);

	const handleOpenCanonDoc = useCallback(
		async (relPath: string) => {
			if (!cwd) return;
			setSubView("canon");
			setPreviewDocPath(relPath);
			setPreviewDocContent(null);
			setPreviewError(null);
			await loadCanonDoc(cwd, relPath);
		},
		[cwd, loadCanonDoc, setSubView],
	);

	useEffect(() => {
		if (!pendingCanonDoc || !cwd || pendingCanonDoc.cwd !== cwd) return;
		// 一次性消费搜索直跳请求，离开世界或重新打开档案页时不会重复加载旧文档。
		if (useWenyouCanvasStore.getState().pendingCanonDoc !== pendingCanonDoc) return;
		useWenyouCanvasStore.setState({ pendingCanonDoc: null });
		void handleOpenCanonDoc(pendingCanonDoc.relPath);
	}, [cwd, pendingCanonDoc, handleOpenCanonDoc]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="wy-toolbar">
				<div className="wy-segmented">
					<button
						type="button"
						className="wy-btn"
						aria-pressed={subView === "canon"}
						onClick={() => setSubView("canon")}
					>
						设定档案 ({canonDocs.length})
					</button>
					<button
						type="button"
						className="wy-btn"
						aria-pressed={subView === "state"}
						onClick={() => setSubView("state")}
					>
						核心状态{entities.length > 0 ? ` (${entities.length})` : ""}
					</button>
					<button
						type="button"
						className="wy-btn"
						aria-pressed={subView === "lint"}
						onClick={() => {
							setSubView("lint");
							if (!worldLintReport && !lintingWorld) void runWorldLint(worldLintScope);
						}}
					>
						世界观体检
						{worldLintReport && (
							<span className="wy-status" data-tone={lintIssueTotal > 0 ? "warn" : "ok"}>
								{lintIssueTotal || "通过"}
							</span>
						)}
					</button>
				</div>
				{previewDocPath && subView === "canon" ? (
					<button
						type="button"
						className="wy-btn ml-auto"
						onClick={() => {
							previewRequestSeqRef.current++;
							setPreviewDocPath(null);
							setPreviewDocContent(null);
							setPreviewLoading(false);
						}}
					>
						返回目录
					</button>
				) : (
					<button
						type="button"
						className="wy-btn ml-auto"
						disabled={lintingWorld || !cwd}
						onClick={() => {
							setSubView("lint");
							void runWorldLint(worldLintScope);
						}}
						title="在本地检查禁用词、历法、人物年龄与档案数值"
					>
						{lintingWorld ? "体检中…" : "一键体检"}
					</button>
				)}
			</div>

			<div
				key={subView === "canon" ? previewDocPath : subView}
				className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
			>
				{subView === "canon" ? (
					<CanonDocsTab
						canonDocs={canonDocs}
						previewDocPath={previewDocPath}
						previewLoading={previewLoading}
						previewError={previewError}
						previewDocContent={previewDocContent}
						handleOpenCanonDoc={handleOpenCanonDoc}
					/>
				) : subView === "state" ? (
					<WorldStateArchiveTab cwd={cwd} worldState={worldState} saveWorldValue={saveWorldValue} />
				) : (
					<WorldLintReportCard handleOpenCanonDoc={handleOpenCanonDoc} />
				)}
			</div>
		</div>
	);
}
