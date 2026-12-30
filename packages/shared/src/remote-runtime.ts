import type { EnvironmentMethod } from "./ipc";
import { CHANNEL_TABLE, SUBSCRIPTION_TABLE } from "./ipc-channels";
import type { MutationReference, RemoteConnectionStatus, RuntimeInfo } from "./remote-types";

export type * from "./remote-types";

/** Control messages only. Business method identities and payloads remain in ipc-channels.ts. */
export const REMOTE_PROTOCOL_VERSION = 3;
export const REMOTE_OUTCOME_UNKNOWN = "[PERCHO_REMOTE_OUTCOME_UNKNOWN]";
export const EXECUTION_EVENT_CONTRACT_VERSION = 8;
export const OPTIONAL_EXECUTION_METHODS = [
	"getSessionNavigation",
	"setWenyouWeightMode",
	"wenyouGetLocalStats",
	"wenyouPreviewDigest",
	"wenyouBuildBootstrapDigest",
	"wenyouGlobalSearch",
] as const;
export function executionContract() {
	return {
		eventContract: EXECUTION_EVENT_CONTRACT_VERSION,
		methods: Object.entries(CHANNEL_TABLE)
			.filter(([, definition]) => definition.scope === "environment")
			.map(([method]) => method),
		subscriptions: Object.entries(SUBSCRIPTION_TABLE)
			.filter(([, definition]) => definition.scope === "environment")
			.map(([method]) => method),
	};
}

export type RuntimeRequest =
	| { type: "inspect"; id: string }
	| { type: "attach"; id: string; protocol: number; clientTag: string }
	| {
			type: "invoke";
			id: string;
			instanceId: string;
			epoch: number;
			method: EnvironmentMethod;
			args?: unknown;
			mutationSeq?: number;
	  }
	| { type: "receipt"; id: string; instanceId: string; epoch: number; operation: MutationReference }
	| { type: "pong"; instanceId: string; epoch: number; nonce: string }
	| { type: "stop"; id: string; instanceId: string; epoch: number };
export type RuntimeFrame =
	| { type: "result"; id: string; result?: unknown; error?: string; code?: string }
	| { type: "event"; method: string; payload: unknown }
	| { type: "ping"; nonce: string; instanceId: string; epoch: number };
export interface RuntimeAttachment {
	info: RuntimeInfo;
	epoch: number;
}

/** A pending confirmation reserves the same slot as a running transport operation. */
export function isRemoteConnectionBusy(status: RemoteConnectionStatus): boolean {
	return (
		["checking", "connecting", "reconnecting", "stopping"].includes(status.state) ||
		!!status.installation ||
		!!status.targetConfirmation ||
		!!status.phase
	);
}
