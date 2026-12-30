import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { checkSshRequirements, installSshRuntime, preflightSsh } from "@percho/backend";
import type {
	RemoteConnectionRecord,
	RemoteConnectionStatus,
	RemoteRecordCommand,
	RemoteTokenCommand,
	SshPreflight,
} from "@percho/shared";
import { app } from "electron";
import type { RemoteConnectionSlot } from "./remote-connection-slot";
import {
	downloadRuntimeArtifact,
	type RuntimeManifest,
	readRuntimeManifest,
} from "./remote-runtime-download";

export function runtimeDistribution() {
	return {
		manifest: () =>
			readRuntimeManifest(
				app.isPackaged
					? join(process.resourcesPath, "remote-runtime/manifest.json")
					: join(app.getAppPath(), "resources/remote-runtime/manifest.json"),
			),
		download: (item: RuntimeManifest["artifacts"]["arm64"], signal: AbortSignal) =>
			downloadRuntimeArtifact(item, join(app.getPath("userData"), "runtime-downloads"), signal),
		install: installSshRuntime,
	};
}

type Distribution = ReturnType<typeof runtimeDistribution>;

const targetEquals = (a: SshPreflight["target"], b: SshPreflight["target"]) =>
	a.hostname === b.hostname && a.user === b.user && a.port === b.port;

function checkIdentity(
	slot: RemoteConnectionSlot,
	record: RemoteConnectionRecord,
	probe: SshPreflight,
): void {
	const bound = record.binding;
	if (!bound) return;
	if (
		probe.uid !== bound.uid ||
		probe.agentDir !== bound.canonicalAgentDir ||
		probe.environmentId !== bound.environmentId
	)
		throw new Error("Remote identity changed: UID or data directory differs");
	if (bound.target && !targetEquals(bound.target, probe.target))
		throw new Error("Remote identity changed: effective SSH hostname, port or user differs");
	if (
		slot.approvedTarget &&
		(slot.approvedTarget.recordId !== record.connectionId ||
			slot.approvedTarget.generation !== slot.generation ||
			!targetEquals(slot.approvedTarget.target, probe.target))
	)
		throw new Error("Remote target changed after confirmation");
}

export async function checkRemote(
	slot: RemoteConnectionSlot,
	command: RemoteRecordCommand,
): Promise<SshPreflight> {
	await slot.ensure();
	const { record, generation, signal } = await slot.serial(() => {
		const record = slot.assert(command);
		slot.assertAvailable();
		const generation = slot.reserve(record, "checking");
		return { record, generation, signal: slot.signal };
	});
	try {
		if (!signal) throw new Error("SSH check cancelled");
		await slot.closing;
		await slot.authorizeIntent(signal);
		if (!slot.current(generation)) throw new Error("SSH check cancelled");
		const probe = await preflightSsh(record.alias, signal);
		if (!slot.current(generation)) throw new Error("SSH check cancelled");
		checkIdentity(slot, record, probe);
		slot.finishCheck();
		slot.update({
			...slot.status,
			state: "disconnected",
			preflight: probe,
			stopUnconfirmed: slot.observeServiceOwner(probe),
		});
		return probe;
	} catch (error) {
		slot.fail(error, generation);
		throw error;
	}
}

export function confirmRemoteTarget(slot: RemoteConnectionSlot, command: RemoteTokenCommand) {
	const record = slot.assert(command);
	const pending = slot.status.targetConfirmation;
	if (
		!pending ||
		pending.token !== command.token ||
		slot.status.connectionId !== record.connectionId ||
		!slot.current(command.generation)
	)
		throw new Error("SSH target confirmation expired");
	slot.approvedTarget = {
		recordId: record.connectionId,
		generation: command.generation,
		target: pending.target,
	};
	slot.update({ ...slot.status, state: "connecting", targetConfirmation: undefined });
	return record;
}

