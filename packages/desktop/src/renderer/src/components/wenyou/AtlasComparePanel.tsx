import { BUILTIN_PIXI_SANDBOX_URL } from "@percho/shared";
import { getPi } from "../../api";
import { fillWenyouPrompt } from "../../stores/wenyou-canvas";
import { SliderCompareStage, ZoomableMapStage } from "./AtlasImageStage";
import { AtlasToolbar } from "./AtlasToolbar";
import { useAtlasPanel } from "./use-atlas-panel";
/** Tab 3 — 地图比对与动态沙盘面板 */
export function AtlasComparePanel() {
	const panel = useAtlasPanel();
	const {
		loadableSnapshots,
		cwd,
		mapMode,
		setMapMode,
		localWorkspace,
		maps,
		leftMap,
		rightMap,
		leftViewport,
		rightViewport,
		fillSingle,
		importingFile,
		failedPreview,
		setFailedPreview,
		fillPreview,
		setFillPreview,
		leftSrc,
		rightSrc,
		handleLeftViewport,
		handleRightViewport,
		handleRevealMapFile,
		handleTrashMapAsset,
		handleImportMapFile,
		sandbox,
		preview,
		canCreate,
	} = panel;
	const {
		setPixiUrl,
		setPixiDraftUrl,
		pixiNonce,
		setPixiNonce,
		probing,
		bridgeStatus,
		selectionHint,
		bridgeBusy,
		iframeRef,
		sanitizedPixiUrl,
		probeSandboxTargets,
		canMountIframe,
		effectiveIframeSrc,
		dispatchCreateImageTheater,
		handleIframeLoad,
		trouble,
	} = panel.bridge;
	return (
		<div className="relative isolate flex h-full min-h-0 flex-col">
			<AtlasToolbar panel={panel} />
			<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
				{sandbox ? (
					<>
						{preview && (
							<>
								{failedPreview !== preview.src && (
									<img
										src={preview.src}
										alt={preview.map.name}
										onError={() => setFailedPreview(preview.src)}
										className={`pointer-events-none absolute inset-0 h-full w-full ${fillPreview ? "object-cover" : "object-contain py-12"}`}
									/>
								)}
								<div className="absolute right-2 bottom-2 z-10 flex max-w-[calc(100%-110px)] items-center gap-2 rounded-lg bg-surface/95 p-1 pl-2.5 text-ui-11 shadow-pop">
									<span className="truncate text-ink-2" title={preview.map.name}>
										{failedPreview === preview.src
											? "无法预览，请导入其他地图"
											: canCreate
												? `底图预览 · ${preview.map.name}`
												: "仅供预览，暂不支持此格式建图"}
									</span>
									{failedPreview !== preview.src && (
										<button
											type="button"
											className="wy-btn shrink-0"
											onClick={() => setFillPreview(!fillPreview)}
										>
											{fillPreview ? "全图" : "铺满"}
										</button>
									)}
									{canCreate && (
										<button
											type="button"
											className="wy-primary shrink-0"
											disabled={bridgeBusy}
											onClick={() =>
												dispatchCreateImageTheater({
													name: preview.map.name,
													imageUrl: preview.src,
													imageRelPath: preview.map.relPath,
													gridPreset: "standard",
												})
											}
										>
											用此图建战区
										</button>
									)}
								</div>
							</>
						)}
						{canMountIframe && (trouble || bridgeBusy || selectionHint) && (
							<div
								role="status"
								className={`pointer-events-none absolute bottom-14 left-2 z-10 max-w-[90%] rounded-md bg-surface/95 px-2 py-1 text-ui-11 shadow-soft ${trouble ? "text-err" : "text-ink-2"}`}
							>
								{trouble || bridgeBusy ? bridgeStatus : selectionHint}
							</div>
						)}
						{!sanitizedPixiUrl || !effectiveIframeSrc ? (
							<div className="flex flex-1 items-center justify-center rounded-xl border border-border bg-surface p-6 text-center text-ui-12 text-ink-dim">
								连接地址无效，请在地图操作的开发者设置中切回内置沙盘。
							</div>
						) : !canMountIframe ? (
							<div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-border bg-surface p-6 text-center">
								<p className="text-ui-13 font-medium text-ink">
									{probing ? "正在探测外部调试沙盘服务…" : "未能连接外部沙盘"}
								</p>
								<p className="max-w-sm text-ui-12 text-ink-dim">
									可切回内置沙盘，或在开发者设置里检查连接地址。
								</p>
								<div className="flex flex-wrap items-center justify-center gap-2">
									<button
										type="button"
										onClick={() => {
											setPixiUrl(BUILTIN_PIXI_SANDBOX_URL);
											setPixiDraftUrl(BUILTIN_PIXI_SANDBOX_URL);
											setPixiNonce((n) => n + 1);
										}}
										className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90"
									>
										切回内置沙盘
									</button>
									<button
										type="button"
										disabled={probing}
										onClick={() => void probeSandboxTargets()}
										className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-50"
									>
										{probing ? "检测中…" : "重新检测"}
									</button>
									<button
										type="button"
										onClick={() => void getPi().openExternal({ url: sanitizedPixiUrl })}
										className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink"
									>
										在外部浏览器打开
									</button>
								</div>
							</div>
						) : (
							<iframe
								key={`${sanitizedPixiUrl}::${cwd ?? ""}::${pixiNonce}`}
								ref={iframeRef}
								src={effectiveIframeSrc}
								title="司命 Pixi 互动沙盘"
								sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals"
								onLoad={handleIframeLoad}
								className={`relative min-h-0 w-full flex-1 border-0 scheme-light dark:scheme-dark ${preview ? "bg-transparent" : "bg-[#201f1c]"}`}
							/>
						)}
					</>
				) : maps.length === 0 ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
						<p className="text-ui-14 font-medium text-ink">尚未导入地图</p>
						<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
							导入图片进行对比，或打开 .map 和 .json 快照进入动态沙盘。
						</p>
						<div className="flex flex-wrap items-center justify-center gap-2">
							{loadableSnapshots.length > 0 && (
								<button
									type="button"
									onClick={() => setMapMode("pixi-sandbox")}
									className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90"
								>
									已检测到 {loadableSnapshots.length} 份结构化沙盘地图，点击在动态沙盘中查看
								</button>
							)}
							{localWorkspace && (
								<button
									type="button"
									disabled={importingFile}
									onClick={() => void handleImportMapFile()}
									className={
										loadableSnapshots.length > 0
											? "rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
											: "rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink hover:opacity-90 disabled:opacity-50"
									}
								>
									{importingFile ? "导入中…" : "导入地图 / 快照"}
								</button>
							)}
							<button
								type="button"
								onClick={() =>
									fillWenyouPrompt(
										"请扫描 05-沙盘与图集/ 与 maps/ 下的地图与快照，调用 wenyou_inspect_map 或 wenyou_open_maps 分析当前疆域与变化。",
									)
								}
								className="rounded-lg border border-border px-3 py-1.5 text-ui-12 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
							>
								让司命检索并分析地图
							</button>
						</div>
					</div>
				) : !localWorkspace ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-border bg-surface p-6 text-center">
						<p className="text-ui-13 font-medium text-ink">SSH 远端工作区暂不支持本地静态图片直读</p>
						<p className="max-w-sm text-ui-12 leading-relaxed text-ink-dim">
							远端可对比两期快照，或切换到动态沙盘载入工程。在本机打开世界后可以直接编辑图片。
						</p>
					</div>
				) : mapMode === "single" ? (
					<ZoomableMapStage
						key={`left:${leftSrc}`}
						src={leftSrc}
						label={leftMap?.name ?? "主图"}
						single
						fill={fillSingle}
						viewport={leftViewport}
						onViewportChange={handleLeftViewport}
						onRevealOriginal={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
						onDeleteMap={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
						hasSnapshots={loadableSnapshots.length > 0}
						onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
					/>
				) : mapMode === "side-by-side" ? (
					<div className="grid min-h-0 flex-1 grid-cols-2 gap-2.5">
						<ZoomableMapStage
							key={`left:${leftSrc}`}
							src={leftSrc}
							label={leftMap?.name ?? "左图"}
							viewport={leftViewport}
							onViewportChange={handleLeftViewport}
							onRevealOriginal={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
							onDeleteMap={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
							hasSnapshots={loadableSnapshots.length > 0}
							onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
						/>
						<ZoomableMapStage
							key={`right:${rightSrc}`}
							src={rightSrc}
							label={rightMap?.name ?? "右图"}
							viewport={rightViewport}
							onViewportChange={handleRightViewport}
							onRevealOriginal={rightMap ? () => void handleRevealMapFile(rightMap.relPath) : undefined}
							onDeleteMap={rightMap ? () => void handleTrashMapAsset(rightMap.relPath, "map") : undefined}
							hasSnapshots={loadableSnapshots.length > 0}
							onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
						/>
					</div>
				) : (
					<SliderCompareStage
						key={JSON.stringify([leftSrc, rightSrc])}
						leftSrc={leftSrc}
						rightSrc={rightSrc}
						leftLabel={leftMap?.name ?? "前期"}
						rightLabel={rightMap?.name ?? "后期"}
						viewport={leftViewport}
						onViewportChange={handleLeftViewport}
						onRevealLeft={leftMap ? () => void handleRevealMapFile(leftMap.relPath) : undefined}
						onRevealRight={rightMap ? () => void handleRevealMapFile(rightMap.relPath) : undefined}
						onDeleteLeft={leftMap ? () => void handleTrashMapAsset(leftMap.relPath, "map") : undefined}
						hasSnapshots={loadableSnapshots.length > 0}
						onSwitchToSandbox={() => setMapMode("pixi-sandbox")}
					/>
				)}
			</div>
		</div>
	);
}
