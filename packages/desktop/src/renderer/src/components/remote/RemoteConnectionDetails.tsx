import type { RemoteConnectionRecord, RemoteConnectionStatus, SshPreflight } from "@percho/shared";
import { useT } from "../../i18n";

function detailsSnapshot(
	record: RemoteConnectionRecord,
	status: RemoteConnectionStatus,
	cached?: SshPreflight,
) {
	const active = status.connectionId === record.connectionId;
	const probe = active ? (status.preflight ?? cached) : cached;
	const target = probe?.target ?? record.binding?.target;
	return {
		alias: record.alias,
		state: active ? status.state : "disconnected",
		errorKind: active ? status.errorKind : undefined,
		target: target ? { hostname: target.hostname, user: target.user, port: target.port } : undefined,
		service:
			(active && status.state === "connected" ? record.binding?.releaseId : undefined) ??
			probe?.service?.releaseId ??
			probe?.installedReleaseId ??
			record.binding?.releaseId,
		platform: probe?.platform,
		arch: probe?.arch,
		glibc: probe?.glibc,
		nodeVersion: probe?.nodeVersion,
		node: probe?.node ?? record.binding?.node,
		uid: probe?.uid ?? record.binding?.uid,
		agentDir: probe?.agentDir ?? record.binding?.canonicalAgentDir,
	};
}

interface RemoteConnectionDetailsProps {
	record: RemoteConnectionRecord;
	latest: RemoteConnectionRecord | undefined;
	status: RemoteConnectionStatus;
	cached: SshPreflight | undefined;
	busy: boolean;
	working: boolean;
	onPreflight: () => void;
	onPrepareInstall: () => void;
	onCopy: (snapshot: ReturnType<typeof detailsSnapshot>) => void;
}

export function RemoteConnectionDetails({
	record,
	latest,
	status,
	cached,
	busy,
	working,
	onPreflight,
	onPrepareInstall,
	onCopy,
}: RemoteConnectionDetailsProps) {
	const t = useT();
	const snapshot = detailsSnapshot(latest ?? record, status, cached);
	return (
		<>
			<p className="remote-detail">
				<span>{t("remote.alias")}</span>
				<b>{record.alias}</b>
				<span className="fade-rule remote-rule" aria-hidden="true" />
			</p>
			<p className="remote-detail">
				<span>{t("remote.ux.status")}</span>
				<b>
					{status.connectionId === record.connectionId
						? t(`remote.${status.state}`)
						: t("remote.disconnected")}
				</b>
				<span className="fade-rule remote-rule" aria-hidden="true" />
			</p>
			<p className="remote-note">
				{status.connectionId === record.connectionId && status.state === "connected"
					? t("remote.ux.currentInfo")
					: t("remote.ux.lastChecked")}
			</p>
			<p className="remote-detail">
				<span>{t("remote.ux.address")}</span>
				<b>
					{snapshot.target
						? `${snapshot.target.user}@${snapshot.target.hostname}:${snapshot.target.port}`
						: t("remote.ux.unknown")}
				</b>
				<span className="fade-rule remote-rule" aria-hidden="true" />
			</p>
			<p className="remote-detail">
				<span>{t("remote.ux.service")}</span>
				<b>{snapshot.service ?? t("remote.ux.unknown")}</b>
				<span className="fade-rule remote-rule" aria-hidden="true" />
			</p>
			{status.connectionId === record.connectionId && status.error && (
				<details className="remote-note">
					<summary>{t("remote.errorDetails")}</summary>
					<pre className="remote-code">{status.error}</pre>
				</details>
			)}
			{(snapshot.node || snapshot.uid !== undefined || snapshot.agentDir || snapshot.platform) && (
				<details className="remote-note">
					<summary>{t("remote.ux.technical")}</summary>
					<p className="break-all">
						{snapshot.platform ?? t("remote.ux.unknown")} {snapshot.arch} · glibc{" "}
						{snapshot.glibc ?? t("remote.ux.unknown")} · Node {snapshot.nodeVersion ?? t("remote.ux.unknown")}{" "}
						· UID {snapshot.uid ?? t("remote.ux.unknown")}
						<br />
						{snapshot.node ?? t("remote.ux.unknown")}
						<br />
						{snapshot.agentDir ?? t("remote.ux.unknown")}
					</p>
				</details>
			)}
			<div className="mt-4 flex flex-wrap gap-2">
				<button
					type="button"
					className="remote-button"
					disabled={busy || status.state === "connected" || working}
					onClick={onPreflight}
				>
					{t("remote.preflight")}
				</button>
				<button
					type="button"
					className="remote-button"
					disabled={
						busy ||
						status.state === "connected" ||
						working ||
						(!!status.stopUnconfirmed && status.connectionId === record.connectionId)
					}
					onClick={onPrepareInstall}
				>
					{t("remote.prepareUpdate")}
				</button>
				<button type="button" className="remote-button" disabled={working} onClick={() => onCopy(snapshot)}>
					{t("remote.ux.copyDiagnostics")}
				</button>
			</div>
			{status.state === "connected" && <p className="remote-note">{t("remote.ux.disconnectFirst")}</p>}
		</>
	);
}
