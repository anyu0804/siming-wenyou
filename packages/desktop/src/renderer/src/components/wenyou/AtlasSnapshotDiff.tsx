import type { MapSnapshotDiffResult, MapSnapshotSummary, WenyouWorkspaceOverview } from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { Select } from "../ui/Select";

export function isSandboxLoadableSnapshot(item: MapSnapshotSummary): boolean {
	return !item.intentionallyEmpty && (item.format === "wenyou-project" || item.format === "fmg-map");
}

function formatSigned(n: number): string {
	return n > 0 ? `+${n}` : String(n);
}

export function useAtlasSnapshots(cwd: string | null, overview: WenyouWorkspaceOverview | null) {
	// 结构化快照与差分状态
	const [snapshots, setSnapshots] = useState<MapSnapshotSummary[]>([]);
	const [diffFromPath, setDiffFromPath] = useState<string>("");
	const [diffToPath, setDiffToPath] = useState<string>("");
	const [diffResult, setDiffResult] = useState<MapSnapshotDiffResult | null>(null);
	const [diffExpanded, setDiffExpanded] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [selectedSandboxSnapshot, setSelectedSandboxSnapshot] = useState<string>("");
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;
	const snapshotsSeqRef = useRef(0);
	useEffect(() => {
		if (cwd !== cwdRef.current) return;
		snapshotsSeqRef.current += 1;
		setSnapshots([]);
		setDiffFromPath("");
		setDiffToPath("");
		setDiffResult(null);
		setDiffError(null);
		setSelectedSandboxSnapshot("");
	}, [cwd]);
	const reloadSnapshots = useCallback(async () => {
		const targetCwd = cwd;
		const seq = ++snapshotsSeqRef.current;
		if (!targetCwd) {
			setSnapshots([]);
			return;
		}
		try {
			const list = (await getExecutionApi(targetCwd).wenyouListMapSnapshots({ cwd: targetCwd })).filter(
				(s) => !s.intentionallyEmpty,
			);
			if (seq !== snapshotsSeqRef.current || cwdRef.current !== targetCwd) return;
			setSnapshots(list);
			setDiffFromPath((prev) =>
				prev && list.some((s) => s.relPath === prev)
					? prev
					: (list[list.length - 2]?.relPath ?? list[0]?.relPath ?? ""),
			);
			setDiffToPath((prev) =>
				prev && list.some((s) => s.relPath === prev)
					? prev
					: (list[list.length - 1]?.relPath ?? list[0]?.relPath ?? ""),
			);
			const loadableList = list.filter(isSandboxLoadableSnapshot);
			setSelectedSandboxSnapshot((prev) =>
				prev && loadableList.some((s) => s.relPath === prev)
					? prev
					: (loadableList[loadableList.length - 1]?.relPath ?? ""),
			);
		} catch {
			if (seq !== snapshotsSeqRef.current || cwdRef.current !== targetCwd) return;
			setSnapshots([]);
		}
	}, [cwd]);

	// A new overview can include disk changes even if the selected world is unchanged.
	// biome-ignore lint/correctness/useExhaustiveDependencies: overview refresh invalidates the separate snapshot index
	useEffect(() => {
		void reloadSnapshots();
	}, [reloadSnapshots, overview]);

	useEffect(() => {
		if (!cwd || snapshots.length < 2 || !diffFromPath || !diffToPath || diffFromPath === diffToPath) {
			setDiffResult(null);
			setDiffError(null);
			return;
		}
		let cancelled = false;
		setDiffError(null);
		void getExecutionApi(cwd)
			.wenyouDiffMaps({ cwd, fromRelPath: diffFromPath, toRelPath: diffToPath })
			.then((res) => {
				if (!cancelled) setDiffResult(res);
			})
			.catch((err) => {
				if (!cancelled) {
					setDiffResult(null);
					setDiffError(err instanceof Error ? err.message : String(err));
				}
			});
		return () => {
			cancelled = true;
		};
	}, [cwd, snapshots.length, diffFromPath, diffToPath]);

	const loadableSnapshots = useMemo(() => snapshots.filter(isSandboxLoadableSnapshot), [snapshots]);
	const diffOptions = snapshots.map((item) => ({ value: item.relPath, label: item.name }));
	return {
		snapshots,
		loadableSnapshots,
		selectedSandboxSnapshot,
		setSelectedSandboxSnapshot,
		reloadSnapshots,
		diff: {
			diffFromPath,
			setDiffFromPath,
			diffToPath,
			setDiffToPath,
			diffResult,
			diffExpanded,
			setDiffExpanded,
			diffError,
			diffOptions,
		},
	};
}

export function AtlasSnapshotDiff({
	diff,
	actionClass,
}: {
	diff: ReturnType<typeof useAtlasSnapshots>["diff"];
	actionClass: string;
}) {
	const {
		diffFromPath,
		setDiffFromPath,
		diffToPath,
		setDiffToPath,
		diffResult,
		diffExpanded,
		setDiffExpanded,
		diffError,
		diffOptions,
	} = diff;
	return (
		<>
			<div className="fade-rule" />
			<button
				type="button"
				className={actionClass}
				aria-expanded={diffExpanded}
				onClick={() => setDiffExpanded(!diffExpanded)}
			>
				{diffExpanded ? "收起差分" : "对比两期快照"}
			</button>
			{diffExpanded && (
				<div className="grid gap-2 px-2.5 pb-1 text-ui-11 text-ink-2">
					<div className="flex min-w-0 items-center gap-1">
						<Select
							ariaLabel="前期快照"
							className="min-w-0 flex-1"
							value={diffFromPath}
							options={diffOptions}
							onChange={setDiffFromPath}
						/>
						<span aria-hidden className="text-ink-faint">
							→
						</span>
						<Select
							ariaLabel="后期快照"
							className="min-w-0 flex-1"
							value={diffToPath}
							options={diffOptions}
							onChange={setDiffToPath}
						/>
					</div>
					<p>
						{diffResult
							? `领土变动 ${diffResult.changedCellCount} 格 · 易手城池 ${diffResult.transferredBurgs.length} 座 · 兵力净变 ${formatSigned(diffResult.netTotalPersonnel)}`
							: diffError
								? `快照差分失败：${diffError}`
								: "请选择两份不同的快照"}
					</p>
					{diffResult && (
						<>
							{diffResult.stateDeltas.slice(0, 6).map((st) => (
								<div
									key={st.stateId}
									className="flex items-center justify-between gap-2 text-ui-11 text-ink-2"
								>
									<span className="truncate font-medium text-ink">{st.stateName}</span>
									<span className="shrink-0 font-mono text-ink-dim">
										地块 {formatSigned(st.netCells)}（+{st.gainedCells}/-{st.lostCells}）· 兵力{" "}
										{formatSigned(st.netPersonnel)}
									</span>
								</div>
							))}
							{diffResult.transferredBurgs.slice(0, 6).map((b) => (
								<div
									key={`${b.burgId}-${b.toStateId}`}
									className="flex items-center justify-between gap-2 text-ui-11 text-ink-dim"
								>
									<span className="truncate">
										{b.burgName}（{b.sector}
										{b.isCapital ? "·都" : ""}
										{b.isPort ? "·港" : ""}）
									</span>
									<span className="shrink-0">
										{b.fromStateName} → {b.toStateName}
									</span>
								</div>
							))}
						</>
					)}
				</div>
			)}
		</>
	);
}
