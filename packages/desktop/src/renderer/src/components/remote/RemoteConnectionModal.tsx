import {
	isRemoteConnectionBusy,
	type RemoteConnectionRecord,
	type RemoteRecordCommand,
	type RemoteTokenCommand,
	sameEnvironment,
} from "@percho/shared";
import { useT } from "../../i18n";
import type { useRemoteConnectionStore } from "../../stores/remote-connection";
import { RemoteActionError } from "./RemoteActionError";
import { RemoteConnectionDetails } from "./RemoteConnectionDetails";
import { RemoteModal } from "./RemoteModal";

export type RemoteActionDialog =
	| { type: "details" | "project"; record: RemoteConnectionRecord }
	| {
			type: "switch" | "stop" | "remove";
			record: RemoteConnectionRecord;
			command: RemoteRecordCommand;
			currentConnectionId?: string;
	  }
	| { type: "install" | "target"; record: RemoteConnectionRecord; command: RemoteTokenCommand }
	| { type: "operations" }
	| { type: "reset"; token: string };

const titles = {
	details: "remote.ux.details",
	project: "remote.ux.addProject",
	switch: "remote.ux.switchTitle",
	stop: "remote.stopService",
	remove: "remote.forget",
	install: "remote.ux.installTitle",
	target: "remote.ux.targetTitle",
	reset: "remote.ux.reset",
	operations: "remote.ux.operations",
} as const;

const actions = {
	switch: "remote.ux.switchAction",
	stop: "remote.confirmStop",
	remove: "remote.confirmForget",
	install: "remote.confirmInstall",
	target: "remote.ux.confirmTarget",
	reset: "remote.ux.reset",
	project: "remote.ux.addProject",
} as const;

interface RemoteConnectionModalProps {
	dialog: RemoteActionDialog;
	store: ReturnType<typeof useRemoteConnectionStore.getState>;
	recent: string[];
	path: string;
	setPath: (path: string) => void;
	error: string;
	working: boolean;
	onClose: () => void;
	onStart: (action: () => Promise<void>) => void;
	run: (action: () => Promise<void>, close?: boolean) => Promise<void>;
}

