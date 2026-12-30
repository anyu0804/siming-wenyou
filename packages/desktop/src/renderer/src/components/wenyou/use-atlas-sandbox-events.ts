import {
	WENYOU_EMPTY_SANDBOX_CONTENT,
	WENYOU_MAP_BRIDGE_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
	type WenyouBridgeSandboxMessage,
} from "@percho/shared";
import { useEffect } from "react";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import type { SandboxEvents } from "./use-atlas-sandbox";
import { sameDirectoryPath } from "./wenyou-helpers";

function defaultExportFileName(era?: string): string {
	const now = new Date();
	const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
	const safeEra = (era ?? "")
		.trim()
		.replace(/[\\/:*?"<>|\s]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 24);
	return safeEra ? `沙盘快照-${safeEra}-${stamp}.json` : `沙盘快照-${stamp}.json`;
}

export function useAtlasSandboxEvents({
	cwd,
	overview,
	mapMode,
	openSourceContext,
	rawCwd,
	setBridgeReady,
	setBridgeStatus,
	setSelectionHint,
	setBridgeBusy,
	setBlankSession,
	mountedRef,
	cwdRef,
	worldGenRef,
	autoRestoreSeqRef,
	loadSnapshotSeqRef,
	pendingExportRef,
	pendingResetRef,
	pendingSnapshotLoadRef,
	pendingImageTheaterRef,
	autoRestoredKeyRef,
	silentAutoLoadRef,
	intentionallyEmptyKeyRef,
	iframeRef,
	clearBridgeTimer,
	restoreKey,
	isBuiltinSandbox,
	effectiveWorkspaceKey,
	targetOrigin,
	dispatchLoadSnapshotByPath,
	dispatchCreateImageTheater,
	flushAutosave,
	attemptAutoRestoreSnapshot,
	postBridgeContext,
}: SandboxEvents) {
	useEffect(() => {
		if (mapMode !== "pixi-sandbox") return;
		const matchesWorkspaceKey = (payloadWorkspaceKey?: string): boolean => {
			if (!payloadWorkspaceKey) {
				return isBuiltinSandbox && !rawCwd;
			}
			if (!effectiveWorkspaceKey) return false;
			if (isBuiltinSandbox) {
				return sameDirectoryPath(payloadWorkspaceKey, effectiveWorkspaceKey);
			}
			return payloadWorkspaceKey.trim() === effectiveWorkspaceKey;
		};
		const onMessage = (event: MessageEvent) => {
			if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current.contentWindow) return;
			const originOk =
				Boolean(targetOrigin) &&
				(event.origin === targetOrigin ||
					(isBuiltinSandbox &&
						(event.origin.startsWith(`${WENYOU_SANDBOX_PROTOCOL}://`) || event.origin === "null")));
			if (!originOk) return;
			const data = event.data as WenyouBridgeSandboxMessage | null;
			if (!data || data.protocol !== WENYOU_MAP_BRIDGE_PROTOCOL) return;

			switch (data.type) {
				case "ready":
				case "pong": {
					setBridgeReady(true);
					postBridgeContext(true);
					const empty = data.payload.activeMapId === null;
					if (!empty || data.payload.intentionallyEmpty || data.payload.theaterCount > 0)
						setBlankSession(null);
					let intentionalClear = empty && data.payload.intentionallyEmpty === true;
					if (pendingResetRef.current && data.type === "ready") {
						if (data.requestId !== pendingResetRef.current) break;
						clearBridgeTimer();
						pendingResetRef.current = null;
						setBridgeBusy(false);
						// Legacy external sandboxes respond with the matching id and an empty map.
						intentionalClear ||= empty && !isBuiltinSandbox;
						if (!intentionalClear) {
							setBridgeStatus("清空沙盘失败：沙盘未确认已清空");
							break;
						}
					}
					if (data.type === "ready" && intentionalClear) {
						// Cancel a restore already reading a file and supersede older queued saves.
						autoRestoreSeqRef.current += 1;
						loadSnapshotSeqRef.current += 1;
						setBridgeBusy(false);
						autoRestoredKeyRef.current = restoreKey;
						setSelectionHint(null);
						setBridgeStatus("已清空当前沙盘");
						if (
							cwd &&
							matchesWorkspaceKey(data.payload.workspaceKey) &&
							intentionallyEmptyKeyRef.current !== restoreKey
						) {
							intentionallyEmptyKeyRef.current = restoreKey;
							void flushAutosave(cwd, WENYOU_EMPTY_SANDBOX_CONTENT);
						}
					}
					if (data.type === "ready" && !empty) {
						// Non-empty startup is also a completed startup: a later empty update must not reload old data.
						autoRestoredKeyRef.current = restoreKey;
						autoRestoreSeqRef.current += 1;
						intentionallyEmptyKeyRef.current = null;
					}
					const mapPart = data.payload.mapName ? ` · ${data.payload.mapName}` : "";
					if (!intentionalClear) setBridgeStatus(`已握手 v${data.payload.version}${mapPart}`);
					if (pendingImageTheaterRef.current) {
						const req = pendingImageTheaterRef.current;
						pendingImageTheaterRef.current = null;
						if (req.targetCwd === cwdRef.current) {
							autoRestoredKeyRef.current = restoreKey;
							dispatchCreateImageTheater(req);
						}
					} else if (pendingSnapshotLoadRef.current) {
						const req = pendingSnapshotLoadRef.current;
						pendingSnapshotLoadRef.current = null;
						if (req.targetCwd && req.targetCwd === cwdRef.current) {
							autoRestoredKeyRef.current = restoreKey;
							void dispatchLoadSnapshotByPath(req.targetCwd, req.relPath);
						}
					} else if (
						data.type === "ready" &&
						data.payload.activeMapId === null &&
						cwd &&
						autoRestoredKeyRef.current !== restoreKey
					) {
						autoRestoredKeyRef.current = restoreKey;
						void attemptAutoRestoreSnapshot(
							cwd,
							isBuiltinSandbox &&
								data.payload.theaterCount === 0 &&
								matchesWorkspaceKey(data.payload.workspaceKey),
						);
					}
					break;
				}
				case "context_acked": {
					setBridgeReady(true);
					if (!pendingResetRef.current && intentionallyEmptyKeyRef.current !== restoreKey) {
						setBridgeStatus(`上下文已确认（${data.payload.currentEra || overview?.currentEra || "当前"}）`);
					}
					break;
				}
				case "project_loaded": {
					clearBridgeTimer();
					setBridgeBusy(false);
					const wasAutoLoad = silentAutoLoadRef.current;
					silentAutoLoadRef.current = false;
					if (data.payload.ok) {
						setBlankSession(null);
						const name = data.payload.mapName || data.payload.activeMapId || "快照";
						setBridgeStatus(wasAutoLoad ? `已自动恢复沙盘：${name}` : `已载入沙盘：${name}`);
						if (!wasAutoLoad) {
							pushExtensionToast("info", `已载入沙盘：${name}`, "司命");
						}
					} else {
						const reason = data.payload.error || "未知错误";
						setBridgeStatus(`载入失败：${reason}`);
						if (!wasAutoLoad) {
							pushExtensionToast("error", `沙盘载入失败：${reason}`, "司命");
						}
					}
					if (pendingImageTheaterRef.current) {
						const req = pendingImageTheaterRef.current;
						pendingImageTheaterRef.current = null;
						if (req.targetCwd === cwdRef.current) {
							dispatchCreateImageTheater(req);
						}
					}
					break;
				}
				case "image_theater_created": {
					clearBridgeTimer();
					setBridgeBusy(false);
					if (data.payload.ok) {
						setBlankSession(null);
						const name = data.payload.mapName || data.payload.activeMapId || "图片战区";
						const cellPart =
							typeof data.payload.cellCount === "number" ? `（${data.payload.cellCount} 格）` : "";
						setBridgeStatus(`已导入图片沙盘：${name}${cellPart}`);
						pushExtensionToast("info", `已将「${name}」载入动态沙盘${cellPart}`, "司命");
					} else {
						const reason = data.payload.error || "未知错误";
						setBridgeStatus(`导入图片失败：${reason}`);
						pushExtensionToast("error", `导入图片沙盘失败：${reason}`, "司命");
					}
					break;
				}
				case "autosave_project": {
					if (
						!cwd ||
						!matchesWorkspaceKey(data.payload.workspaceKey) ||
						intentionallyEmptyKeyRef.current === restoreKey
					) {
						break;
					}
					if (
						typeof data.payload.projectJson === "string" &&
						data.payload.projectJson.length > 0 &&
						data.payload.projectJson.trim() !== WENYOU_EMPTY_SANDBOX_CONTENT
					) {
						void flushAutosave(cwd, data.payload.projectJson);
					}
					break;
				}
				case "project_exported": {
					clearBridgeTimer();
					const shouldSave = pendingExportRef.current;
					pendingExportRef.current = false;
					setBridgeBusy(false);
					if (!data.payload.ok || !data.payload.projectJson) {
						const reason = data.payload.error || "沙盘未返回工程数据";
						setBridgeStatus(`导出失败：${reason}`);
						pushExtensionToast("error", `沙盘导出失败：${reason}`, "司命");
						break;
					}
					if (!shouldSave || !cwd || !matchesWorkspaceKey(data.payload.workspaceKey)) break;
					const targetCwd = cwd;
					const exportWorldGen = worldGenRef.current;
					const fileName = defaultExportFileName(overview?.currentEra);
					void getExecutionApi(targetCwd)
						.wenyouSaveMapSnapshot({
							cwd: targetCwd,
							fileName,
							content: data.payload.projectJson,
						})
						.then((saved) => {
							if (
								!mountedRef.current ||
								cwdRef.current !== targetCwd ||
								worldGenRef.current !== exportWorldGen
							) {
								return;
							}
							setBridgeStatus(`已存回 ${saved.relPath}`);
							pushExtensionToast("info", `沙盘工程已存回 ${saved.relPath}`, "司命");
							// map_snapshot_saved 由全局事件桥刷新概览，概览变化会同步快照索引。
						})
						.catch((err) => {
							if (
								!mountedRef.current ||
								cwdRef.current !== targetCwd ||
								worldGenRef.current !== exportWorldGen
							) {
								return;
							}
							const msg = err instanceof Error ? err.message : String(err);
							setBridgeStatus(`存回失败：${msg}`);
							pushExtensionToast("error", `存回工作区失败：${msg}`, "司命");
						});
					break;
				}
				case "selection_changed": {
					const p = data.payload;
					if (p.kind === "burg") {
						setSelectionHint(`城邦：${p.name}${p.stateName ? `（${p.stateName}）` : ""}`);
					} else {
						setSelectionHint(
							`部队：${p.name}${typeof p.personnel === "number" ? ` · ${p.personnel}人` : ""}`,
						);
					}
					break;
				}
				case "focus_source": {
					if (typeof data.payload.sourceId === "string" && data.payload.sourceId.trim()) {
						void openSourceContext(data.payload.sourceId, data.payload.highlightQuote);
					}
					break;
				}
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [
		cwd,
		overview?.currentEra,
		mapMode,
		openSourceContext,
		rawCwd,
		setBridgeReady,
		setBridgeStatus,
		setSelectionHint,
		setBridgeBusy,
		setBlankSession,
		mountedRef,
		cwdRef,
		worldGenRef,
		autoRestoreSeqRef,
		loadSnapshotSeqRef,
		pendingExportRef,
		pendingResetRef,
		pendingSnapshotLoadRef,
		pendingImageTheaterRef,
		autoRestoredKeyRef,
		silentAutoLoadRef,
		intentionallyEmptyKeyRef,
		iframeRef,
		clearBridgeTimer,
		restoreKey,
		isBuiltinSandbox,
		effectiveWorkspaceKey,
		targetOrigin,
		dispatchLoadSnapshotByPath,
		dispatchCreateImageTheater,
		flushAutosave,
		attemptAutoRestoreSnapshot,
		postBridgeContext,
	]);
}
