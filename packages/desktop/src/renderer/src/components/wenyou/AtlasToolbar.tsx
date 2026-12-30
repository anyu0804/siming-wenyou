import { BUILTIN_PIXI_SANDBOX_URL, PIXI_SANDBOX_PRESET_URLS } from "@percho/shared";
import { getPi } from "../../api";
import type { WenyouMapMode } from "../../stores/wenyou-canvas";
import { DownloadIcon, GearIcon, MoreIcon } from "../icons";
import { Select } from "../ui/Select";
import { AtlasSnapshotDiff } from "./AtlasSnapshotDiff";
import type { AtlasPanel } from "./use-atlas-panel";
import { isBuiltinSandboxUrl } from "./use-atlas-sandbox";

const MODES: Array<{ id: WenyouMapMode; label: string }> = [
	{ id: "single", label: "单图精看" },
	{ id: "side-by-side", label: "双屏比对" },
	{ id: "slider", label: "卷帘比对" },
	{ id: "pixi-sandbox", label: "动态沙盘" },
];

const toolClass =
	"inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40";
const actionClass =
	"rounded-lg px-2.5 py-2 text-left text-ui-12 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40";

export function AtlasToolbar({ panel }: { panel: AtlasPanel }) {
	const {
		snapshots,
		loadableSnapshots,
		selectedSandboxSnapshot,
		diff,
		cwd,
		mapMode,
		setMapMode,
		localWorkspace,
		setRightMapPath,
		syncViewport,
		setSyncViewport,
		leftMap,
		rightMap,
		leftViewport,
		setRightViewport,
		toolsOpen,
		setToolsOpen,
		developerOpen,
		setDeveloperOpen,
		fillSingle,
		setFillSingle,
		toolbarRef,
		moreRef,
		importingFile,
		deletingAsset,
		leftSrc,
		adjustZoom,
		resetViewport,
		swapMaps,
		handleRevealMapFile,
		handleTrashMapAsset,
		handleImportMapFile,
		sandbox,
		preview,
		imageOptions,
		groupedOptions,
		changeAsset,
	} = panel;
	const {
		pixiDraftUrl,
		setPixiDraftUrl,
		probeMap,
		probing,
		bridgeReady,
		bridgeStatus,
		selectionHint,
		bridgeBusy,
		sanitizedPixiUrl,
		isBuiltinSandbox,
		canMountIframe,
		postBridgeContext,
		handleLoadSnapshotToSandbox,
		handleExportSandboxToWorkspace,
		handleResetSandbox,
		handleEditImageInSandbox,
		trouble,
		connect,
	} = panel.bridge;
	return (
		<div
			ref={toolbarRef}
			className={
				sandbox && isBuiltinSandbox
					? "absolute top-2 left-2 z-20 flex h-9 w-[154px] items-center rounded-lg bg-surface/95 p-1 shadow-pop"
					: "relative z-20 flex shrink-0 items-center gap-1 bg-canvas px-2 py-1"
			}
		>
			<Select
				ariaLabel="地图模式"
				value={mapMode}
				options={MODES.map((mode) => ({ value: mode.id, label: mode.label }))}
				variant="ghost"
				className="h-7 min-w-0 max-w-[92px] shrink px-1.5!"
				onChange={(value) => setMapMode(value as WenyouMapMode)}
			/>
			{sandbox ? (
				<button
					type="button"
					disabled={!bridgeReady || bridgeBusy || !cwd || !!preview}
					onClick={handleExportSandboxToWorkspace}
					className={`${toolClass} relative ml-auto w-7`}
					title={`存回工作区 · ${bridgeStatus}`}
				>
					<DownloadIcon size={15} />
					<span className="sr-only">存回工作区</span>
					<span
						aria-hidden
						className={`absolute top-0.5 right-0.5 size-1.5 rounded-full ${trouble ? "bg-err" : bridgeBusy || !bridgeReady ? "bg-ink-faint" : "bg-ok"}`}
					/>
				</button>
			) : (
				<>
					<div className="flex min-w-0 flex-1 items-center gap-1">
						{groupedOptions.length > 0 && (
							<Select
								ariaLabel="选择主图或左侧地图"
								variant="ghost"
								className="h-7 min-w-0 px-1.5!"
								value={leftMap ? `map:${leftMap.relPath}` : "选择地图"}
								options={groupedOptions}
								onChange={changeAsset}
							/>
						)}
						{mapMode !== "single" && imageOptions.length > 0 && (
							<>
								<button
									type="button"
									onClick={swapMaps}
									className={`${toolClass} w-6`}
									title="交换左右地图"
									aria-label="交换左右地图"
								>
									⇄
								</button>
								<Select
									ariaLabel="选择右侧比对地图"
									variant="ghost"
									className="h-7 min-w-0 px-1.5!"
									value={rightMap?.relPath ?? ""}
									options={imageOptions}
									onChange={setRightMapPath}
								/>
							</>
						)}
					</div>
					{leftMap && (
						<>
							<button
								type="button"
								onClick={() => adjustZoom(1 / 1.25)}
								className={`${toolClass} w-6`}
								aria-label="缩小地图"
							>
								−
							</button>
							<button
								type="button"
								onClick={resetViewport}
								title="复位缩放与位置"
								className={`${toolClass} w-11 tabular-nums`}
							>
								{Math.round(leftViewport.scale * 100)}%
							</button>
							<button
								type="button"
								onClick={() => adjustZoom(1.25)}
								className={`${toolClass} w-6`}
								aria-label="放大地图"
							>
								+
							</button>
							{mapMode === "single" && (
								<button
									type="button"
									onClick={() => {
										setFillSingle(!fillSingle);
										resetViewport();
									}}
									className={toolClass}
									title={fillSingle ? "查看完整地图" : "等比铺满视口，可拖动查看边缘"}
								>
									{fillSingle ? "全图" : "铺满"}
								</button>
							)}
						</>
					)}
				</>
			)}
			<button
				type="button"
				aria-label="地图操作"
				ref={moreRef}
				aria-expanded={toolsOpen}
				title="地图操作"
				className={`${toolClass} ml-auto w-7 ${toolsOpen ? "bg-hover" : ""}`}
				onClick={() => setToolsOpen(!toolsOpen)}
			>
				<MoreIcon size={16} />
			</button>

			{toolsOpen && (
				<section
					aria-label="地图操作面板"
					className={`absolute top-full z-30 mt-1 grid w-80 max-w-[calc(100vw-32px)] gap-1 overflow-y-auto rounded-xl bg-surface p-2 shadow-pop ${sandbox ? "left-0" : "right-2"}`}
					style={{ maxHeight: "min(62vh, 440px)" }}
				>
					{sandbox ? (
						<>
							<div className="px-2.5 py-1.5 text-ui-11 break-all text-ink-dim">
								{bridgeStatus}
								{selectionHint ? ` · ${selectionHint}` : ""}
							</div>
							{canMountIframe && groupedOptions.length > 0 && (
								<Select
									ariaLabel="选择要载入沙盘的工作区快照"
									value={selectedSandboxSnapshot ? `snapshot:${selectedSandboxSnapshot}` : "选择地图"}
									options={groupedOptions}
									onChange={changeAsset}
								/>
							)}
							{canMountIframe && loadableSnapshots.length > 0 && (
								<div className="flex justify-between">
									<button
										type="button"
										disabled={!bridgeReady || bridgeBusy || !selectedSandboxSnapshot}
										onClick={() => {
											setToolsOpen(false);
											void handleLoadSnapshotToSandbox();
										}}
										className={`${actionClass} text-accent`}
									>
										载入快照
									</button>
									{localWorkspace && selectedSandboxSnapshot && (
										<button
											type="button"
											disabled={deletingAsset}
											onClick={() => void handleTrashMapAsset(selectedSandboxSnapshot, "snapshot")}
											className={`${actionClass} hover:text-err`}
											title="将选中快照移入系统回收站"
										>
											删除快照
										</button>
									)}
								</div>
							)}
							{canMountIframe && (
								<button
									type="button"
									disabled={!bridgeReady || bridgeBusy}
									onClick={handleResetSandbox}
									className={`${actionClass} hover:text-err`}
									title="清空当前战区缓存与自动暂存，保留历史快照"
								>
									清空沙盘
								</button>
							)}
							<div className="fade-rule" />
							<button
								type="button"
								className={actionClass}
								aria-expanded={developerOpen}
								onClick={() => setDeveloperOpen(!developerOpen)}
							>
								<GearIcon className="mr-1.5 inline" />
								开发者设置
							</button>
							{developerOpen && (
								<div className="grid gap-2 px-1 pb-1">
									<div className="flex flex-wrap gap-1">
										{PIXI_SANDBOX_PRESET_URLS.map((preset) => {
											const url = new URL(preset);
											const active = sanitizedPixiUrl === url.toString();
											const probe = probeMap[url.toString()];
											return (
												<button
													key={preset}
													type="button"
													className={`${toolClass} ${active ? "bg-hover text-accent" : ""}`}
													aria-pressed={active}
													onClick={() => connect(preset)}
													title={probe?.reachable ? `在线 · ${probe.latencyMs}ms` : url.toString()}
												>
													{isBuiltinSandboxUrl(preset) ? "内置沙盘" : `:${url.port}`}
												</button>
											);
										})}
									</div>
									<input
										type="url"
										aria-label="沙盘服务地址"
										value={pixiDraftUrl}
										onChange={(event) => setPixiDraftUrl(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter") connect(pixiDraftUrl);
										}}
										placeholder={BUILTIN_PIXI_SANDBOX_URL}
										className="min-w-0 rounded-lg bg-hover px-2 py-1.5 text-ui-12 text-ink"
									/>
									<div className="flex flex-wrap gap-1">
										<button
											type="button"
											disabled={probing}
											className={toolClass}
											onClick={() => connect(pixiDraftUrl)}
										>
											{probing ? "检测中…" : isBuiltinSandboxUrl(pixiDraftUrl) ? "刷新" : "连接"}
										</button>
										<button
											type="button"
											disabled={!bridgeReady}
											className={toolClass}
											onClick={() => postBridgeContext(false)}
										>
											同步上下文
										</button>
										{sanitizedPixiUrl && !isBuiltinSandbox && (
											<button
												type="button"
												onClick={() => void getPi().openExternal({ url: sanitizedPixiUrl })}
												className={toolClass}
											>
												外部打开
											</button>
										)}
									</div>
								</div>
							)}
						</>
					) : (
						<>
							{mapMode === "side-by-side" && (
								<button
									type="button"
									aria-pressed={syncViewport}
									onClick={() => {
										setSyncViewport(!syncViewport);
										if (!syncViewport) setRightViewport(leftViewport);
									}}
									className={actionClass}
								>
									{syncViewport ? "取消同步缩放与平移" : "同步缩放与平移"}
								</button>
							)}
							{localWorkspace && leftMap && leftSrc && (
								<button
									type="button"
									onClick={handleEditImageInSandbox}
									className={`${actionClass} text-accent`}
								>
									在沙盘中编辑此图
								</button>
							)}
							{localWorkspace && (
								<button
									type="button"
									disabled={importingFile}
									onClick={() => void handleImportMapFile()}
									className={actionClass}
								>
									{importingFile ? "导入中…" : "导入地图"}
								</button>
							)}
							{localWorkspace && leftMap && (
								<>
									<button
										type="button"
										className={actionClass}
										onClick={() => void handleRevealMapFile(leftMap.relPath)}
									>
										定位原图
									</button>
									<button
										type="button"
										disabled={deletingAsset}
										onClick={() => void handleTrashMapAsset(leftMap.relPath, "map")}
										className={`${actionClass} hover:text-err`}
										title="将当前地图移入系统回收站"
									>
										删除此图
									</button>
								</>
							)}
							<div className="px-2.5 py-1 text-ui-11 text-ink-dim">滚轮缩放 · 拖动平移 · 双击放大或复位</div>
						</>
					)}
					{!sandbox && snapshots.length >= 2 && <AtlasSnapshotDiff diff={diff} actionClass={actionClass} />}
				</section>
			)}
		</div>
	);
}
