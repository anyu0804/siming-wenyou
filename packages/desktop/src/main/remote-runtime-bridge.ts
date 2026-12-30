import { RemoteMutationUnknownError, type SshRuntimeConnection } from "@percho/backend";
import {
	type EnvironmentRef,
	type LoadedSessionSummary,
	type RemoteConnectionRecord,
	type SessionEventEnvelope,
	type SshPreflight,
	SUBSCRIPTION_TABLE,
	type SubscriptionPayload,
} from "@percho/shared";
import { environmentRouter } from "./environment-router";
import { sendToRenderer } from "./ipc/send";
import type { RemoteConnectionSlot } from "./remote-connection-slot";
import { observeTaskNotification, taskNotificationObserver } from "./task-notifications";

/** Events and invocations belong to the handshake that created them. The route becomes
 * executable only after the identity is validated and the catalog write succeeds. */
export function createRuntimeBridge(slot: RemoteConnectionSlot, generation: number, onLost: () => void) {
	let environment: EnvironmentRef | undefined;
	let connection: SshRuntimeConnection | undefined;
	let closed = false;

	function onEvent(method: string, payload: unknown) {
		if (!environment || !slot.current(generation) || slot.status.state !== "connected") return;
		if (method === "onEvent") {
			const source = environment,
				target = connection;
			observeTaskNotification(source, payload as SessionEventEnvelope, async () => {
				if (!slot.current(generation)) return undefined;
				const summaries = (await target?.invoke("getLoadedSessions", undefined)) as
					| LoadedSessionSummary[]
					| undefined;
				if (!slot.current(generation)) return undefined;
				return summaries?.find((item) => item.meta.sessionId === (payload as SessionEventEnvelope).sessionId)
					?.meta;
			});
		}
		const definition = SUBSCRIPTION_TABLE[method as keyof typeof SUBSCRIPTION_TABLE];
		if (definition?.scope === "environment")
			sendToRenderer(
				definition.channel,
				payload as SubscriptionPayload<typeof definition.channel>,
				environment,
				{ epoch: slot.epoch, generation },
			);
	}

	function onClose() {
		closed = true;
		if (generation !== slot.generation || !slot.connection || slot.status.state === "stopping") return;
		slot.retireTransport();
		if (environment) taskNotificationObserver.detach(environment);
		slot.update({
			...slot.status,
			state: "error",
			error: "SSH connection closed",
			errorKind: "network",
		});
		onLost();
	}

	function bind(record: RemoteConnectionRecord, probe: SshPreflight, target: SshRuntimeConnection) {
		connection = target;
		const info = connection.info;
		if (
			info.uid !== probe.uid ||
			info.canonicalAgentDir !== probe.agentDir ||
			(probe.environmentId && info.environmentId !== probe.environmentId) ||
			(record.binding &&
				(record.binding.environmentId !== info.environmentId ||
					record.binding.uid !== info.uid ||
					record.binding.canonicalAgentDir !== info.canonicalAgentDir))
		)
			throw new Error("Remote identity changed; existing projects cannot be rebound automatically");
		return slot.serial(async () => {
			if (!slot.current(generation) || closed) throw new Error("Remote connection cancelled");
			const catalog = await slot.catalog.bind(record.connectionId, {
				environmentId: info.environmentId,
				uid: info.uid,
				canonicalAgentDir: info.canonicalAgentDir,
				node: probe.node,
				releaseId: info.releaseId,
				target: probe.target,
			});
			slot.publishCatalog(catalog);
			const committed = catalog.records.find((item) => item.connectionId === record.connectionId);
			if (committed && probe.serviceState === "stopped" && probe.ownerReleased === true)
				slot.setStopUnconfirmed(committed, false);
			if (!slot.current(generation) || closed) throw new Error("Remote connection cancelled");
			environment = { kind: "ssh", connectionId: record.connectionId, environmentId: info.environmentId };
			const detach = environmentRouter.attach(environment, {
				invoke: async (method, args) => {
					if (!slot.current(generation)) throw new Error("Remote connection changed");
					try {
						const result = await target.invoke(method, args);
						if (!slot.current(generation)) throw new Error("Remote connection changed");
						if (environment && method === "deleteSession")
							taskNotificationObserver.delete(environment, (args as { sessionId: string }).sessionId);
						if (environment && method === "closeSession" && (result as { closed: boolean }).closed)
							taskNotificationObserver.unload(environment, (args as { sessionId: string }).sessionId);
						return result;
					} catch (error) {
						if (error instanceof RemoteMutationUnknownError && environment) slot.track(error, environment);
						throw error;
					}
				},
			});
			slot.attach(target, detach);
			slot.update({
				state: "connected",
				connectionId: record.connectionId,
				alias: record.alias,
				environment,
				instanceId: info.instanceId,
				preflight: probe,
			});
		});
	}
	return { onEvent, onClose, bind };
}
