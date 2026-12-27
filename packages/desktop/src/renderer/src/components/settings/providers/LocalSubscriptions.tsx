import type { CustomProviderInput, ProviderInfo } from "@percho/shared";
import { useState } from "react";
import { useI18nStore, useT } from "../../../i18n";
import { useSettingsStore } from "../../../stores/settings";

const DEFAULT_K = 256;
const SUBSCRIPTIONS = [
	{ id: "siming-codex-cli", label: "ChatGPT · Codex CLI", baseUrl: "local://codex-cli", maxK: 872 },
	{
		id: "siming-gemini-cli",
		label: "Gemini · Antigravity CLI",
		baseUrl: "local://antigravity-cli",
		maxK: 1000,
	},
] as const;

/** 同名的普通 Provider 不归订阅控件管理。 */
export function isLocalSubscription(provider: ProviderInfo) {
	return (
		provider.custom &&
		SUBSCRIPTIONS.some(
			(entry) => entry.id === provider.id && provider.api === entry.id && provider.baseUrl === entry.baseUrl,
		)
	);
}

export function LocalSubscriptions({ providers, loading }: { providers: ProviderInfo[]; loading: boolean }) {
	const zh = useI18nStore((s) => s.language === "zh");
	return (
		<section className="mb-4 rounded-xl border border-border bg-surface px-3.5 py-3">
			<h3 className="text-ui-13 font-medium text-ink">{zh ? "本机订阅" : "Local subscriptions"}</h3>
			<p className="mt-1 text-ui-11 leading-relaxed text-ink-dim">
				{zh
					? "请先在本机安装并登录对应的官方 CLI。仅支持文字，启用时不会发送对话内容。"
					: "Install and sign in to each official CLI locally. Text only. Enabling sends no chat content."}
			</p>
			<div className="my-2 divide-y divide-border border-y border-border">
				{SUBSCRIPTIONS.map((entry) => {
					const provider = providers.find((item) => item.id === entry.id);
					const enabled = !!provider && isLocalSubscription(provider) && provider.configured;
					const savedK = enabled
						? (provider.customModels?.[0]?.contextWindow ?? DEFAULT_K * 1000) / 1000
						: DEFAULT_K;
					return (
						<SubscriptionRow
							key={`${entry.id}/${enabled}/${savedK}`}
							entry={entry}
							provider={provider}
							savedK={savedK}
							enabled={enabled}
							loading={loading}
							zh={zh}
						/>
					);
				})}
			</div>
			<p className="text-ui-11 leading-relaxed text-ink-faint">
				{zh
					? "窗口对该订阅下的所有模型生效，实际可用上限取决于账号和模型。已有会话请重新打开。"
					: "The window applies to all models in a subscription. Limits vary by account and model. Reopen existing chats to apply changes."}
			</p>
		</section>
	);
}

const actionClass =
	"rounded-lg px-2.5 py-1.5 text-ui-12 transition-colors disabled:cursor-not-allowed disabled:opacity-40";

function SubscriptionRow({
	entry,
	provider,
	savedK,
	enabled,
	loading,
	zh,
}: {
	entry: (typeof SUBSCRIPTIONS)[number];
	provider?: ProviderInfo;
	savedK: number;
	enabled: boolean;
	loading: boolean;
	zh: boolean;
}) {
	const t = useT();
	const add = useSettingsStore((s) => s.addCustom);
	const update = useSettingsStore((s) => s.updateCustom);
	const remove = useSettingsStore((s) => s.removeCustom);
	const [draft, setDraft] = useState(String(savedK));
	const [busy, setBusy] = useState(false);
	const value = Number(draft);
	const valid = /^\d+$/.test(draft) && value >= 32 && value <= entry.maxK;
	const blocked = loading || busy;
	const conflict = !!provider && !isLocalSubscription(provider);
	const canSave = !blocked && !conflict && valid && (!enabled || value !== savedK);
	const range = `32–${entry.maxK}K`;

	async function commit(disable = false) {
		if (blocked || conflict || (disable ? !enabled : !canSave)) return;
		setBusy(true);
		try {
			if (disable) {
				await remove(entry.id);
				return;
			}
			const input: CustomProviderInput = {
				id: entry.id,
				api: entry.id,
				baseUrl: entry.baseUrl,
				models: [],
				subscriptionContextWindow: value * 1000,
			};
			await (provider ? update(input) : add(input));
		} catch {
			// 由设置页统一显示 store.error，保留未保存的输入。
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
			<div className="min-w-0 flex-1 basis-40">
				<div className="text-ui-12 font-medium text-ink">{entry.label}</div>
				<div className="mt-1 flex items-center gap-1.5 text-ui-11 text-ink-faint">
					<span className={`size-1.5 rounded-full ${enabled ? "bg-emerald-500" : "bg-ink-faint/40"}`} />
					{enabled ? (zh ? "已启用" : "Enabled") : zh ? "未启用" : "Disabled"}
					<span className={valid ? "" : "font-medium text-red-600"}>{range}</span>
				</div>
			</div>
			{conflict ? (
				<p className="text-ui-11 text-ink-dim">
					{zh ? "该 ID 已由其他 Provider 使用" : "Another provider uses this ID"}
				</p>
			) : (
				<div className="flex flex-wrap items-center gap-2 text-ui-11">
					<label className="flex items-center gap-1.5 text-ink-dim">
						{zh ? "上下文" : "Context"}
						<span className="flex items-center rounded-lg border border-border px-2 py-1.5 focus-within:border-ink-faint">
							<input
								type="text"
								inputMode="numeric"
								disabled={blocked}
								value={draft}
								onChange={(event) => setDraft(event.target.value.trim().replace(/k$/i, ""))}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.nativeEvent.isComposing && enabled) {
										event.preventDefault();
										void commit();
									}
								}}
								aria-label={`${entry.label} ${zh ? "上下文窗口" : "context window"} (${range})`}
								aria-invalid={!valid}
								className="w-10 bg-transparent text-right text-ui-12 text-ink tabular-nums outline-none"
							/>
							<span className="ml-1 text-ink-faint">K</span>
						</span>
					</label>
					<button
						type="button"
						className="text-ink-dim hover:text-ink disabled:opacity-40"
						disabled={blocked || draft === String(DEFAULT_K)}
						onClick={() => setDraft(String(DEFAULT_K))}
					>
						{zh ? "恢复 256K" : "Reset to 256K"}
					</button>
					<button
						type="button"
						className={`${actionClass} bg-ink text-on-ink enabled:hover:opacity-85`}
						disabled={!canSave}
						onClick={() => void commit()}
					>
						{enabled ? t("common.save") : zh ? "启用" : "Enable"}
					</button>
					{enabled && (
						<button
							type="button"
							className={`${actionClass} text-ink-dim hover:bg-hover hover:text-ink`}
							disabled={blocked}
							onClick={() => void commit(true)}
						>
							{zh ? "停用" : "Disable"}
						</button>
					)}
				</div>
			)}
		</div>
	);
}
