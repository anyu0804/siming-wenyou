import { randomUUID } from "node:crypto";
import { type RemoteMutationUnknownError, type SshRuntimeConnection, sshFailureKind } from "@percho/backend";
import {
	type EnvironmentRef,
	isRemoteConnectionBusy,
	type MutationReceipt,
	type RemoteCatalogSnapshot,
	type RemoteConnectionRecord,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type SshPreflight,
	SUBSCRIPTION_TABLE,
	sameEnvironment,
	type UncertainRemoteOperation,
} from "@percho/shared";
import { sendToRenderer } from "./ipc/send";
import { RemoteCatalog } from "./remote-catalog";
import type { RuntimeManifest } from "./remote-runtime-download";
import { taskNotificationObserver } from "./task-notifications";

export const remoteErrorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);
const identityError = (error: unknown) =>
	/identity|saved SSH|catalog|target changed/i.test(remoteErrorMessage(error));
const environmentFor = (
	record: RemoteConnectionRecord,
): Extract<EnvironmentRef, { kind: "ssh" }> | undefined =>
	record.binding
		? { kind: "ssh", connectionId: record.connectionId, environmentId: record.binding.environmentId }
		: undefined;

const maintenanceIdentityKey = (
	identity: Partial<Pick<SshPreflight, "environmentId" | "uid" | "agentDir" | "target">>,
) =>
	JSON.stringify([
		identity.environmentId,
		identity.uid,
		identity.agentDir,
		identity.target?.hostname,
		identity.target?.user,
		identity.target?.port,
	]);

type Installation = {
	token: string;
	recordId: string;
	generation: number;
	probe: SshPreflight;
	manifest: RuntimeManifest;
	archive: string;
};

/** The single desktop connection slot owns the catalog, generation and outstanding work.
 * Only short state transitions are serialized. SSH work can be cancelled while it is in flight. */
export class RemoteConnectionSlot {
	readonly epoch = randomUUID();
	readonly catalog = new RemoteCatalog(this.epoch);
	private loaded?: Promise<void>;
	status: RemoteConnectionStatus = {
		revision: 0,
		state: "disconnected",
		epoch: this.epoch,
		generation: 0,
	};
	generation = 0;
	private mutations: Promise<void> = Promise.resolve();
	installation?: Installation;
	approvedTarget?: { recordId: string; generation: number; target: SshPreflight["target"] };
	private controller?: AbortController;
	private transport?: SshRuntimeConnection;
	private detach?: () => void;
	autoConnect = true;
	retryCount = 0;
	retryTimer?: ReturnType<typeof setTimeout>;
	readonly clientTag = randomUUID();
	authorize: () => Promise<void> = async () => {};
	private readonly uncertain = new Map<string, UncertainRemoteOperation>();
	private operationsTruncated = false;
	closing: Promise<void> = Promise.resolve();
	private readonly pendingWork = new Map<number, Set<Promise<unknown>>>();
	private readonly unconfirmedStops = new Set<string>();

	get connection() {
		return this.transport;
	}

	get signal(): AbortSignal | undefined {
		return this.controller?.signal;
	}

	finishCheck(): void {
		this.controller = undefined;
	}

	jobs(generation?: number) {
		return generation === undefined
			? [...this.pendingWork.values()].flatMap((items) => [...items])
			: [...(this.pendingWork.get(generation) ?? [])];
	}

	trackWork<T>(generation: number, work: Promise<T>): Promise<T> {
		const jobs = this.pendingWork.get(generation) ?? new Set<Promise<unknown>>();
		this.pendingWork.set(generation, jobs);
		jobs.add(work);
		return work.finally(() => {
			jobs.delete(work);
			if (!jobs.size) this.pendingWork.delete(generation);
		});
	}

