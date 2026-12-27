import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { codexProvider, codexSelection } from "../src/subscriptions/codex";
import { geminiRequest, parseGeminiResult } from "../src/subscriptions/gemini";
import { subscriptionEntry, syncSubscriptions } from "../src/subscriptions/provider";

it("keeps the selected context across offline registry refresh, stale catalogs and restarts", async () => {
	const dir = await mkdtemp(join(tmpdir(), "siming-subscription-"));
	try {
		const opts = {
			authPath: join(dir, "auth.json"),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		};
		const persist = (size?: number) =>
			writeFile(
				opts.modelsPath,
				JSON.stringify({ providers: { [codexProvider]: subscriptionEntry(codexProvider, size) } }),
			);
		const start = async () => {
			const runtime = await ModelRuntime.create(opts);
			await syncSubscriptions(runtime);
			await runtime.refresh({ allowNetwork: false, providers: [codexProvider] });
			return runtime;
		};
		await persist();
		const rt = await start();
		const model = "gpt-6.3-astra";
		expect(rt.getModel(codexProvider, model)?.contextWindow).toBe(256000);
		expect(rt.getProviderAuthStatus(codexProvider).configured).toBe(true);
		const stale = rt.getModels(codexProvider).map((m) => ({ ...m, contextWindow: 128000 }));
		await writeFile(opts.modelsStorePath, JSON.stringify({ [codexProvider]: { models: stale } }));
		await persist(512000);
		await rt.refresh({ allowNetwork: false });
		await syncSubscriptions(rt, codexProvider, 512000);
		expect(rt.getModel(codexProvider, model)?.contextWindow).toBe(512000);
		const cold = await start();
		const preset = cold.getModel(codexProvider, model + "@ultra")!;
		expect(preset.contextWindow).toBe(512000);
		expect(codexSelection(preset.id, "max", preset.thinkingLevelMap)).toEqual([
			"--model",
			model,
			"--effort",
			"ultra",
		]);
		await writeFile(opts.modelsPath, "{}");
		await rt.refresh({ allowNetwork: false });
		await syncSubscriptions(rt, codexProvider, null);
		expect(rt.getModels(codexProvider)).toHaveLength(0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("uses offline Gemini protocol fixtures without starting the CLI", () => {
	const req = geminiRequest("gemini-4-neon", "xhigh", "虚构资料", "schema.json");
	expect(req.args.at(-1)).toBe("gemini-4-neon-xhigh");
	expect(req.args).not.toContain("虚构资料");
	expect(JSON.parse(req.stdin).message.content).toBe("虚构资料");
	const reply = { kind: "reply", text: "验收", tool: "", argumentsJson: "{}" };
	const data = parseGeminiResult(
		JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: reply } }),
	);
	expect(JSON.parse(data!.finalText)).toEqual(reply);
	expect(() => parseGeminiResult('{"event":"step_update","step_update":{"step_type":"tool"}}')).toThrow();
});
