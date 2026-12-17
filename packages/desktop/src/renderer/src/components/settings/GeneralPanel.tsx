import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { resolveWenyouWeightMode, useSettingsStore, type WenyouWeightMode } from "../../stores/settings";
import { HOVER_PREVIEW_DELAYS, useHoverPreviewStore } from "../../stores/wenyou-hover-preview";
import { NtqqConfigSection } from "../onboarding/NtqqConfigSection";
import { Switch } from "../ui/Switch";
import { CacheWarmingSettings } from "./CacheWarmingSettings";
import { HintIcon } from "./HintIcon";
import { SettingsSwitchRow } from "./SettingsSwitchRow";
import { TaskNotificationSettings } from "./TaskNotificationSettings";

function HoverPreviewSettings() {
	const { hoverPreviewEnabled, hoverPreviewDelayMs, setHoverPreviewEnabled, setHoverPreviewDelayMs } =
		useHoverPreviewStore();
	return (
		<section className="flex flex-col gap-1.5" aria-label="悬停原话预览">
			<div className="flex items-center justify-between gap-4">
				<h3 className="text-ui-13 font-medium text-ink">悬停原话预览</h3>
				<Switch
					aria-label="悬停原话预览"
					checked={hoverPreviewEnabled}
					onCheckedChange={setHoverPreviewEnabled}
				/>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="text-ui-11 text-ink-faint">在工作台悬停，蓄力后显示本地群聊原话。检索消耗 0 Token。</p>
				<fieldset
					aria-label="蓄力时长"
					disabled={!hoverPreviewEnabled}
					className="inline-flex gap-0.5 rounded-lg bg-hover p-0.5 text-ui-12 disabled:opacity-50"
				>
					{HOVER_PREVIEW_DELAYS.map((ms) => (
						<button
							key={ms}
							type="button"
							aria-pressed={ms === hoverPreviewDelayMs}
							onClick={() => setHoverPreviewDelayMs(ms)}
							className="rounded-md px-2 py-1 text-ink-dim enabled:hover:text-ink aria-pressed:bg-surface aria-pressed:text-ink aria-pressed:shadow-soft"
						>
							{ms / 1000}s
						</button>
					))}
				</fieldset>
			</div>
		</section>
	);
}

/** 通用设置面板（中文单一界面；上下文蒸发为内置常开策略，不提供开关） */
export function GeneralPanel() {
	const t = useT();
	const environment = useEnvironment();
	const closeSettings = useSettingsStore((s) => s.setOpen);
	const channelWatchEnabled = useSettingsStore((s) => s.channelWatchEnabled);
	const setChannelWatchEnabled = useSettingsStore((s) => s.setChannelWatchEnabled);
	const modelPrefs = useSettingsStore((s) => s.modelPrefs);
	const setWenyouWeightMode = useSettingsStore((s) => s.setWenyouWeightMode);
	const weightMode = resolveWenyouWeightMode(modelPrefs);

	const handleWeightMode = (mode: WenyouWeightMode) => {
		if (mode === weightMode) return;
		void setWenyouWeightMode(mode);
	};

	return (
		<div className="flex flex-col gap-6">
			<section className="flex flex-col gap-1.5" aria-label={t("settings.wenyouWeightMode")}>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex min-w-0 items-center gap-1.5">
						<h3 className="text-ui-13 font-medium text-ink">{t("settings.wenyouWeightMode")}</h3>
						<HintIcon label={t("settings.wenyouWeightModeHint")} />
					</div>
					<div
						role="radiogroup"
						aria-label={t("settings.wenyouWeightMode")}
						className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-hover p-0.5 text-ui-12"
					>
						{(
							[
								{ value: "light", label: t("settings.wenyouWeightModeLight") },
								{ value: "heavy", label: t("settings.wenyouWeightModeHeavy") },
							] as const
						).map((opt) => {
							const active = weightMode === opt.value;
							return (
								<button
									key={opt.value}
									type="button"
									role="radio"
									aria-checked={active}
									onClick={() => handleWeightMode(opt.value)}
									className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
										active ? "bg-surface text-ink shadow-soft" : "text-ink-dim hover:text-ink"
									}`}
								>
									{opt.label}
								</button>
							);
						})}
					</div>
				</div>
				<p className="text-ui-11 text-ink-faint">{t("settings.wenyouWeightModeNote")}</p>
			</section>
			<TaskNotificationSettings />
			<CacheWarmingSettings />
			<SettingsSwitchRow
				title={t("settings.channelWatch")}
				hint={t("settings.channelWatchHint")}
				checked={channelWatchEnabled === true}
				disabled={channelWatchEnabled === null}
				onCheckedChange={(enabled) => void setChannelWatchEnabled(enabled)}
			/>
			<HoverPreviewSettings />
			{environment.kind === "local" && (
				<div className="border-t border-border pt-5">
					<NtqqConfigSection showReopenOnboarding onReopenOnboarding={() => closeSettings(false)} />
				</div>
			)}
		</div>
	);
}
