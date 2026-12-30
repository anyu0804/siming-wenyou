import {
	BUILTIN_PIXI_SANDBOX_URL,
	buildBuiltinSandboxUrl,
	type MapAssetItem,
	PIXI_SANDBOX_PRESET_URLS,
	type SandboxProbeResult,
	WENYOU_ACTIVE_SANDBOX_FILE,
	WENYOU_ACTIVE_SANDBOX_PATH,
	WENYOU_EMPTY_SANDBOX_CONTENT,
	WENYOU_MAP_BRIDGE_PROTOCOL,
	WENYOU_SANDBOX_PROTOCOL,
	type WenyouBridgeHostMessage,
} from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { pushExtensionToast } from "../../stores/toasts";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { isSandboxLoadableSnapshot } from "./AtlasSnapshotDiff";
import { buildOpaqueWorkspaceKey, sanitizePixiSandboxUrl } from "./wenyou-helpers";

// A pending clear must outlive the iframe/panel that sent it, yet must not
// overtake a later edit from a newly mounted panel for the same workspace.
type RunSandboxAutosave = () => Promise<void>;
const workspaceAutosaves = new Map<string, { queued?: RunSandboxAutosave }>();

function queueSandboxAutosave(cwd: string, run: RunSandboxAutosave): void {
	const existing = workspaceAutosaves.get(cwd);
	if (existing) {
		existing.queued = run;
		return;
	}
	const slot: { queued?: RunSandboxAutosave } = {};
	workspaceAutosaves.set(cwd, slot);
	void (async () => {
		let next: RunSandboxAutosave | undefined = run;
		try {
			while (next) {
				await next();
				next = slot.queued;
				slot.queued = undefined;
			}
		} finally {
			workspaceAutosaves.delete(cwd);
		}
	})();
}

export function isBuiltinSandboxUrl(rawUrl: string): boolean {
	try {
		return new URL(rawUrl).protocol === `${WENYOU_SANDBOX_PROTOCOL}:`;
	} catch {
		return false;
	}
}

function isHttpSandboxUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname);
	} catch {
		return false;
	}
}

