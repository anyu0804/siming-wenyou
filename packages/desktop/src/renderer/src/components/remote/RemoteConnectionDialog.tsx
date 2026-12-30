import {
	environmentEntityRef,
	isRemoteConnectionBusy,
	type RemoteAddCommand,
	type RemoteConnectionRecord,
	sameEnvironment,
} from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { SettingsIcon } from "../icons/SettingsIcon";
import type { MenuAnchor } from "../ui/place-menu";
import { RemoteActionError } from "./RemoteActionError";
import { RemoteAddDialog } from "./RemoteAddDialog";
import { type RemoteActionDialog, RemoteConnectionModal } from "./RemoteConnectionModal";
import { RemoteConnectionRow } from "./RemoteConnectionRow";
import "./remote.css";

export function RemoteConnectionDialog() {
	const open = useRemoteConnectionStore((state) => state.open);
	useEffect(() => {
		if (open) useLocalSettingsStore.getState().openWith("remote");
	}, [open]);
	return null;
}

type Dialog = { type: "add"; observation: Omit<RemoteAddCommand, "alias"> } | RemoteActionDialog;

// A confirmation shown in a previous visit must not reopen on return.
const shownTokens = new Set<string>();

export function RemoteConnectionPanel() {
	const t = useT();
	const store = useRemoteConnectionStore();
	const { status, catalog } = store;
	const addedProjects = useProjectsStore((state) => state.addedProjects);
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [menu, setMenu] = useState<{ id: string; anchor: MenuAnchor } | null>(null);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [working, setWorking] = useState(false);
	const [path, setPath] = useState("");
	const dialogRef = useRef(dialog);
	dialogRef.current = dialog;
	const initialToken = useRef(status.installation?.token ?? status.targetConfirmation?.token);
	const listRef = useRef<HTMLUListElement>(null);
	const target = store.targetEnvironment;
	const busy = isRemoteConnectionBusy(status);
	const current = catalog.records.find((r) => r.connectionId === status.connectionId);
	const visibleTarget =
		target?.kind === "ssh"
			? catalog.records.find((record) => record.connectionId === target.connectionId)?.connectionId
			: undefined;
	useEffect(() => {
		if (!visibleTarget) return;
		const row = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-connection-id]") ?? [])].find(
			(item) => item.dataset.connectionId === visibleTarget,
		);
		row?.scrollIntoView?.({ block: "nearest" });
	}, [visibleTarget]);
	const recent = [
		...new Set(
			addedProjects
				.filter(
					(item) =>
						status.environment && sameEnvironment(environmentEntityRef(item).environment, status.environment),
				)
				.map((item) => environmentEntityRef(item).id),
		),
	];
	useEffect(() => {
		useRemoteConnectionStore.getState().setOpen(true);
		return () => {
			useRemoteConnectionStore.getState().setOpen(false);
		};
	}, []);
	useEffect(() => {
		const pending = status.installation ?? status.targetConfirmation;
		if (!pending || !current || !store.open) return;
		const key = `${status.epoch}:${status.generation}:${pending.token}`;
		if (shownTokens.has(key)) return;
		shownTokens.add(key);
		if (shownTokens.size > 128) {
			const oldest = shownTokens.values().next().value;
			if (oldest) shownTokens.delete(oldest);
		}
		if (initialToken.current === pending.token) return;
		// Only open while this panel is foreground and no other child is active.
		if (dialogRef.current || document.querySelectorAll('[role="dialog"][aria-modal="true"]').length > 1)
			return;
		try {
			setDialog({
				type: status.installation ? "install" : "target",
				record: current,
				command: { ...store.capture(current.connectionId), token: pending.token },
			});
		} catch {
			/* state changed before capture */
		}
	}, [
		status.installation,
		status.targetConfirmation,
		status.epoch,
		status.generation,
		current,
		store.open,
		store.capture,
	]);
	useEffect(() => {
		if (!store.open && dialogRef.current?.type === "project") setDialog(null);
	}, [store.open]);
	const run = async (action: () => Promise<void>, close = false) => {
		if (working) return;
		const originalDialog = dialog;
		setWorking(true);
		setError("");
		try {
			await action();
			if (close) setDialog((currentDialog) => (currentDialog === originalDialog ? null : currentDialog));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setWorking(false);
		}
	};
	const start = (action: () => Promise<void>) => {
		setError("");
		void Promise.resolve()
			.then(action)
			.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
	};
	const closeDialog = () => {
		if (working && dialog?.type !== "project") return;
		if (dialog?.type === "install" || dialog?.type === "target") {
			const command = dialog.command;
			setDialog(null);
			start(() => store.disconnect(command));
			return;
		}
		if (dialog?.type === "project") {
			store.setOpen(false);
			store.setOpen(true);
		}
		setDialog(null);
		setError("");
	};
	const connect = (record: RemoteConnectionRecord) => {
		setMenu(null);
		setError("");
		if (busy) return;
		if (status.state === "connected" && current && current.connectionId !== record.connectionId) {
			try {
				setDialog({
					type: "switch",
					record,
					command: store.capture(record.connectionId),
					currentConnectionId: current.connectionId,
				});
			} catch (e) {
				setError(String(e));
			}
		} else start(() => store.connect(record.connectionId));
	};
	const confirm = (type: "stop" | "remove", record: RemoteConnectionRecord) => {
		setMenu(null);
		try {
			setDialog({ type, record, command: store.capture(record.connectionId) });
		} catch (e) {
			setError(String(e));
		}
	};
	const pendingDialog = (type: "install" | "target", record: RemoteConnectionRecord) => {
		const pending = type === "install" ? status.installation : status.targetConfirmation;
		if (!pending) return;
		try {
			setDialog({ type, record, command: { ...store.capture(record.connectionId), token: pending.token } });
		} catch (e) {
			setError(String(e));
		}
	};
	const add = async (alias: string) => {
		const before = useRemoteConnectionStore.getState().status;
		if (dialog?.type !== "add") return;
		const id = await store.add(alias, dialog.observation);
		const after = useRemoteConnectionStore.getState().status;
		setDialog(null);
		if (
			before.epoch !== after.epoch ||
			before.generation !== after.generation ||
			before.connectionId !== after.connectionId ||
			before.state !== after.state
		) {
			setNotice(t("remote.ux.savedLater"));
			return;
		}
		const record = useRemoteConnectionStore.getState().catalog.records.find((r) => r.connectionId === id);
		if (record) connect(record);
	};
	const targetMissing =
		target?.kind === "ssh" &&
		!catalog.records.some(
			(r) => r.connectionId === target.connectionId && r.binding?.environmentId === target.environmentId,
		);
	return (
		<section className="remote-panel text-ui-13" aria-label={t("remote.title")}>
			<div className="remote-list-header">
				<h3 className="text-ui-13 font-medium">{t("remote.ux.listTitle")}</h3>
				<button
					type="button"
					className="remote-primary"
					disabled={busy || !!catalog.error}
					onClick={() => {
						setError("");
						setDialog({
							type: "add",
							observation: {
								epoch: status.epoch ?? catalog.epoch,
								generation: status.generation ?? 0,
								catalogRevision: catalog.revision,
							},
						});
					}}
				>
					{t("remote.ux.add")}
				</button>
			</div>
			{busy && <p className="remote-note">{t("remote.ux.busyHint")}</p>}
			{targetMissing && (
				<p role="alert" className="remote-note">
					{t("remote.unavailableEnvironment")}
				</p>
			)}
			{notice && (
				<p role="status" className="remote-note">
					{notice}
				</p>
			)}
			{error && !dialog && <RemoteActionError message={error} />}
			{catalog.error ? (
				<div role="alert" className="remote-empty">
					{catalog.error}
					{catalog.resetToken && (
						<button
							type="button"
							className="remote-button"
							onClick={() => setDialog({ type: "reset", token: catalog.resetToken as string })}
						>
							{t("remote.ux.reset")}
						</button>
					)}
				</div>
			) : !catalog.records.length ? (
				<div className="remote-empty">
					<SettingsIcon name="server" size={27} />
					<strong>{t("remote.ux.empty")}</strong>
					<p>{t("remote.ux.emptyHint")}</p>
				</div>
			) : (
				<ul className="remote-list" ref={listRef}>
					{catalog.records.map((record) => (
						<RemoteConnectionRow
							key={record.connectionId}
							record={record}
							status={status}
							busy={busy}
							working={working}
							targeted={target?.kind === "ssh" && target.connectionId === record.connectionId}
							projectKnown={recent.length > 0}
							menuAnchor={menu?.id === record.connectionId ? menu.anchor : null}
							onMenuChange={(anchor) => setMenu(anchor ? { id: record.connectionId, anchor } : null)}
							onConnect={() => connect(record)}
							onDisconnect={() => start(() => store.disconnect(store.capture(record.connectionId)))}
							onReconnect={() => start(() => store.reconnect(store.capture(record.connectionId)))}
							onProject={() => {
								setPath("");
								setDialog({ type: "project", record });
							}}
							onDetails={() => setDialog({ type: "details", record })}
							onConfirm={(type) => confirm(type, record)}
							onPending={(type) => pendingDialog(type, record)}
						/>
					))}
				</ul>
			)}
			{((status.operations?.length ?? 0) > 0 || status.operationsTruncated) && (
				<button
					type="button"
					className="remote-button mt-4"
					onClick={() => setDialog({ type: "operations" })}
				>
					{t("remote.ux.operations")}
				</button>
			)}
			{dialog?.type === "add" && (
				<RemoteAddDialog
					aliasesSaved={catalog.records.map((r) => r.alias)}
					busy={busy}
					slotKey={JSON.stringify([status.epoch, status.generation, status.connectionId, status.state])}
					onClose={closeDialog}
					onSave={add}
				/>
			)}
			{dialog && dialog.type !== "add" && (
				<RemoteConnectionModal
					dialog={dialog}
					store={store}
					recent={recent}
					path={path}
					setPath={setPath}
					error={error}
					working={working}
					onClose={closeDialog}
					onStart={(action) => {
						setDialog(null);
						start(action);
					}}
					run={run}
				/>
			)}
		</section>
	);
}
