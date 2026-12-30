import { preflightSsh, remoteAuthGuide, SshRuntimeConnection } from "@percho/backend";
import {
	type EnvironmentRef,
	isRemoteConnectionBusy,
	type MutationReceipt,
	type RemoteAddCommand,
	type RemoteCatalogSnapshot,
	type RemoteConnectionRecord,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type RemoteRemoveCommand,
	type RemoteSwitchCommand,
	type RemoteTokenCommand,
	type SshPreflight,
} from "@percho/shared";
import { RemoteConnectionSlot, remoteErrorMessage } from "./remote-connection-slot";
import { createRuntimeBridge } from "./remote-runtime-bridge";
import {
	checkRemote,
	confirmRemoteTarget,
	inspectRemote,
	installConfirmed,
	prepareInstallation,
	runtimeDistribution,
} from "./remote-ssh-setup";

/** One desktop-owned intent. Network work is cancellable; only short catalog commits are serialized. */
export class RemoteConnectionManager {
	private readonly slot = new RemoteConnectionSlot();

	constructor(private readonly distribution = runtimeDistribution()) {}

	async getStatus(): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		return slot.status;
	}

	async getCatalog(): Promise<RemoteCatalogSnapshot> {
		const { slot } = this;
		await slot.ensure();
		if (!slot.catalog.snapshot().error) return slot.catalog.snapshot();
		return slot.serial(async () => {
			const snapshot = await slot.catalog.load();
			slot.publishCatalog(snapshot);
			if (!snapshot.error) slot.update({ state: "disconnected" });
			return snapshot;
		});
	}

	async add(command: RemoteAddCommand): Promise<{ connectionId: string; catalog: RemoteCatalogSnapshot }> {
		const { slot } = this;
		await slot.ensure();
		return slot.serial(async () => {
			if (command.epoch !== slot.epoch || command.generation !== slot.generation)
				throw new Error("SSH connection changed; refresh before adding");
			if (isRemoteConnectionBusy(slot.status))
				throw new Error("Finish or cancel the current SSH operation first");
			const result = await slot.catalog.add(command.alias, command.catalogRevision);
			slot.publishCatalog(result.catalog);
			return result;
		});
	}

	async resetCatalog(command: { epoch: string; token: string }): Promise<RemoteCatalogSnapshot> {
		const { slot } = this;
		await slot.ensure();
		return slot.serial(async () => {
			if (command.epoch !== slot.epoch || isRemoteConnectionBusy(slot.status) || slot.connection)
				throw new Error("SSH reset confirmation expired");
			const catalog = await slot.catalog.reset(command.token);
			slot.generation++;
			slot.update({ state: "disconnected" });
			return slot.publishCatalog(catalog);
		});
	}

	async forget(command: RemoteRemoveCommand): Promise<RemoteCatalogSnapshot> {
		const { slot } = this;
		await slot.ensure();
		return slot.serial(async () => {
			const record = slot.assert(command);
			if (record.revision !== command.recordRevision) throw new Error("SSH removal confirmation expired");
			if (slot.status.state === "stopping") throw new Error("Remote service stop is still in progress");
			const active = slot.status.connectionId === record.connectionId;
			if (active && isRemoteConnectionBusy(slot.status))
				throw new Error("Cancel the SSH operation before removing this connection");
			if (active) {
				slot.autoConnect = false;
				slot.clearTransport();
				slot.update({ ...slot.status, state: "connecting", phase: "cancelling" });
				await slot.closing;
				slot.release();
			}
			const catalog = await slot.catalog.remove(record.connectionId, record.revision);
			if (active) slot.update({ state: "disconnected" });
			return slot.publishCatalog(catalog);
		});
	}

	async disconnect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		const cleanup = await slot.serial(() => {
			slot.assert(command);
			if (command.connectionId !== slot.status.connectionId)
				throw new Error("This SSH connection is not active");
			if (slot.status.state === "stopping") throw new Error("Remote service stop is still in progress");
			const jobs = slot.jobs(slot.generation);
			const uncertain =
				jobs.length > 0 &&
				slot.status.state !== "connected" &&
				slot.status.state !== "checking" &&
				slot.status.phase !== "preparing";
			slot.autoConnect = false;
			slot.clearTransport();
			slot.update({
				...slot.status,
				state: "connecting",
				phase: "cancelling",
				installation: undefined,
				targetConfirmation: undefined,
			});
			return { jobs, closing: slot.closing, uncertain };
		});
		await Promise.allSettled(cleanup.jobs);
		await Promise.all([cleanup.closing, slot.closing]);
		return slot.serial(() => {
			if (command.generation !== slot.generation) return slot.status;
			slot.release();
			return slot.update({ ...slot.status, phase: undefined, cancelledUncertain: cleanup.uncertain });
		});
	}

	/** Application teardown only; no public IPC path may bypass observed target checks. */
	async shutdown(): Promise<void> {
		const { slot } = this;
		const cleanup = await slot.serial(() => {
			const jobs = slot.jobs();
			slot.release();
			return { jobs, closing: slot.closing };
		});
		await Promise.allSettled([...cleanup.jobs, cleanup.closing]);
	}

	preflight(command: RemoteRecordCommand): Promise<SshPreflight> {
		return this.slot.trackWork(command.generation + 1, checkRemote(this.slot, command));
	}

	async connect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		return this.start(command, false, false);
	}

	async prepareInstall(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		return this.start(command, false, true);
	}

	async reconnect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		const { record, generation } = await slot.serial(() => {
			const record = slot.assert(command);
			if (slot.status.state !== "connected" || slot.status.connectionId !== record.connectionId)
				throw new Error("Connect before reconnecting this server");
			slot.release();
			slot.autoConnect = true;
			slot.retryCount = 0;
			return { record, generation: slot.reserve(record, "connecting") };
		});
		return this.run(record, generation, false, false);
	}

	async switchConnection(command: RemoteSwitchCommand): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		const { record, generation } = await slot.serial(() => {
			const record = slot.assert(command);
			if (
				!slot.connection ||
				slot.status.state !== "connected" ||
				slot.status.connectionId !== command.currentConnectionId
			)
				throw new Error("SSH switch confirmation expired");
			if (command.currentConnectionId === command.connectionId)
				throw new Error("SSH target is already connected");
			slot.release();
			slot.autoConnect = true;
			slot.retryCount = 0;
			return { record, generation: slot.reserve(record, "connecting") };
		});
		return this.run(record, generation, false, false);
	}

	private async start(
		command: RemoteRecordCommand,
		automatic: boolean,
		forcePrepare: boolean,
	): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		const { record, generation } = await slot.serial(() => {
			const record = slot.assert(command);
			if (
				automatic &&
				(!slot.autoConnect || (slot.status.state !== "reconnecting" && slot.status.state !== "disconnected"))
			)
				throw new Error("SSH automatic connection cancelled");
			if (automatic && slot.status.state === "reconnecting")
				slot.update({ ...slot.status, state: "disconnected" });
			slot.assertAvailable();
			if (!automatic) {
				slot.autoConnect = true;
				slot.retryCount = 0;
			}
			return { record, generation: slot.reserve(record, "connecting") };
		});
		return this.run(record, generation, automatic, forcePrepare);
	}

	async confirmTarget(command: RemoteTokenCommand): Promise<RemoteConnectionStatus> {
		await this.slot.ensure();
		const record = confirmRemoteTarget(this.slot, command);
		return this.run(record, command.generation, false, false);
	}

	installAndConnect(command: RemoteTokenCommand): Promise<RemoteConnectionStatus> {
		return this.slot.trackWork(
			command.generation,
			installConfirmed(this.slot, this.distribution, command, (record, generation) =>
				this.run(record, generation, false, false),
			),
		);
	}

	private run(
		record: RemoteConnectionRecord,
		generation: number,
		automatic: boolean,
		forcePrepare: boolean,
	): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		return slot.trackWork(generation, this.performRun(record, generation, automatic, forcePrepare));
	}

	private async performRun(
		record: RemoteConnectionRecord,
		generation: number,
		automatic: boolean,
		forcePrepare: boolean,
	): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		let connection: SshRuntimeConnection | undefined;
		const signal = slot.signal;
		if (!signal || !slot.current(generation)) return slot.status;
		try {
			await slot.closing;
			await slot.authorizeIntent(signal);
			if (!slot.current(generation)) return slot.status;
			const probe = await preflightSsh(record.alias, signal);
			if (!slot.current(generation)) return slot.status;
			const next = inspectRemote(slot, record, probe, automatic, forcePrepare);
			if (next === "confirm") return slot.status;
			if (next === "install")
				return await prepareInstallation(slot, this.distribution, record, generation, probe, signal);

			const bridge = createRuntimeBridge(slot, generation, () => this.scheduleRetry());
			connection = await SshRuntimeConnection.connect(record.alias, {
				signal,
				clientTag: slot.clientTag,
				preflight: probe,
				onEvent: bridge.onEvent,
				onClose: bridge.onClose,
			});
			await bridge.bind(record, probe, connection);
			return slot.status;
		} catch (error) {
			await connection?.disconnect();
			if (!slot.current(generation)) return slot.status;
			slot.fail(error, generation);
			this.scheduleRetry(remoteErrorMessage(error).includes(`already controlled by ${slot.clientTag}`));
			throw error;
		}
	}

	private scheduleRetry(ownBusy = false): void {
		const { slot } = this;
		if (!slot.autoConnect || slot.retryCount >= 5 || (!ownBusy && slot.status.errorKind !== "network"))
			return;
		const delay = ownBusy ? 22_000 : Math.min(1000 * 2 ** slot.retryCount, 16_000);
		slot.retryCount++;
		const command = slot.command();
		slot.update({ ...slot.status, state: "reconnecting", retryAt: Date.now() + delay });
		slot.retryTimer = setTimeout(() => {
			slot.retryTimer = undefined;
			if (slot.autoConnect && command.generation === slot.generation)
				void this.start(command, true, false).catch(() => {});
		}, delay);
	}

	startAutoConnect(authorize: () => Promise<void>): void {
		const { slot } = this;
		slot.authorize = authorize;
		void slot.ensure().then(() => {
			const snapshot = slot.catalog.snapshot();
			const record = snapshot.records.find(
				(item) => item.connectionId === snapshot.lastSuccessfulConnectionId,
			);
			if (
				!snapshot.error &&
				slot.autoConnect &&
				!isRemoteConnectionBusy(slot.status) &&
				!slot.connection &&
				record?.binding?.target
			)
				void this.start(
					{ epoch: slot.epoch, generation: slot.generation, connectionId: record.connectionId },
					true,
					false,
				).catch(() => {});
		});
	}

	stopService(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		return slot.trackWork(command.generation, this.stop(command));
	}

	private async stop(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		const { slot } = this;
		await slot.ensure();
		const { target, generation } = await slot.serial(() => {
			slot.assert(command);
			if (
				command.connectionId !== slot.status.connectionId ||
				!slot.connection ||
				slot.status.state !== "connected"
			)
				throw new Error("Connect before explicitly stopping the service");
			slot.autoConnect = false;
			const target = slot.connection;
			slot.update({ ...slot.status, state: "stopping" });
			return { target, generation: slot.generation };
		});
		try {
			await target.stopService();
			return await slot.serial(async () => {
				if (generation !== slot.generation) return slot.status;
				slot.clearTransport();
				await slot.closing;
				slot.setStopUnconfirmed(slot.catalog.record(command.connectionId), false);
				slot.release();
				return slot.update({ ...slot.status, serviceStopped: true, stopUnconfirmed: false });
			});
		} catch (error) {
			await slot.serial(async () => {
				if (generation !== slot.generation) return;
				slot.setStopUnconfirmed(slot.catalog.record(command.connectionId), true);
				slot.clearTransport();
				await slot.closing;
				slot.release();
				slot.update({
					...slot.status,
					state: "error",
					stopUnconfirmed: true,
					errorKind: "other",
					error:
						"Remote service stop is unconfirmed; verify ownership release before installing or starting another version",
				});
			});
			throw error;
		}
	}

	async authGuide(environment: EnvironmentRef) {
		const { slot } = this;
		await slot.ensure();
		const record = slot.catalog
			.snapshot()
			.records.find(
				(item) =>
					item.connectionId === (environment.kind === "ssh" ? environment.connectionId : "") &&
					item.binding?.environmentId === (environment.kind === "ssh" ? environment.environmentId : ""),
			);
		if (!record?.binding?.node)
			throw new Error(
				"Check and connect this environment before requesting authentication maintenance instructions",
			);
		return {
			...remoteAuthGuide(record.alias, record.binding.node, record.binding.releaseId),
			agentDir: record.binding.canonicalAgentDir,
		};
	}

	checkOperation(id: string): Promise<MutationReceipt> {
		return this.slot.checkOperation(id);
	}

	dismissOperation(id: string): void {
		this.slot.dismissOperation(id);
	}
}

export const remoteConnectionManager = new RemoteConnectionManager();
