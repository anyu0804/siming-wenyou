import type { WENYOU_MAP_BRIDGE_PROTOCOL } from "./protocols";

export interface SandboxProbeResult {
	url: string;
	reachable: boolean;
	statusCode?: number;
	latencyMs: number;
	title?: string;
	error?: string;
}

export type WenyouBridgeHostMessage =
	| { protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL; type: "ping"; requestId?: string; bridgeToken?: string }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "sync_context";
			bridgeToken?: string;
			payload: {
				worldId: string;
				worldTitle: string;
				currentEra: string;
				viewer?: string;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "load_project";
			requestId?: string;
			bridgeToken?: string;
			payload: {
				fileName: string;
				projectJson: string;
				forceOverwrite?: boolean;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "request_export_project";
			requestId?: string;
			bridgeToken?: string;
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "reset_sandbox";
			requestId?: string;
			bridgeToken?: string;
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "create_image_theater";
			requestId?: string;
			bridgeToken?: string;
			payload: {
				name: string;
				imageUrl: string;
				imageRelPath?: string;
				gridPreset?: "coarse" | "standard" | "fine";
				mapWidthKm?: number;
			};
	  };

export type WenyouBridgeSandboxMessage =
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "ready" | "pong";
			requestId?: string;
			payload: {
				version: string;
				activeMapId: string | null;
				mapName: string | null;
				theaterCount: number;
				intentionallyEmpty?: true;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "context_acked";
			payload: {
				worldId: string;
				currentEra: string;
				activeMapId: string | null;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "project_loaded";
			requestId?: string;
			payload: {
				ok: boolean;
				activeMapId?: string | null;
				mapName?: string | null;
				theaterCount?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "project_exported";
			requestId?: string;
			payload: {
				ok: boolean;
				projectJson?: string;
				activeMapId?: string | null;
				mapName?: string | null;
				theaterCount?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "image_theater_created";
			requestId?: string;
			payload: {
				ok: boolean;
				activeMapId?: string | null;
				mapName?: string | null;
				cellCount?: number;
				kmPerPixel?: number;
				workspaceKey?: string;
				error?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "autosave_project";
			payload: {
				projectJson: string;
				activeMapId: string;
				mapName: string;
				theaterCount: number;
				workspaceKey?: string;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "selection_changed";
			payload: {
				kind: "burg" | "unit";
				id: number | string;
				name: string;
				stateName?: string;
				personnel?: number;
				x?: number;
				y?: number;
			};
	  }
	| {
			protocol: typeof WENYOU_MAP_BRIDGE_PROTOCOL;
			type: "focus_source";
			payload: {
				sourceId: string;
				highlightQuote?: string;
			};
	  };