function createBridgeToken(): string {
	if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
		const bytes = new Uint8Array(16);
		crypto.getRandomValues(bytes);
		return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

interface SandboxInput
	extends Pick<
		ReturnType<typeof useWenyouCanvasStore.getState>,
		"cwd" | "overview" | "mapMode" | "setMapMode"
	> {
	rawCwd: string | null;
	localWorkspace: boolean;
	leftMap: MapAssetItem | null;
	leftSrc: string | null;
	selectedSandboxSnapshot: string;
	setSelectedSandboxSnapshot: (path: string) => void;
}

export function useAtlasSandbox({
	cwd,
	overview,
	mapMode,
	setMapMode,
	rawCwd,
	localWorkspace,
	leftMap,
	leftSrc,
	selectedSandboxSnapshot,
	setSelectedSandboxSnapshot,
}: SandboxInput) {
	const pixiUrl = useWenyouCanvasStore((s) => s.pixiUrl);
	const setPixiUrl = useWenyouCanvasStore((s) => s.setPixiUrl);
	const openSourceContext = useWenyouCanvasStore((s) => s.openSourceContext);
	// Pixi 沙盘探测与双向桥接状态
	const [pixiDraftUrl, setPixiDraftUrl] = useState(pixiUrl);
	const [pixiNonce, setPixiNonce] = useState(0);
	const [probeMap, setProbeMap] = useState<Record<string, SandboxProbeResult>>({});
	const [probing, setProbing] = useState(false);
	const [bridgeReady, setBridgeReady] = useState(false);
	const [bridgeStatus, setBridgeStatus] = useState<string>("等待沙盘连接");
	const [selectionHint, setSelectionHint] = useState<string | null>(null);
	const [bridgeBusy, setBridgeBusy] = useState(false);
	const [blankSession, setBlankSession] = useState<string | null>(null);
	const mountedRef = useRef(true);
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;
	const worldGenRef = useRef(0);
	const bridgeReadyRef = useRef(bridgeReady);
	bridgeReadyRef.current = bridgeReady;
	const autoRestoreSeqRef = useRef(0);
	const loadSnapshotSeqRef = useRef(0);
	const pendingExportRef = useRef(false);
	const pendingResetRef = useRef<string | null>(null);
	const pendingSnapshotLoadRef = useRef<{ targetCwd: string | null; relPath: string } | null>(null);
	const pendingImageTheaterRef = useRef<{
		targetCwd: string | null;
		name: string;
		imageUrl: string;
		imageRelPath: string;
		gridPreset: "coarse" | "standard" | "fine";
	} | null>(null);
	const autoRestoredKeyRef = useRef<string | null>(null);
	const silentAutoLoadRef = useRef(false);
	const intentionallyEmptyKeyRef = useRef<string | null>(null);
	const bridgeTimerRef = useRef<number | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const sandboxSessionKeyRef = useRef("");

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const clearBridgeTimer = useCallback(() => {
		if (bridgeTimerRef.current !== null) {
			window.clearTimeout(bridgeTimerRef.current);
			bridgeTimerRef.current = null;
		}
	}, []);

	const armBridgeTimeout = useCallback(
		(timeoutMessage: string) => {
			clearBridgeTimer();
			bridgeTimerRef.current = window.setTimeout(() => {
				bridgeTimerRef.current = null;
				pendingExportRef.current = false;
				pendingResetRef.current = null;
				setBridgeBusy(false);
				setBridgeStatus(timeoutMessage);
			}, 8000);
		},
		[clearBridgeTimer],
	);

	useEffect(() => clearBridgeTimer, [clearBridgeTimer]);

	// 切换世界时清空桥接状态；已确认的清空标记只写回原工作区。
	useEffect(() => {
		if (cwd !== cwdRef.current) return;
		worldGenRef.current += 1;
		pendingImageTheaterRef.current = null;
		pendingSnapshotLoadRef.current = null;
		intentionallyEmptyKeyRef.current = null;
		setBridgeStatus("等待沙盘连接");
	}, [cwd]);

	useEffect(() => {
		setPixiDraftUrl(pixiUrl);
	}, [pixiUrl]);

	const sanitizedPixiUrl = useMemo(() => sanitizePixiSandboxUrl(pixiUrl), [pixiUrl]);
	const restoreKey = `${cwd ?? ""}::${sanitizedPixiUrl ?? ""}::${pixiNonce}`;
	sandboxSessionKeyRef.current = `${restoreKey}::${mapMode}`;

	const isBuiltinSandbox = useMemo(
		() => Boolean(sanitizedPixiUrl && isBuiltinSandboxUrl(sanitizedPixiUrl)),
		[sanitizedPixiUrl],
	);

	const effectiveWorkspaceKey = useMemo(() => {
		if (!rawCwd) return undefined;
		return isBuiltinSandbox ? rawCwd : buildOpaqueWorkspaceKey(rawCwd);
	}, [rawCwd, isBuiltinSandbox]);

	const targetOrigin = useMemo(() => {
		if (!sanitizedPixiUrl) return null;
		try {
			const u = new URL(sanitizedPixiUrl);
			if (u.protocol === `${WENYOU_SANDBOX_PROTOCOL}:`) {
				return u.origin && u.origin !== "null" ? u.origin : `${WENYOU_SANDBOX_PROTOCOL}://${u.host || "app"}`;
			}
			return u.origin;
		} catch {
			return null;
		}
	}, [sanitizedPixiUrl]);

	const probeSandboxTargets = useCallback(
		async (overrideUrl?: string | null) => {
			const targets = new Set<string>(
				PIXI_SANDBOX_PRESET_URLS.filter((u) => isHttpSandboxUrl(u)).map((u) => new URL(u).toString()),
			);
			const active = overrideUrl ?? sanitizedPixiUrl;
			if (active && isHttpSandboxUrl(active)) {
				targets.add(new URL(active).toString());
			}
			if (targets.size === 0) return;
			setProbing(true);
			try {
				const entries = await Promise.all(
					[...targets].map(async (u) => {
						const res = await getPi().wenyouProbeSandbox({ url: u, timeoutMs: 800 });
						return [u, res] as const;
					}),
				);
				setProbeMap((prev) => {
					const next = { ...prev };
					for (const [u, res] of entries) next[u] = res;
					return next;
				});
			} finally {
				setProbing(false);
			}
		},
		[sanitizedPixiUrl],
	);

	useEffect(() => {
		// 切换世界、沙盘地址或重新加载时，即使模式不变也要作废旧 iframe 的读档和定时器。
		void restoreKey;
		autoRestoreSeqRef.current += 1;
		loadSnapshotSeqRef.current += 1;
		clearBridgeTimer();
		pendingResetRef.current = null;
		pendingExportRef.current = false;
		silentAutoLoadRef.current = false;
		autoRestoredKeyRef.current = null;
		setBridgeBusy(false);
		setBridgeReady(false);
		setBlankSession(null);
		setSelectionHint(null);
		if (mapMode !== "pixi-sandbox") {
			pendingImageTheaterRef.current = null;
			pendingSnapshotLoadRef.current = null;
			return;
		}
	}, [mapMode, restoreKey, clearBridgeTimer]);

	useEffect(() => {
		if (mapMode === "pixi-sandbox" && !isBuiltinSandbox) void probeSandboxTargets();
	}, [mapMode, isBuiltinSandbox, probeSandboxTargets]);

	const activeProbe = sanitizedPixiUrl ? probeMap[sanitizedPixiUrl] : undefined;
	const isHttpTarget = sanitizedPixiUrl ? isHttpSandboxUrl(sanitizedPixiUrl) : false;
	const canMountIframe =
		Boolean(sanitizedPixiUrl) && (isBuiltinSandbox || !isHttpTarget || activeProbe?.reachable === true);

	const iframeMountKey = `${sanitizedPixiUrl ?? ""}::${cwd ?? ""}::${pixiNonce}::${mapMode}::${canMountIframe ? "1" : "0"}`;
	const bridgeToken = useMemo(() => {
		void iframeMountKey;
		return createBridgeToken();
	}, [iframeMountKey]);

	const effectiveIframeSrc = useMemo(() => {
		if (!sanitizedPixiUrl) return null;
		const baseUrl = isBuiltinSandbox ? buildBuiltinSandboxUrl(rawCwd) : sanitizedPixiUrl;
		try {
			const parsed = new URL(baseUrl);
			parsed.searchParams.set("bridgeToken", bridgeToken);
			return parsed.toString();
		} catch {
			return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}bridgeToken=${encodeURIComponent(bridgeToken)}`;
		}
	}, [sanitizedPixiUrl, isBuiltinSandbox, rawCwd, bridgeToken]);

	const sendHostMessage = useCallback(
		(msg: WenyouBridgeHostMessage): boolean => {
			if (!iframeRef.current?.contentWindow || !targetOrigin) return false;
			const payloadWithToken: WenyouBridgeHostMessage = {
				...msg,
				bridgeToken,
			};
			iframeRef.current.contentWindow.postMessage(payloadWithToken, targetOrigin);
			return true;
		},
		[targetOrigin, bridgeToken],
	);

	const dispatchLoadSnapshotByPath = useCallback(
		async (requestCwd: string, requestRelPath: string) => {
			// 手动选中的快照优先。后台自恢复可能仍在读取旧文件，不能随后强制覆盖。
			autoRestoreSeqRef.current += 1;
			autoRestoredKeyRef.current = restoreKey;
			const requestWorldGen = worldGenRef.current;
			const requestSeq = ++loadSnapshotSeqRef.current;
			const requestSessionKey = sandboxSessionKeyRef.current;
			const isStale = () =>
				!mountedRef.current ||
				cwdRef.current !== requestCwd ||
				worldGenRef.current !== requestWorldGen ||
				loadSnapshotSeqRef.current !== requestSeq ||
				sandboxSessionKeyRef.current !== requestSessionKey;
			setBridgeBusy(true);
			try {
				const raw = await getExecutionApi(requestCwd).wenyouReadMapSnapshotRaw({
					cwd: requestCwd,
					relPath: requestRelPath,
				});
				// 异步读取期间若已切换世界、卸载或重建沙盘，立即中止，绝不向新世界 iframe 发送 forceOverwrite load_project
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				const ok = sendHostMessage({
					protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
					type: "load_project",
					requestId: `load-${Date.now()}`,
					payload: {
						fileName: raw.fileName,
						projectJson: raw.content,
						forceOverwrite: true,
					},
				});
				if (!ok) {
					setBridgeBusy(false);
					pushExtensionToast("warning", "沙盘尚未就绪，无法发送快照", "司命");
					return;
				}
				setBridgeStatus(`正在载入 ${raw.fileName}…`);
				armBridgeTimeout("载入快照超时，请确认沙盘已更新至支持桥接的版本");
			} catch (error) {
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				clearBridgeTimer();
				setBridgeBusy(false);
				pushExtensionToast(
					"error",
					`读取快照失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			}
		},
		[sendHostMessage, armBridgeTimeout, clearBridgeTimer, restoreKey],
	);

	const ensureSandboxUrlReady = useCallback(() => {
		if (!sanitizedPixiUrl || (!isBuiltinSandbox && isHttpTarget && activeProbe?.reachable !== true)) {
			setPixiUrl(BUILTIN_PIXI_SANDBOX_URL);
			setPixiDraftUrl(BUILTIN_PIXI_SANDBOX_URL);
		}
	}, [sanitizedPixiUrl, isBuiltinSandbox, isHttpTarget, activeProbe?.reachable, setPixiUrl]);

	const openSnapshotInSandbox = useCallback(
		(relPath: string) => {
			if (!cwd || !relPath) return;
			setSelectedSandboxSnapshot(relPath);
			ensureSandboxUrlReady();
			if (mapMode === "pixi-sandbox" && bridgeReadyRef.current) {
				pendingSnapshotLoadRef.current = null;
				void dispatchLoadSnapshotByPath(cwd, relPath);
			} else {
				pendingSnapshotLoadRef.current = { targetCwd: cwd, relPath };
				setMapMode("pixi-sandbox");
			}
		},
		[cwd, mapMode, ensureSandboxUrlReady, dispatchLoadSnapshotByPath, setMapMode, setSelectedSandboxSnapshot],
	);

	const dispatchCreateImageTheater = useCallback(
		(req: {
			name: string;
			imageUrl: string;
			imageRelPath: string;
			gridPreset: "coarse" | "standard" | "fine";
		}) => {
			const ok = sendHostMessage({
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "create_image_theater",
				requestId: `img-${Date.now()}`,
				payload: {
					name: req.name,
					imageUrl: req.imageUrl,
					imageRelPath: req.imageRelPath,
					gridPreset: req.gridPreset,
				},
			});
			if (ok) {
				setBridgeBusy(true);
				setBridgeStatus(`正在将「${req.name}」导入动态沙盘…`);
				armBridgeTimeout("导入图片底图超时，请确认沙盘已就绪");
			}
			return ok;
		},
		[sendHostMessage, armBridgeTimeout],
	);

	const flushAutosave = useCallback((targetCwd: string, projectJson: string) => {
		const intentionallyEmpty = projectJson === WENYOU_EMPTY_SANDBOX_CONTENT;
		const requestWorldGen = worldGenRef.current;
		const isSameWorld = () =>
			mountedRef.current && cwdRef.current === targetCwd && worldGenRef.current === requestWorldGen;
		queueSandboxAutosave(targetCwd, async () => {
			// Each accepted payload carries its already-validated destination.
			// Navigation affects only status updates, never the destination or queue order.
			try {
				const saved = await getExecutionApi(targetCwd).wenyouSaveMapSnapshot({
					cwd: targetCwd,
					fileName: WENYOU_ACTIVE_SANDBOX_FILE,
					content: projectJson,
				});
				if (isSameWorld()) {
					setBridgeStatus(intentionallyEmpty ? "已清空并同步当前沙盘" : `已自动同步至 ${saved.relPath}`);
				}
			} catch (err) {
				if (isSameWorld()) {
					const msg = err instanceof Error ? err.message : String(err);
					setBridgeStatus(`自动同步失败：${msg}`);
				}
			}
		});
	}, []);

	const attemptAutoRestoreSnapshot = useCallback(
		async (targetCwd: string, canPreview: boolean) => {
			const seq = ++autoRestoreSeqRef.current;
			const requestWorldGen = worldGenRef.current;
			const requestSessionKey = sandboxSessionKeyRef.current;
			const isStale = () =>
				!mountedRef.current ||
				seq !== autoRestoreSeqRef.current ||
				cwdRef.current !== targetCwd ||
				worldGenRef.current !== requestWorldGen ||
				sandboxSessionKeyRef.current !== requestSessionKey ||
				Boolean(pendingImageTheaterRef.current) ||
				Boolean(pendingSnapshotLoadRef.current) ||
				pendingResetRef.current;
			try {
				const list = await getExecutionApi(targetCwd).wenyouListMapSnapshots({ cwd: targetCwd });
				if (isStale()) return;
				// Deliberately empty is persisted separately from "no autosave yet".
				if (list.some((s) => s.relPath === WENYOU_ACTIVE_SANDBOX_PATH && s.intentionallyEmpty)) return;
				const activeFile = list.find(
					(s) =>
						s.format === "wenyou-project" &&
						(s.relPath === WENYOU_ACTIVE_SANDBOX_PATH || s.name === "active-sandbox"),
				);
				const latestLoadable = [...list]
					.filter(isSandboxLoadableSnapshot)
					.sort((a, b) => b.modifiedAt - a.modifiedAt)[0];
				const target = activeFile ?? latestLoadable;
				if (!target) {
					if (canPreview) setBlankSession(requestSessionKey);
					return;
				}
				const raw = await getExecutionApi(targetCwd).wenyouReadMapSnapshotRaw({
					cwd: targetCwd,
					relPath: target.relPath,
				});
				if (isStale()) return;
				silentAutoLoadRef.current = true;
				const ok = sendHostMessage({
					protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
					type: "load_project",
					requestId: `autoload-${Date.now()}`,
					payload: {
						fileName: raw.fileName,
						projectJson: raw.content,
						forceOverwrite: true,
					},
				});
				if (ok) {
					setBridgeBusy(true);
					setBridgeStatus(`正在恢复上次沙盘：${raw.fileName}…`);
					armBridgeTimeout("自动恢复沙盘超时");
				} else {
					silentAutoLoadRef.current = false;
				}
			} catch (error) {
				if (isStale()) return;
				silentAutoLoadRef.current = false;
				setBridgeStatus(`自动恢复失败：${error instanceof Error ? error.message : String(error)}`);
			}
		},
		[sendHostMessage, armBridgeTimeout],
	);

	const postBridgeContext = useCallback(
		(silent = false) => {
			const ok = sendHostMessage({
				protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
				type: "sync_context",
				payload: {
					worldId: overview?.worldId ?? "",
					worldTitle: overview?.worldTitle ?? "",
					currentEra: overview?.currentEra ?? "",
					...(effectiveWorkspaceKey ? { workspaceKey: effectiveWorkspaceKey } : {}),
				},
			});
			if (ok && !silent) {
				setBridgeStatus(`已发送上下文（${overview?.currentEra ?? "当前"}）`);
			}
		},
		[sendHostMessage, overview?.worldId, overview?.worldTitle, overview?.currentEra, effectiveWorkspaceKey],
	);

	// 已握手状态下，世界 ID / 纪年变化时自动重新同步上下文
	useEffect(() => {
		if (mapMode !== "pixi-sandbox" || !bridgeReady) return;
		postBridgeContext(true);
	}, [mapMode, bridgeReady, postBridgeContext]);

	const handleIframeLoad = useCallback(() => {
		if (!bridgeReadyRef.current) {
			setBridgeStatus("已载入页面，等待沙盘握手…");
		}
		sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "ping",
			requestId: `ping-${Date.now()}`,
		});
		postBridgeContext(true);
	}, [sendHostMessage, postBridgeContext]);

	const handleLoadSnapshotToSandbox = async () => {
		if (!cwd || !selectedSandboxSnapshot || bridgeBusy) return;
		await dispatchLoadSnapshotByPath(cwd, selectedSandboxSnapshot);
	};

	const handleExportSandboxToWorkspace = () => {
		if (!cwd || bridgeBusy) return;
		pendingExportRef.current = true;
		setBridgeBusy(true);
		const ok = sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "request_export_project",
			requestId: `export-${Date.now()}`,
		});
		if (!ok) {
			pendingExportRef.current = false;
			setBridgeBusy(false);
			pushExtensionToast("warning", "沙盘尚未连接", "司命");
			return;
		}
		setBridgeStatus("正在从沙盘导出工程…");
		armBridgeTimeout("导出工程超时，请确认沙盘已更新至支持桥接的版本");
	};

	const handleResetSandbox = () => {
		if (bridgeBusy) return;
		autoRestoreSeqRef.current += 1;
		autoRestoredKeyRef.current = restoreKey;
		pendingSnapshotLoadRef.current = null;
		pendingImageTheaterRef.current = null;
		const requestId = `reset-${Date.now()}`;
		pendingResetRef.current = requestId;
		setBridgeBusy(true);
		const ok = sendHostMessage({
			protocol: WENYOU_MAP_BRIDGE_PROTOCOL,
			type: "reset_sandbox",
			requestId,
		});
		if (!ok) {
			pendingResetRef.current = null;
			setBridgeBusy(false);
			pushExtensionToast("warning", "沙盘尚未连接", "司命");
			return;
		}
		setBridgeStatus("正在清空沙盘…");
		armBridgeTimeout("清空沙盘超时，请稍后重试");
	};

	const handleEditImageInSandbox = () => {
		if (!localWorkspace || !leftMap || !leftSrc) return;
		autoRestoreSeqRef.current += 1;
		pendingImageTheaterRef.current = {
			targetCwd: cwd,
			name: leftMap.name,
			imageUrl: leftSrc,
			imageRelPath: leftMap.relPath,
			gridPreset: "standard",
		};
		ensureSandboxUrlReady();
		setMapMode("pixi-sandbox");
	};
	const trouble = /失败|错误|超时/.test(bridgeStatus);
	const connect = (url: string) => {
		const valid = sanitizePixiSandboxUrl(url.trim());
		setPixiUrl(url.trim());
		if (!valid) return;
		setPixiDraftUrl(valid);
		setPixiNonce((n) => n + 1);
		if (valid === sanitizedPixiUrl && isHttpSandboxUrl(valid)) void probeSandboxTargets(valid);
	};

	return {
		events: {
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
		},
		controls: {
			setPixiUrl,
			pixiDraftUrl,
			setPixiDraftUrl,
			pixiNonce,
			setPixiNonce,
			probeMap,
			probing,
			bridgeReady,
			bridgeStatus,
			selectionHint,
			bridgeBusy,
			blankSession,
			mountedRef,
			cwdRef,
			worldGenRef,
			iframeRef,
			sandboxSessionKeyRef,
			sanitizedPixiUrl,
			isBuiltinSandbox,
			probeSandboxTargets,
			canMountIframe,
			effectiveIframeSrc,
			openSnapshotInSandbox,
			dispatchCreateImageTheater,
			postBridgeContext,
			handleIframeLoad,
			handleLoadSnapshotToSandbox,
			handleExportSandboxToWorkspace,
			handleResetSandbox,
			handleEditImageInSandbox,
			trouble,
			connect,
		},
	};
}

export type SandboxEvents = ReturnType<typeof useAtlasSandbox>["events"];
