import { buildWenyouAssetUrl, type MapAssetItem } from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { pushExtensionToast } from "../../stores/toasts";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { useAtlasSnapshots } from "./AtlasSnapshotDiff";
import { DEFAULT_VIEWPORT, type ViewportTransform, zoomCentered } from "./atlas-viewport";
import { useAtlasSandbox } from "./use-atlas-sandbox";
import { useAtlasSandboxEvents } from "./use-atlas-sandbox-events";
import { formatFileSize, isRemoteCwd, unwrapCwdPath } from "./wenyou-helpers";

function resolveMapUrl(rawCwd: string | null, item: MapAssetItem | null): string | null {
	if (!item) return null;
	if (rawCwd) return buildWenyouAssetUrl(rawCwd, item.relPath, Math.trunc(item.modifiedAt));
	return item.assetUrl;
}

function isStructuredMapPath(relPath: string): boolean {
	return /\.(map|json)$/i.test(relPath);
}

export function useAtlasPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const mapMode = useWenyouCanvasStore((s) => s.mapMode);
	const setMapMode = useWenyouCanvasStore((s) => s.setMapMode);
	const leftMapPath = useWenyouCanvasStore((s) => s.leftMapPath);
	const rightMapPath = useWenyouCanvasStore((s) => s.rightMapPath);
	const setLeftMapPath = useWenyouCanvasStore((s) => s.setLeftMapPath);
	const setRightMapPath = useWenyouCanvasStore((s) => s.setRightMapPath);
	const syncViewport = useWenyouCanvasStore((s) => s.syncViewport);
	const setSyncViewport = useWenyouCanvasStore((s) => s.setSyncViewport);
	const refreshOverview = useWenyouCanvasStore((s) => s.refreshOverview);

	const rawCwd = unwrapCwdPath(cwd);
	const localWorkspace = Boolean(rawCwd) && !isRemoteCwd(cwd);
	const maps = overview?.maps ?? [];

	const leftMap = useMemo(
		() => maps.find((m) => m.relPath === leftMapPath) ?? maps[0] ?? null,
		[maps, leftMapPath],
	);
	const rightMap = useMemo(
		() => maps.find((m) => m.relPath === rightMapPath) ?? maps[1] ?? maps[0] ?? null,
		[maps, rightMapPath],
	);

	const [leftViewport, setLeftViewport] = useState<ViewportTransform>(DEFAULT_VIEWPORT);
	const [rightViewport, setRightViewport] = useState<ViewportTransform>(DEFAULT_VIEWPORT);

	const [toolsOpen, setToolsOpen] = useState(false);
	const [developerOpen, setDeveloperOpen] = useState(false);
	const [fillSingle, setFillSingle] = useState(false);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const moreRef = useRef<HTMLButtonElement>(null);

	const viewKey = JSON.stringify([cwd, mapMode, leftMap?.relPath, rightMap?.relPath]);
	const previousView = useRef(viewKey);
	useEffect(() => {
		if (previousView.current === viewKey) return;
		previousView.current = viewKey;
		setToolsOpen(false);
		setLeftViewport(DEFAULT_VIEWPORT);
		setRightViewport(DEFAULT_VIEWPORT);
	}, [viewKey]);

	useEffect(() => {
		if (!toolsOpen) {
			setDeveloperOpen(false);
			return;
		}
		const close = () => setToolsOpen(false);
		const outside = (event: PointerEvent) => {
			if (
				event.target instanceof Element &&
				!toolbarRef.current?.contains(event.target) &&
				!event.target.closest('[role="listbox"]')
			)
				close();
		};
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			close();
			moreRef.current?.focus();
		};
		window.addEventListener("pointerdown", outside, true);
		window.addEventListener("blur", close);
		window.addEventListener("keydown", handleEscape);
		return () => {
			window.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("blur", close);
			window.removeEventListener("keydown", handleEscape);
		};
	}, [toolsOpen]);

	const [importingFile, setImportingFile] = useState(false);
	const [deletingAsset, setDeletingAsset] = useState(false);

	const [failedPreview, setFailedPreview] = useState<string | null>(null);
	const [fillPreview, setFillPreview] = useState(false);
	const autoSwitchedSandboxWorldsRef = useRef<Set<string>>(new Set());
	const leftSrc = resolveMapUrl(rawCwd, leftMap);
	const rightSrc = resolveMapUrl(rawCwd, rightMap);

	const {
		snapshots,
		loadableSnapshots,
		selectedSandboxSnapshot,
		setSelectedSandboxSnapshot,
		reloadSnapshots,
		diff,
	} = useAtlasSnapshots(cwd, overview);
	const { events, controls: bridge } = useAtlasSandbox({
		cwd,
		overview,
		mapMode,
		setMapMode,
		rawCwd,
		localWorkspace,
		selectedSandboxSnapshot,
		setSelectedSandboxSnapshot,
		leftMap,
		leftSrc,
	});
	const {
		mountedRef,
		cwdRef,
		worldGenRef,
		openSnapshotInSandbox,
		isBuiltinSandbox,
		bridgeReady,
		blankSession,
		sandboxSessionKeyRef,
	} = bridge;
	useAtlasSandboxEvents(events);
	const handleLeftViewport = useCallback(
		(next: ViewportTransform) => {
			setLeftViewport(next);
			if (syncViewport) setRightViewport(next);
		},
		[syncViewport],
	);

	const handleRightViewport = useCallback(
		(next: ViewportTransform) => {
			setRightViewport(next);
			if (syncViewport) setLeftViewport(next);
		},
		[syncViewport],
	);

	const adjustZoom = (deltaFactor: number) => {
		const next = zoomCentered(leftViewport, deltaFactor);
		setLeftViewport(next);
		if (syncViewport) setRightViewport(next);
	};

	const resetViewport = () => {
		setLeftViewport(DEFAULT_VIEWPORT);
		setRightViewport(DEFAULT_VIEWPORT);
	};

	const swapMaps = () => {
		const l = leftMap?.relPath ?? null;
		const r = rightMap?.relPath ?? null;
		setLeftMapPath(r);
		setRightMapPath(l);
	};

	const handleRevealMapFile = useCallback(
		async (relPath: string | null | undefined) => {
			if (!rawCwd || !localWorkspace || !relPath) return;
			try {
				await getPi().wenyouRevealFile({ cwd: rawCwd, relPath });
			} catch (error) {
				pushExtensionToast(
					"error",
					`定位地图文件失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			}
		},
		[rawCwd, localWorkspace],
	);

	const handleTrashMapAsset = useCallback(
		async (relPath: string | null | undefined, kind: "map" | "snapshot") => {
			if (!rawCwd || !localWorkspace || !relPath || deletingAsset) return;
			const requestCwd = cwd;
			const requestRawCwd = rawCwd;
			const requestWorldGen = worldGenRef.current;
			setDeletingAsset(true);
			try {
				const res = await getPi().wenyouTrashMapAssetDialog({ cwd: requestRawCwd, relPath });
				if (!mountedRef.current || !res?.trashed) return;
				// 回收站操作属于原工作区；返回时用户可能已经切换世界或选了另一张图。
				if (cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) return;
				if (kind === "map") {
					const current = useWenyouCanvasStore.getState();
					const currentMaps = current.overview?.maps ?? [];
					const currentLeft = currentMaps.find((m) => m.relPath === current.leftMapPath) ?? currentMaps[0];
					const currentRight =
						currentMaps.find((m) => m.relPath === current.rightMapPath) ?? currentMaps[1] ?? currentMaps[0];
					const remaining = currentMaps.filter((m) => m.relPath !== relPath);
					const fallbackPath = remaining[0]?.relPath ?? null;
					if (current.leftMapPath === relPath || currentLeft?.relPath === relPath) {
						setLeftMapPath(fallbackPath);
					}
					if (current.rightMapPath === relPath || currentRight?.relPath === relPath) {
						setRightMapPath(remaining[1]?.relPath ?? fallbackPath);
					}
					pushExtensionToast("info", "已将地图移入回收站", "司命");
				} else {
					setSelectedSandboxSnapshot((selected) => (selected === relPath ? "" : selected));
					pushExtensionToast("info", "已将快照移入回收站", "司命");
				}
				await refreshOverview(requestCwd, { silent: true });
				if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
					return;
				}
				await reloadSnapshots();
			} catch (error) {
				if (!mountedRef.current) return;
				pushExtensionToast(
					"error",
					`删除文件失败：${error instanceof Error ? error.message : String(error)}`,
					"司命",
				);
			} finally {
				if (mountedRef.current) setDeletingAsset(false);
			}
		},
		[
			rawCwd,
			localWorkspace,
			deletingAsset,
			cwd,
			setLeftMapPath,
			setRightMapPath,
			refreshOverview,
			reloadSnapshots,
			mountedRef,
			cwdRef,
			worldGenRef,
			setSelectedSandboxSnapshot,
		],
	);

	const handleImportMapFile = async () => {
		if (!rawCwd || !localWorkspace || importingFile) return;
		const requestCwd = cwd;
		const requestRawCwd = rawCwd;
		const requestWorldGen = worldGenRef.current;
		setImportingFile(true);
		try {
			const imported = await getPi().wenyouImportMapFileDialog({ cwd: requestRawCwd });
			if (!mountedRef.current || !imported) return;
			pushExtensionToast("info", `已导入至 ${imported.relPath}`, "司命");
			if (cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) return;
			await refreshOverview(requestCwd, { silent: true });
			if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
				return;
			}
			await reloadSnapshots();
			if (!mountedRef.current || cwdRef.current !== requestCwd || worldGenRef.current !== requestWorldGen) {
				return;
			}
			if (isStructuredMapPath(imported.relPath)) {
				openSnapshotInSandbox(imported.relPath);
			} else {
				setLeftMapPath(imported.relPath);
			}
		} catch (error) {
			if (!mountedRef.current) return;
			pushExtensionToast(
				"error",
				`导入地图失败：${error instanceof Error ? error.message : String(error)}`,
				"司命",
			);
		} finally {
			if (mountedRef.current) setImportingFile(false);
		}
	};

	// 当某世界仅有结构化 .map/.json 沙盘地图而无静态图片时，首次进入自动切到动态沙盘
	useEffect(() => {
		if (!cwd || overview === null) return;
		if (maps.length === 0 && loadableSnapshots.length > 0 && !autoSwitchedSandboxWorldsRef.current.has(cwd)) {
			autoSwitchedSandboxWorldsRef.current.add(cwd);
			if (mapMode !== "pixi-sandbox") {
				setMapMode("pixi-sandbox");
			}
		}
	}, [cwd, overview, maps.length, loadableSnapshots.length, mapMode, setMapMode]);

	const sandbox = mapMode === "pixi-sandbox";
	const preview =
		sandbox &&
		isBuiltinSandbox &&
		localWorkspace &&
		bridgeReady &&
		blankSession === sandboxSessionKeyRef.current &&
		loadableSnapshots.length === 0 &&
		leftMap &&
		leftSrc
			? { map: leftMap, src: leftSrc }
			: null;
	const canCreate =
		preview && /\.(png|jpe?g|webp|svg|gif|bmp)$/i.test(preview.map.relPath) && failedPreview !== preview.src;
	const imageOptions = maps.map((map) => ({
		value: map.relPath,
		label: map.name + (map.yearLabel ? ` (${map.yearLabel})` : ""),
		description: formatFileSize(map.sizeBytes),
	}));
	const snapshotOptions = loadableSnapshots.map((item) => ({
		value: item.relPath,
		label: `${item.name} (${item.format === "fmg-map" ? ".map" : ".json"})`,
		description: formatFileSize(item.sizeBytes),
	}));
	const groupedOptions = [
		...(imageOptions.length && snapshotOptions.length
			? [{ value: "heading-images", label: "静态地图", disabled: true }]
			: []),
		...imageOptions.map((item) => ({ ...item, value: `map:${item.value}` })),
		...(snapshotOptions.length ? [{ value: "heading-maps", label: "沙盘地图", disabled: true }] : []),
		...snapshotOptions.map((item) => ({ ...item, value: `snapshot:${item.value}` })),
	];
	const changeAsset = (value: string) => {
		if (value.startsWith("snapshot:")) {
			const path = value.slice("snapshot:".length);
			if (sandbox) setSelectedSandboxSnapshot(path);
			else openSnapshotInSandbox(path);
		} else if (value.startsWith("map:")) {
			setLeftMapPath(value.slice("map:".length));
			if (sandbox) setMapMode("single");
		}
	};

	return {
		bridge,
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
		maps,
		leftMap,
		rightMap,
		leftViewport,
		rightViewport,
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
		failedPreview,
		setFailedPreview,
		fillPreview,
		setFillPreview,
		leftSrc,
		rightSrc,
		handleLeftViewport,
		handleRightViewport,
		adjustZoom,
		resetViewport,
		swapMaps,
		handleRevealMapFile,
		handleTrashMapAsset,
		handleImportMapFile,
		sandbox,
		preview,
		canCreate,
		imageOptions,
		groupedOptions,
		changeAsset,
	};
}
export type AtlasPanel = ReturnType<typeof useAtlasPanel>;