	async authorizeIntent(signal: AbortSignal): Promise<void> {
		if (signal.aborted) throw new Error("SSH connection cancelled");
		let abort!: () => void;
		const cancelled = new Promise<never>((_resolve, reject) => {
			abort = () => reject(new Error("SSH connection cancelled"));
			signal.addEventListener("abort", abort, { once: true });
		});
		try {
			await Promise.race([this.authorize(), cancelled]);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}

	private maintenanceKey(record: RemoteConnectionRecord): string {
		const b = record.binding;
		return maintenanceIdentityKey({
			environmentId: b?.environmentId,
			uid: b?.uid,
			agentDir: b?.canonicalAgentDir,
			target: b?.target,
		});
	}

	setStopUnconfirmed(record: RemoteConnectionRecord, unconfirmed: boolean): void {
		const key = this.maintenanceKey(record);
		if (unconfirmed) this.unconfirmedStops.add(key);
		else this.unconfirmedStops.delete(key);
	}

	/** A stopped socket alone does not prove that the previous service released the data directory. */
	observeServiceOwner(probe: SshPreflight): boolean {
		const key = maintenanceIdentityKey(probe);
		if (probe.serviceState === "stopped" && probe.ownerReleased === true) this.unconfirmedStops.delete(key);
		return this.unconfirmedStops.has(key);
	}

	serial<T>(action: () => T | Promise<T>): Promise<T> {
		const result = this.mutations.then(action);
		this.mutations = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	publishCatalog(catalog: RemoteCatalogSnapshot): RemoteCatalogSnapshot {
		sendToRenderer(SUBSCRIPTION_TABLE.onRemoteCatalog.channel, catalog);
		return catalog;
	}

	ensure(): Promise<void> {
		this.loaded ??= this.catalog.load().then((catalog) => {
			this.publishCatalog(catalog);
			if (catalog.error) {
				this.update({ state: "error", error: catalog.error, errorKind: "identity" });
				return;
			}
			const record = catalog.records.find((item) => item.connectionId === catalog.lastSuccessfulConnectionId);
			this.update({
				state: "disconnected",
				connectionId: record?.connectionId,
				alias: record?.alias,
				environment: record && environmentFor(record),
			});
		});
		return this.loaded;
	}

	update(patch: Omit<RemoteConnectionStatus, "revision">): RemoteConnectionStatus {
		const record = patch.connectionId
			? this.catalog.snapshot().records.find((r) => r.connectionId === patch.connectionId)
			: undefined;
		this.status = {
			stopUnconfirmed: !!record && this.unconfirmedStops.has(this.maintenanceKey(record)),
			...patch,
			epoch: this.epoch,
			generation: this.generation,
			revision: this.status.revision + 1,
			operations: [...this.uncertain.values()],
			operationsTruncated: this.operationsTruncated,
		};
		sendToRenderer(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, this.status);
		return this.status;
	}

	assert(command: RemoteRecordCommand): RemoteConnectionRecord {
		if (command.epoch !== this.epoch || command.generation !== this.generation)
			throw new Error("SSH connection changed; refresh before trying again");
		return this.catalog.record(command.connectionId);
	}

	assertAvailable(): void {
		if (isRemoteConnectionBusy(this.status) || this.connection)
			throw new Error(
				"A remote connection is already being established or active; cancel or disconnect first",
			);
	}

	attach(connection: SshRuntimeConnection, detach: () => void): void {
		this.detach = detach;
		this.transport = connection;
		this.retryCount = 0;
	}

	retireTransport(): void {
		this.detach?.();
		this.detach = undefined;
		const connection = this.connection;
		this.transport = undefined;
		this.closing = Promise.all([this.closing, connection?.disconnect()]).then(() => {});
	}

	clearTransport(): void {
		if (this.status.environment) taskNotificationObserver.detach(this.status.environment);
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.installation = undefined;
		this.approvedTarget = undefined;
		this.controller?.abort();
		this.controller = undefined;
		this.retireTransport();
	}

	reserve(record: RemoteConnectionRecord, state: "checking" | "connecting"): number {
		this.clearTransport();
		this.generation++;
		this.controller = new AbortController();
		this.update({
			state,
			connectionId: record.connectionId,
			alias: record.alias,
			environment: environmentFor(record),
		});
		return this.generation;
	}

	command(): RemoteRecordCommand {
		if (!this.status.connectionId) throw new Error("No SSH connection selected");
		return { epoch: this.epoch, generation: this.generation, connectionId: this.status.connectionId };
	}

	current(generation: number): boolean {
		return generation === this.generation && !!this.controller && !this.controller.signal.aborted;
	}

	release(): RemoteConnectionStatus {
		this.autoConnect = false;
		this.generation++;
		this.clearTransport();
		return this.update({
			state: "disconnected",
			connectionId: this.status.connectionId,
			alias: this.status.alias,
			environment: this.status.environment,
			stopUnconfirmed: this.status.stopUnconfirmed,
		});
	}

	fail(error: unknown, generation: number): void {
		if (!this.current(generation)) return;
		this.installation = undefined;
		this.update({
			...this.status,
			state: "error",
			phase: undefined,
			installation: undefined,
			targetConfirmation: undefined,
			error: remoteErrorMessage(error),
			errorKind: identityError(error) ? "identity" : sshFailureKind(error),
		});
	}

	track(error: RemoteMutationUnknownError, environment: EnvironmentRef): void {
		const reference = error.operation;
		const id = `${reference.instanceId}:${reference.epoch}:${reference.sequence}`;
		this.uncertain.set(id, { id, environment, operation: reference, createdAt: error.createdAt });
		if (this.uncertain.size > 128) {
			const oldest = this.uncertain.keys().next().value;
			if (oldest) this.uncertain.delete(oldest);
			this.operationsTruncated = true;
		}
		this.update(this.status);
	}

	async checkOperation(id: string): Promise<MutationReceipt> {
		const record = this.uncertain.get(id),
			target = this.connection,
			generation = this.generation;
		if (!record) return { state: "unknown" };
		if (
			!target ||
			this.status.state !== "connected" ||
			!this.status.environment ||
			!sameEnvironment(record.environment, this.status.environment)
		)
			throw new Error("Reconnect to the original environment before checking the remote operation");
		const receipt = await target.queryReceipt(record.operation);
		if (this.uncertain.has(id)) {
			this.uncertain.set(id, { ...record, receipt });
			if (generation === this.generation) this.update(this.status);
		}
		return receipt;
	}

	dismissOperation(id: string): void {
		this.uncertain.delete(id);
		this.update(this.status);
	}
}
