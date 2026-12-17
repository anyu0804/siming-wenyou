import type { LanStatus } from "@percho/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { Switch } from "../ui/Switch";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** Tailscale 直连段 100.64.0.0/10；其余私有 IPv4 归为常规局域网。 */
function isTailscaleUrl(url: string): boolean {
	const host = /^http:\/\/([^:/]+)/.exec(url)?.[1] ?? "";
	const [first, second] = host.split(".").map((part) => Number.parseInt(part, 10));
	return first === 100 && typeof second === "number" && second >= 64 && second <= 127;
}

/**
 * 设置页「跨设备互联」：开关 + 扫码 + 地址列表 + 远程控制二级开关。
 * 只在本机环境可用；开启后才会监听，关闭即停服（token 每次开启轮换）。
 */
export function LanPanel() {
	const t = useT();
	const environment = useEnvironment();
	const local = environment.kind === "local";
	const [status, setStatus] = useState<LanStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);

	useEffect(() => {
		if (!local) return;
		let alive = true;
		void (async () => {
			try {
				const next = await getPi().lanGetStatus();
				if (alive) setStatus(next);
			} catch {
				if (alive) setStatus(null);
			}
		})();
		return () => {
			alive = false;
		};
	}, [local]);

	const apply = useCallback(async (run: () => Promise<LanStatus>) => {
		setBusy(true);
		try {
			setStatus(await run());
		} finally {
			setBusy(false);
		}
	}, []);

	const copy = useCallback(async (url: string) => {
		try {
			await navigator.clipboard.writeText(url);
			setCopied(url);
		} catch {
			setCopied(null);
		}
	}, []);

	if (!local) {
		return <p className="text-ui-13 text-ink-dim">{t("settings.lan.remoteUnavailable")}</p>;
	}

	const enabled = status?.enabled ?? false;
	const urls = status?.urls ?? [];
	const lanUrls = urls.filter((url) => !isTailscaleUrl(url));
	const tailscaleUrls = urls.filter((url) => isTailscaleUrl(url));

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-col gap-2">
				<SettingsSwitchRow
					title={t("settings.lan.title")}
					hint={t("settings.lan.hint")}
					checked={enabled}
					disabled={busy}
					onCheckedChange={(next) => void apply(() => getPi().lanSetEnabled({ enabled: next }))}
				/>
				<p className="text-ui-11 text-ink-faint">{t("settings.lan.connectHint")}</p>
				<p className="text-ui-11 text-ink-faint">{t("settings.lan.restartNote")}</p>
			</div>

			{enabled && status ? (
				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-3 sm:flex-row sm:items-start">
						{status.qrDataUrl ? (
							<div className="w-40 shrink-0 rounded-xl bg-white p-2 shadow-sm">
								<img
									src={status.qrDataUrl}
									alt={t("settings.lan.qrAlt")}
									className="block h-auto w-full"
								/>
							</div>
						) : null}
						<div className="flex min-w-0 flex-col gap-2">
							{status.port !== null ? (
								<p className="text-ui-12 text-ink-dim">
									{t("settings.lan.port", { port: status.port })}
								</p>
							) : null}
							<p className="text-ui-12 text-ink-dim">
								{t("settings.lan.clients", { count: status.clients })}
							</p>
							<SettingsSwitchRow
								title={t("settings.lan.remoteControl")}
								hint={t("settings.lan.remoteControlHint")}
								checked={status.remoteControl}
								disabled={busy}
								onCheckedChange={(next) =>
									void apply(() => getPi().lanSetRemoteControl({ enabled: next }))
								}
							/>
						</div>
					</div>

					{urls.length === 0 ? (
						<p className="text-ui-12 text-ink-faint">{t("settings.lan.noAddress")}</p>
					) : (
						<div className="flex flex-col gap-3">
							{lanUrls.length > 0 ? (
								<AddressGroup
									label={t("settings.lan.localAddresses")}
									urls={lanUrls}
									copied={copied}
									onCopy={copy}
								/>
							) : null}
							{tailscaleUrls.length > 0 ? (
								<AddressGroup
									label={t("settings.lan.tailscaleAddresses")}
									urls={tailscaleUrls}
									copied={copied}
									onCopy={copy}
								/>
							) : null}
						</div>
					)}
				</div>
			) : null}

			<div className="flex flex-col gap-1 border-t border-line pt-4">
				<h3 className="text-ui-13 font-medium text-ink">{t("settings.lan.securityTitle")}</h3>
				<p className="text-ui-11 leading-relaxed text-ink-dim">{t("settings.lan.securityContent")}</p>
				<p className="text-ui-11 leading-relaxed text-ink-dim">{t("settings.lan.securityTrusted")}</p>
				<p className="text-ui-11 leading-relaxed text-ink-dim">{t("settings.lan.securityForward")}</p>
				<p className="text-ui-11 leading-relaxed text-ink-dim">{t("settings.lan.securityFirewall")}</p>
			</div>
		</div>
	);
}

function AddressGroup({
	label,
	urls,
	copied,
	onCopy,
}: {
	label: string;
	urls: string[];
	copied: string | null;
	onCopy: (url: string) => void;
}) {
	const t = useT();
	return (
		<div className="flex flex-col gap-1.5">
			<p className="text-ui-11 font-medium text-ink-2">{label}</p>
			{urls.map((url) => (
				<div key={url} className="flex items-center gap-2">
					<code className="min-w-0 flex-1 truncate rounded-md bg-hover px-2 py-1 text-ui-11 text-ink-2">
						{url}
					</code>
					<button
						type="button"
						className="shrink-0 rounded-md px-2 py-1 text-ui-11 text-ink-dim hover:bg-hover"
						onClick={() => onCopy(url)}
					>
						{copied === url ? t("settings.lan.copied") : t("settings.lan.copy")}
					</button>
				</div>
			))}
		</div>
	);
}
