import type { MapSnapshotFormat } from "@percho/shared";

export interface PackedCellLayerV2 {
	readonly encoding: "rle-v1";
	readonly cellCount: number;
	readonly runs: readonly number[];
}

export interface MapInspectOptions {
	theaterId?: string;
	factionQuery?: string;
	maxBurgs?: number;
}

export interface NormalizedState {
	id: number;
	name: string;
	color?: string;
	neighbors?: number[];
	capitalBurgId?: number;
}

export interface NormalizedProvince {
	id: number;
	stateId: number;
}

export interface NormalizedBurg {
	id: number;
	name: string;
	stateId: number;
	cell?: number;
	x: number;
	y: number;
	isCapital: boolean;
	isPort: boolean;
	population: number;
	removed: boolean;
}

export interface NormalizedUnit {
	id: string;
	name: string;
	stateId?: number;
	provinceId?: number;
	side?: string;
	branch?: string;
	echelon?: string;
	personnel: number;
	personnelScope?: "exclusive" | "inclusive";
	parentUnitId?: string;
	status?: string;
	x?: number;
	y?: number;
}

export interface NormalizedTheater {
	mapId: string;
	name: string;
	baseKind?: "fmg" | "image";
	imageAssetPath?: string;
	hexRadius?: number;
	kmPerPixel?: number;
	mapWidthKm?: number;
	width: number;
	height: number;
	heights: number[];
	landCellCount?: number;
	statesByCell: number[];
	cellNeighbors?: number[][];
	states: NormalizedState[];
	provinces: NormalizedProvince[];
	burgs: NormalizedBurg[];
	units: NormalizedUnit[];
	frontlineCount: number;
	arrowCount: number;
	fieldBattleCount: number;
}

export interface NormalizedMapSnapshot {
	format: MapSnapshotFormat;
	version?: number;
	activeMapId?: string;
	theaters: NormalizedTheater[];
}
