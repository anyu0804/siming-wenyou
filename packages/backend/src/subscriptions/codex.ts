import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const codexProvider = "siming-codex-cli";
const levels = ["low", "medium", "high", "xhigh", "max"] as const;
const presets = ["ultra", "persistent"] as const;
const defaultId = "codex-cli-default";
const slug = /^gpt-[a-z0-9_.-]+$/i;

export interface CodexEntry {
	model: string;
	displayName?: string;
	isDefault?: boolean;
	hidden?: boolean;
	supportedReasoningEfforts: { reasoningEffort: string }[];
}

/** model/list reports more efforts than the installed Pi slider can represent.
 * Keep the common efforts literal and expose the two extra ones as named, locked presets. */
export function codexModels(entries: CodexEntry[]): ProviderModelConfig[] {
	const models: ProviderModelConfig[] = [];
	const extra: ProviderModelConfig[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const id = entry.model;
		if (entry.hidden || !slug.test(id) || seen.has(id)) continue;
		const supported = new Set(entry.supportedReasoningEfforts.map((option) => option.reasoningEffort));
		const name = entry.displayName?.trim() || id;
		const common = {
			input: ["text"] as "text"[],
			reasoning: true,
			contextWindow: 256000,
			maxTokens: 16384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const regular = levels.filter((level) => supported.has(level));
		if (!regular.length) continue;
		seen.add(id);
		const thinkingLevelMap = {
			off: null,
			minimal: null,
			...Object.fromEntries(levels.map((level) => [level, supported.has(level) ? level : null])),
		};
		models.push({ ...common, id, name, thinkingLevelMap });
		if (entry.isDefault) {
			// Do not break existing conversations saved before explicit model selection.
			models.unshift({ ...common, id: defaultId, name: "Codex CLI · 跟随默认模型", thinkingLevelMap });
		}
		for (const preset of presets) {
			if (!supported.has(preset)) continue;
			const label = preset === "ultra" ? "Ultra" : "Persistent";
			extra.push({
				...common,
				id: id + "@" + preset,
				name: name + " · " + label,
				thinkingLevelMap: {
					off: null,
					minimal: null,
					low: null,
					medium: null,
					high: null,
					xhigh: null,
					max: preset,
				},
			});
		}
	}
	if (!models.length) throw new Error("Codex 没有返回可选 GPT 模型。");
	if (!models.some((m) => m.id === defaultId)) {
		models.unshift({ ...models[0]!, id: defaultId, name: "Codex CLI · 跟随默认模型" });
	}
	return [...models, ...extra];
}

export function codexSelection(
	id: string,
	level: string | undefined,
	map?: Record<string, string | null | undefined>,
) {
	const [model = "", preset, ...rest] = id.split("@");
	const followDefault = id === defaultId;
	if ((!followDefault && !slug.test(model)) || rest.length) throw new Error("未知的 Codex 模型。");
	if (preset !== undefined) {
		if (!presets.some((x) => x === preset) || map?.max !== preset) throw new Error("无效的 Codex 预设。");
		return ["--model", model, "--effort", preset];
	}
	const args = followDefault ? [] : ["--model", model];
	if (level === undefined) return args;
	if (!levels.some((x) => x === level) || map?.[level] === null)
		throw new Error("该 GPT 模型不支持所选思考档位。");
	return [...args, "--effort", level];
}

export function cliEnv() {
	const env = { ...process.env };
	for (const key of [
		"CODEX_API_KEY",
		"OPENAI_API_KEY",
		"OPENAI_BASE_URL",
		"CODEX_THREAD_ID",
		"CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"GOOGLE_GENAI_USE_VERTEXAI",
	])
		delete env[key];
	return env;
}

// Only initialize + model/list. No thread/start, prompt, permission grant, or auth-file access.
export async function queryCodex(executable: string, parent: AbortSignal) {
	const signal = AbortSignal.any([parent, AbortSignal.timeout(11_000)]);
	signal.throwIfAborted();
	const proc = spawn(executable, ["app-server", "--stdio"], {
		cwd: tmpdir(),
		env: cliEnv(),
		windowsHide: true,
		signal,
	});
	const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
	const entries: CodexEntry[] = [];
	const send = (method: string, id: number | undefined, params: object) =>
		proc.stdin.write(JSON.stringify({ method, id, params }) + "\n");
	let rpc = 1;
	let failed = false;
	proc.on("error", () => {
		failed = true;
		lines.close();
	});
	proc.stdin.on("error", () => {
		failed = true;
		lines.close();
	});
	proc.stderr.resume();
	try {
		send("initialize", rpc, { clientInfo: { name: "siming", title: "Siming", version: "0.5.6" } });
		for await (const line of lines) {
			const event = JSON.parse(line);
			if (event.id !== rpc) continue;
			if (event.error || failed) break;
			if (rpc === 1) send("initialized", undefined, {});
			else {
				if (!Array.isArray(event.result?.data)) break;
				entries.push(...event.result.data);
				if (!event.result.nextCursor) return codexModels(entries);
				if (rpc >= 12) break;
			}
			send("model/list", ++rpc, { limit: 100, includeHidden: false, cursor: event.result?.nextCursor });
		}
		throw new Error("无法刷新 Codex 模型目录，保留上次列表。");
	} finally {
		lines.close();
		proc.stdin.end();
		proc.kill();
	}
}