export function RemoteConnectionModal({
	dialog,
	store,
	recent,
	path,
	setPath,
	error,
	working,
	onClose,
	onStart,
	run,
}: RemoteConnectionModalProps) {
	const t = useT();
	const { status, catalog } = store;
	const current = catalog.records.find((record) => record.connectionId === status.connectionId);
	const submit = () => {
		if (dialog.type === "switch" && dialog.currentConnectionId) {
			const { command, currentConnectionId } = dialog;
			onStart(() => store.switchConnection({ ...command, currentConnectionId }));
		} else if (dialog.type === "stop") {
			onStart(() => store.stopService(dialog.command));
		} else if (dialog.type === "remove") {
			void run(() => store.forget({ ...dialog.command, recordRevision: dialog.record.revision }), true);
		} else if (dialog.type === "install") {
			onStart(() => store.install(dialog.command));
		} else if (dialog.type === "target") {
			onStart(() => store.confirmTarget(dialog.command));
		} else if (dialog.type === "reset") {
			void run(() => store.resetCatalog(dialog.token), true);
		} else if (dialog.type === "project") {
			void run(() => store.openProject(path), true);
		}
	};
	return (
		<RemoteModal
			title={t(titles[dialog.type])}
			onClose={onClose}
			locked={working && dialog.type !== "project"}
			footer={
				<>
					<button
						type="button"
						data-initial-focus={
							dialog.type === "stop" ||
							dialog.type === "remove" ||
							dialog.type === "switch" ||
							dialog.type === "reset" ||
							undefined
						}
						className="remote-button"
						onClick={onClose}
					>
						{t("common.cancel")}
					</button>
					{dialog.type !== "details" && dialog.type !== "operations" && (
						<button
							type="button"
							className="remote-primary"
							disabled={working || (dialog.type === "project" && !path.trim())}
							onClick={submit}
						>
							{working ? t("remote.ux.working") : t(actions[dialog.type])}
						</button>
					)}
				</>
			}
		>
			{dialog.type === "details" && (
				<RemoteConnectionDetails
					record={dialog.record}
					latest={catalog.records.find((record) => record.connectionId === dialog.record.connectionId)}
					status={status}
					cached={store.getLastCheck(dialog.record.connectionId)}
					busy={isRemoteConnectionBusy(status)}
					working={working}
					onPreflight={() => {
						const command = store.capture(dialog.record.connectionId);
						onStart(() => store.preflight(command));
					}}
					onPrepareInstall={() => {
						const command = store.capture(dialog.record.connectionId);
						onStart(() => store.prepareInstall(command));
					}}
					onCopy={(snapshot) =>
						void run(async () => {
							await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
						})
					}
				/>
			)}
			{dialog.type === "switch" && (
				<p className="remote-intro">
					{t("remote.ux.switchHint")} {current?.alias} → {dialog.record.alias}
				</p>
			)}
			{dialog.type === "stop" && (
				<p className="remote-intro">
					{dialog.record.alias}: {t("remote.stopHint")}
				</p>
			)}
			{dialog.type === "remove" && (
				<p className="remote-intro">
					{dialog.record.alias}: {t("remote.forgetHint")} {t("remote.ux.removeHint")}
				</p>
			)}
			{dialog.type === "reset" && <p className="remote-intro">{t("remote.ux.resetHint")}</p>}
			{dialog.type === "install" && (
				<>
					<p className="remote-intro">{dialog.record.alias}</p>
					{status.installation && (
						<>
							<p>
								{status.installation.releaseId} · {Math.ceil(status.installation.bytes / 1048576)} MB
							</p>
							<p className="remote-note">{t("remote.ux.installHint")}</p>
							<details className="remote-note">
								<summary>{t("remote.ux.installDirectory")}</summary>
								<p className="break-all">{status.installation.directory}</p>
							</details>
						</>
					)}
				</>
			)}
			{dialog.type === "target" && (
				<>
					<p className="remote-intro">{t("remote.ux.targetHint")}</p>
					<p className="break-all">
						{status.targetConfirmation &&
							`${status.targetConfirmation.target.user}@${status.targetConfirmation.target.hostname}:${status.targetConfirmation.target.port}`}
					</p>
				</>
			)}
			{dialog.type === "project" && (
				<>
					<p className="remote-intro">{dialog.record.alias}</p>
					<label htmlFor="remote-project-path" className="text-ui-12">
						{t("remote.projectPath")}
					</label>
					<input
						data-initial-focus
						id="remote-project-path"
						className="remote-input"
						value={path}
						onChange={(e) => setPath(e.target.value)}
						placeholder="/home/user/project"
					/>
					<p className="remote-note">{t("remote.ux.absolutePath")}</p>
					{recent.map((item) => (
						<button className="remote-recent" type="button" key={item} onClick={() => setPath(item)}>
							{item}
						</button>
					))}
				</>
			)}
			{dialog.type === "operations" && (
				<>
					<p className="remote-note">{t("remote.unknownHint")}</p>
					{status.operationsTruncated && (
						<p role="alert" className="remote-note">
							{t("remote.ux.truncated")}
						</p>
					)}
					{status.operations?.map((operation) => (
						<div key={operation.id} className="remote-detail">
							<span>
								{new Date(operation.createdAt).toLocaleString()} ·{" "}
								{t(`remote.receipt.${operation.receipt?.state ?? "unknown"}`)}
								<br />
								{operation.environment.kind === "ssh"
									? (catalog.records.find(
											(record) =>
												operation.environment.kind === "ssh" &&
												record.connectionId === operation.environment.connectionId &&
												record.binding?.environmentId === operation.environment.environmentId,
										)?.alias ?? t("remote.unavailableEnvironment"))
									: t("remote.unavailableEnvironment")}
								<br />
								{operation.operation.instanceId}
							</span>
							<div>
								<button
									type="button"
									className="remote-button"
									disabled={
										working ||
										status.state !== "connected" ||
										!status.environment ||
										!sameEnvironment(operation.environment, status.environment)
									}
									onClick={() => void run(() => store.checkOperation(operation.id))}
								>
									{t("remote.check")}
								</button>
								<button
									type="button"
									className="remote-button"
									disabled={working}
									onClick={() => void run(() => store.dismissOperation(operation.id))}
								>
									{t("remote.checked")}
								</button>
							</div>
							<span className="fade-rule remote-rule" aria-hidden="true" />
						</div>
					))}
				</>
			)}
			{working && (
				<p role="status" className="remote-note">
					<span className="remote-spinner" /> {t("remote.ux.working")}
				</p>
			)}
			{error && <RemoteActionError message={error} />}
		</RemoteModal>
	);
}