/** Return the next user decision, or continue directly to the SSH handshake. */
export function inspectRemote(
	slot: RemoteConnectionSlot,
	record: RemoteConnectionRecord,
	probe: SshPreflight,
	automatic: boolean,
	forcePrepare: boolean,
): "confirm" | "install" | "connect" {
	checkSshRequirements(probe);
	checkIdentity(slot, record, probe);
	const unconfirmed = slot.observeServiceOwner(probe);
	slot.update({ ...slot.status, preflight: probe, stopUnconfirmed: unconfirmed });
	if (record.binding && !record.binding.target && !slot.approvedTarget) {
		if (automatic) throw new Error("Saved SSH target requires manual identity confirmation");
		slot.update({
			...slot.status,
			state: "disconnected",
			targetConfirmation: { token: randomUUID(), target: probe.target },
		});
		return "confirm";
	}
	if (forcePrepare || (!probe.installed && probe.serviceState !== "running")) {
		if (unconfirmed)
			throw new Error(
				"Remote service stop is unconfirmed; verify ownership release before preparing installation",
			);
		if (automatic) throw new Error("NOT_INSTALLED: Open the connection dialog to confirm installation");
		if (probe.serviceState && probe.serviceState !== "stopped")
			throw new Error("Explicitly stop the remote service and verify ownership release before installation");
		slot.update({ ...slot.status, phase: "preparing" });
		return "install";
	}
	return "connect";
}

export async function prepareInstallation(
	slot: RemoteConnectionSlot,
	distribution: Distribution,
	record: RemoteConnectionRecord,
	generation: number,
	probe: SshPreflight,
	signal: AbortSignal,
): Promise<RemoteConnectionStatus> {
	const manifest = await distribution.manifest();
	if (!slot.current(generation)) return slot.status;
	const artifact = manifest.artifacts[probe.arch as "arm64" | "x64"];
	const archive = await distribution.download(artifact, signal);
	if (!slot.current(generation)) return slot.status;
	const token = randomUUID();
	slot.installation = { token, recordId: record.connectionId, generation, probe, manifest, archive };
	return slot.update({
		...slot.status,
		state: "disconnected",
		phase: undefined,
		installation: {
			token,
			releaseId: manifest.releaseId,
			bytes: artifact.bytes,
			directory: `${probe.home}/.percho/releases/${manifest.releaseId}`,
		},
	});
}

export async function installConfirmed(
	slot: RemoteConnectionSlot,
	distribution: Distribution,
	command: RemoteTokenCommand,
	resume: (record: RemoteConnectionRecord, generation: number) => Promise<RemoteConnectionStatus>,
): Promise<RemoteConnectionStatus> {
	await slot.ensure();
	slot.assert(command);
	const plan = slot.installation;
	const signal = slot.signal;
	if (
		!plan ||
		plan.token !== command.token ||
		plan.recordId !== command.connectionId ||
		plan.generation !== command.generation ||
		slot.status.installation?.token !== command.token ||
		!signal ||
		!slot.current(command.generation)
	)
		throw new Error("Installation confirmation expired; check the target again");
	slot.installation = undefined;
	slot.update({ ...slot.status, state: "connecting", phase: "installing", installation: undefined });
	try {
		await slot.authorizeIntent(signal);
		if (!slot.current(command.generation)) return slot.status;
		const artifact = plan.manifest.artifacts[plan.probe.arch as "arm64" | "x64"];
		await distribution.install(
			plan.probe,
			plan.archive,
			{
				...artifact,
				releaseId: plan.manifest.releaseId,
				protocol: plan.manifest.protocol,
				arch: plan.probe.arch,
			},
			signal,
		);
		if (!slot.current(command.generation)) return slot.status;
		slot.update({ ...slot.status, state: "connecting", phase: undefined });
		return await resume(slot.catalog.record(command.connectionId), command.generation);
	} catch (error) {
		slot.fail(error, command.generation);
		throw error;
	}
}
