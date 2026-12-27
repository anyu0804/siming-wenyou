import type { ModelRuntime, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { geminiProvider, resolveCli, streamSimple } from "./cli";
import { codexModels, codexProvider, queryCodex } from "./codex";
import { geminiModels } from "./gemini";

export const DEFAULT_SUBSCRIPTION_WINDOW = 256000;
const codexUrl = "local://codex-cli";
const geminiUrl = "local://antigravity-cli";

// Offline seed only. The Codex catalog can be refreshed by model/list. No prompt is sent.
function initialCodexModels() {
	const ids = [
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.1-terra",
		"gpt-6.1-sol",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-5.6-luna",
	];
	return codexModels(
		ids.map((model, i) => ({
			model,
			isDefault: i === 0,
			displayName: model
				.replace("gpt-", "GPT-")
				.replace(/-([a-z])([a-z]+)$/, (_, first: string, tail: string) => " " + first.toUpperCase() + tail),
			supportedReasoningEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
				...(model.endsWith("-luna") ? [] : ["ultra"]),
				...(i === 0 ? ["persistent"] : []),
			].map((reasoningEffort) => ({ reasoningEffort })),
		})),
	);
}

export function subscriptionEntry(id: string, contextWindow = DEFAULT_SUBSCRIPTION_WINDOW) {
	if (id !== codexProvider && id !== geminiProvider) throw new Error("未知的订阅来源。");
	const codex = id === codexProvider;
	return {
		name: codex ? "Codex CLI（ChatGPT 订阅）" : "Gemini（Antigravity 订阅）",
		api: id,
		baseUrl: codex ? codexUrl : geminiUrl,
		// Non-secret Pi configuration marker. Authentication is owned by the official CLI.
		apiKey: "local-cli-no-api-key",
		models: (codex ? initialCodexModels() : geminiModels).map((m) => ({ ...m, contextWindow })),
	};
}

export async function syncSubscriptions(runtime: ModelRuntime, only?: string, window?: number | null) {
	for (const id of [codexProvider, geminiProvider]) {
		if (only && id !== only) continue;
		if (window === null) {
			runtime.unregisterProvider(id);
			continue;
		}
		const url = id === codexProvider ? codexUrl : geminiUrl;
		const configured = runtime.getModels(id).filter((m) => m.api === id && m.baseUrl === url);
		if (!configured.length) continue;
		const contextWindow = window ?? configured[0]!.contextWindow;
		if (id === geminiProvider) {
			// No catalog or login probe, even when Settings is opened.
			runtime.registerProvider(id, { api: id, streamSimple });
			continue;
		}
		let catalog: ProviderModelConfig[] = configured.map((m) => ({ ...m, contextWindow }));
		runtime.registerProvider(id, {
			api: id,
			baseUrl: url,
			streamSimple,
			async refreshModels(context) {
				if (!context.allowNetwork) {
					const stored = context.stored?.models.filter(
						(m) => m.provider === id && m.api === id && m.baseUrl === url && (!m.type || m.type === "chat"),
					);
					if (stored?.length) catalog = stored.map((m) => ({ ...m, contextWindow }));
					return catalog;
				}
				const next = await queryCodex(await resolveCli(context.signal), context.signal);
				const models = next.map((m) => ({ ...m, api: id, provider: id, baseUrl: url, contextWindow }));
				if (await context.publish({ persist: { models, checkedAt: Date.now() } })) catalog = models;
				return catalog;
			},
		});
	}
	if (only) await runtime.refresh({ allowNetwork: false, providers: [only] });
}
