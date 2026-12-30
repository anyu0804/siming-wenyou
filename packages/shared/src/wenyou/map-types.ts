export interface MapAssetItem {
	id: string;
	name: string;
	relPath: string;
	assetUrl: string;
	ext: string;
	yearLabel?: string;
	theater?: string;
	sizeBytes: number;
	modifiedAt: number;
}

export type CardinalSector = "中枢" | "正北" | "东北" | "正东" | "东南" | "正南" | "西南" | "正西" | "西北";

export type MapSnapshotFormat = "wenyou-project" | "fmg-map";

export interface MapTheaterBrief {
	mapId: string;
	name: string;
	stateCount: number;
	burgCount: number;
	unitCount: number;
}

export interface MapSnapshotSummary {
	id: string;
	name: string;
	relPath: string;
	format: MapSnapshotFormat;
	intentionallyEmpty?: true;
	version?: number;
	yearLabel?: string;
	theaters: MapTheaterBrief[];
	sizeBytes: number;
	modifiedAt: number;
}

export interface MapStateSummary {
	stateId: number;
	name: string;
	color?: string;
	cellCount: number;
	burgCount: number;
	capitalName?: string;
	totalPopulation: number;
	totalPersonnel: number;
	unitCount: number;
	sector?: CardinalSector;
	neighborStateNames: string[];
}

export interface MapBurgSummary {
	burgId: number;
	name: string;
	stateId: number;
	stateName: string;
	isCapital: boolean;
	isPort: boolean;
	population: number;
	x: number;
	y: number;
	normX: number;
	normY: number;
	sector: CardinalSector;
}

export interface MapUnitSummary {
	unitId: string;
	name: string;
	side?: string;
	branch?: string;
	echelon?: string;
	personnel: number;
	status?: string;
	x?: number;
	y?: number;
	sector?: CardinalSector;
	nearestBurgName?: string;
	nearestBurgDistanceKm?: number;
}

export interface MapDistancePairKm {
	from: string;
	to: string;
	distanceKm: number;
}

export interface MapInspectResult {
	relPath: string;
	format: MapSnapshotFormat;
	baseKind?: "fmg" | "image";
	imageAssetPath?: string;
	kmPerPixel?: number;
	mapWidthKm?: number;
	theaterId: string;
	theaterName: string;
	availableTheaters: Array<{ mapId: string; name: string }>;
	width: number;
	height: number;
	totalLandCells: number;
	states: MapStateSummary[];
	burgs: MapBurgSummary[];
	units: MapUnitSummary[];
	keyDistancesKm?: MapDistancePairKm[];
	frontlineCount: number;
	arrowCount: number;
	fieldBattleCount: number;
}

export interface MapStateDeltaItem {
	stateId: number;
	stateName: string;
	beforeCells: number;
	afterCells: number;
	netCells: number;
	gainedCells: number;
	lostCells: number;
	beforePersonnel: number;
	afterPersonnel: number;
	netPersonnel: number;
}

export interface MapTransferredBurg {
	burgId: number;
	burgName: string;
	isCapital: boolean;
	isPort: boolean;
	fromStateId: number;
	fromStateName: string;
	toStateId: number;
	toStateName: string;
	sector: CardinalSector;
}

export interface MapSnapshotDiffResult {
	fromRelPath: string;
	toRelPath: string;
	theaterId: string;
	theaterName: string;
	changedCellCount: number;
	stateDeltas: MapStateDeltaItem[];
	transferredBurgs: MapTransferredBurg[];
	addedBurgs: string[];
	removedBurgs: string[];
	beforeTotalPersonnel: number;
	afterTotalPersonnel: number;
	netTotalPersonnel: number;
	frontlineDelta: number;
	summaryText: string;
}
