import type { RemoteConnectionRecord, RemoteConnectionStatus } from "@percho/shared";
import { useT } from "../../i18n";
import { SettingsIcon } from "../icons/SettingsIcon";
import { ContextMenu } from "../ui/ContextMenu";
import { anchorOfElement, type MenuAnchor } from "../ui/place-menu";
import { Switch } from "../ui/Switch";
import { Tooltip } from "../ui/Tooltip";

function focusListEntry() {
	document.querySelector<HTMLElement>(".remote-list-header button:not(:disabled)")?.focus();
}

interface RemoteConnectionRowProps {
	record: RemoteConnectionRecord;
	status: RemoteConnectionStatus;
	busy: boolean;
	working: boolean;
	targeted: boolean;
	projectKnown: boolean;
	menuAnchor: MenuAnchor | null;
	onMenuChange: (anchor: MenuAnchor | null) => void;
	onConnect: () => void;
	onDisconnect: () => void;
	onReconnect: () => void;
	onProject: () => void;
	onDetails: () => void;
	onConfirm: (type: "stop" | "remove") => void;
	onPending: (type: "install" | "target") => void;
}

export function RemoteConnectionRow({
	record,
	status,
	busy,
	working,
	targeted,
	projectKnown,
	menuAnchor,
	onMenuChange,
	onConnect,
	onDisconnect,
	onReconnect,
	onProject,
	onDetails,
	onConfirm,
	onPending,
}: RemoteConnectionRowProps) {
	const t = useT();
	const active = status.connectionId === record.connectionId;
	const connected = active && status.state === "connected";
	const pending = active && busy;
	const failed = active && (status.state === "error" || status.stopUnconfirmed);
	const label = active
		? status.phase === "cancelling"
			? t("remote.ux.cancelling")
			: status.installation
				? t("remote.ux.waitInstall")
				: status.targetConfirmation
					? t("remote.ux.waitTarget")
					: status.phase === "installing"
						? t("remote.ux.installing")
						: status.phase === "preparing"
							? t("remote.ux.preparing")
							: t(`remote.${status.state}`)
		: t("remote.disconnected");
	return (
		<li
			className="remote-row"
			data-connection-id={record.connectionId}
			aria-current={targeted ? "location" : undefined}
		>
			<Switch
				checked={connected || (pending && !status.installation && !status.targetConfirmation)}
				disabled={working || busy}
				aria-label={`${connected ? t("remote.disconnect") : t("remote.connect")} ${record.alias}`}
				onCheckedChange={connected ? onDisconnect : onConnect}
			/>
			<div className="remote-host">
				<div className="remote-host-name">
					<SettingsIcon name="globe" size={14} />
					<span className="truncate">{record.alias}</span>
				</div>
				<div role="status" aria-busy={pending || undefined} className="remote-status">
					<span
						className={
							pending && !status.installation && !status.targetConfirmation
								? "remote-spinner"
								: connected
									? "remote-dot remote-dot-ok"
									: "remote-dot"
						}
					/>
					{label}
				</div>
				{failed && (
					<p className="remote-error-line">
						{status.stopUnconfirmed
							? t("remote.ux.stopUnconfirmed")
							: t(`remote.ux.failure.${status.errorKind ?? "other"}`)}{" "}
						<button type="button" onClick={onDetails}>
							{t("remote.ux.details")}
						</button>
					</p>
				)}
				{active && status.cancelledUncertain && (
					<p className="remote-note">{t("remote.ux.checkRemoteState")}</p>
				)}
			</div>
			<div className="remote-actions">
				{connected && (
					<Tooltip label={t("remote.openProject")} align="end">
						<button type="button" className="remote-button" onClick={onProject}>
							<SettingsIcon name="folder" size={16} />
							{!projectKnown && t("remote.ux.addProject")}
						</button>
					</Tooltip>
				)}
				{active && status.installation && (
					<button type="button" className="remote-button" onClick={() => onPending("install")}>
						{t("remote.ux.continueInstall")}
					</button>
				)}
				{active && status.targetConfirmation && (
					<button type="button" className="remote-button" onClick={() => onPending("target")}>
						{t("remote.ux.continueTarget")}
					</button>
				)}
				{pending && status.state !== "stopping" && (
					<button
						type="button"
						className="remote-button"
						disabled={working || status.phase === "cancelling"}
						onClick={onDisconnect}
					>
						{t("common.cancel")}
					</button>
				)}
				{failed && !busy && (
					<button type="button" className="remote-button" onClick={onConnect}>
						{t("remote.ux.retry")}
					</button>
				)}
				{!pending && (
					<Tooltip label={t("remote.ux.more")} align="end">
						<button
							type="button"
							className="remote-icon"
							aria-label={`${t("remote.ux.more")} ${record.alias}`}
							aria-expanded={!!menuAnchor}
							onClick={(event) => {
								event.currentTarget.focus();
								onMenuChange(menuAnchor ? null : anchorOfElement(event.currentTarget));
							}}
						>
							<SettingsIcon name="more" />
						</button>
					</Tooltip>
				)}
			</div>
			{menuAnchor && (
				<ContextMenu
					keyboard
					focusFallback={focusListEntry}
					anchor={menuAnchor}
					onClose={() => onMenuChange(null)}
					items={[
						{
							key: "details",
							label: t("remote.ux.details"),
							onSelect: onDetails,
						},
						...(connected
							? [
									{
										key: "reconnect",
										label: t("remote.ux.reconnect"),
										onSelect: onReconnect,
									},
									{
										key: "disconnect",
										label: t("remote.disconnect"),
										onSelect: onDisconnect,
									},
									{
										key: "stop",
										label: t("remote.stopService"),
										onSelect: () => onConfirm("stop"),
									},
								]
							: [
									{
										key: "connect",
										label: t("remote.connect"),
										disabled: busy,
										onSelect: onConnect,
									},
								]),
						{
							key: "remove",
							label: t("remote.forget"),
							disabled: busy,
							separatorBefore: true,
							onSelect: () => onConfirm("remove"),
						},
					]}
				/>
			)}
			<span className="fade-rule remote-rule" aria-hidden="true" />
		</li>
	);
}
