// Antigravity CLI headless protocol. Keep the catalog local and never probe the CLI on import.
// https://antigravity.google/docs/cli/headless/
function family(id: string, name: string, low: boolean, xhigh: boolean) {
	return {
		id,
		name,
		input: ["text"] as "text"[],
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: low ? "low" : null,
			medium: "medium",
			high: "high",
			xhigh: xhigh ? "xhigh" : null,
			max: null,
		},
		contextWindow: 256000,
		maxTokens: 16384,
	};
}

export const geminiModels = [
	family("gemini-4-neon", "Gemini Neon", true, true),
	family("gemini-helium", "Gemini Helium", true, true),
	family("gemini-4-carbon", "Gemini Carbon", true, false),
	family("gemini-4-argon", "Gemini Argon", false, false),
	family("gemini-3.8-flash", "Gemini 3.8 Flash", false, false),
	family("gemini-3.7-flash", "Gemini 3.7 Flash", false, false),
];

// Only Siming may execute tools. Apply these denials to this invocation alone.
const localPolicy = JSON.stringify({
	permissions: {
		deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
	},
});

export function geminiRequest(id: string, effort: string | undefined, prompt: string, schemaPath: string) {
	const model = geminiModels.find((entry) => entry.id === id);
	if (!model) throw new Error("请选择列表中的 Gemini 模型。");
	const level = effort ?? "high";
	if (!Object.values(model.thinkingLevelMap).includes(level))
		throw new Error("当前 Gemini 模型不支持这个思考档位。");
	return {
		args: [
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--json-schema",
			schemaPath,
			"--mode",
			"default",
			"--sandbox",
			"--disable-slash-commands",
			"--settings",
			localPolicy,
			"--model",
			`${id}-${level}`,
		],
		stdin: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
	};
}

function tokens(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function parseGeminiResult(line: string) {
	if (!line.trim()) return undefined;
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		throw new Error("Antigravity CLI 返回了无法识别的事件。");
	}
	if (typeof event?.event !== "string") throw new Error("Antigravity CLI 事件格式不完整。");
	const step = event.step_update;
	if (
		step?.step_type === "tool" ||
		step?.tool_name ||
		step?.tool_info ||
		step?.subagent_info ||
		event.event === "tool" ||
		event.event === "control_request"
	)
		throw new Error("Gemini 请求了原生工具，已中止。请通过司命审批并执行工具。");
	if (event.event === "init" && event.init?.permission_mode === "always-proceed")
		throw new Error("Antigravity CLI 未启用权限审核，已中止。");
	if (event.event === "error") throw new Error("Antigravity CLI 返回错误，请检查登录和模型权限。");
	if (event.event !== "result") return undefined;
	const result = event.result;
	if (result?.status !== "SUCCESS" || result.error) {
		const error = typeof result?.error === "string" ? result.error : "";
		if (/quota|rate.limit|429|resource_exhausted/i.test(error)) throw new Error("Gemini 额度或速率受限。");
		if (/authentication required|unauthorized|sign in|login|401/i.test(error))
			throw new Error("请先在 Antigravity CLI 中登录。");
		throw new Error("Gemini 未完成请求，请检查模型权限和连接。");
	}
	// --json-schema returns an object in structured_output. Older versions may only return response.
	const reply = result.structured_output ?? result.response;
	const text = typeof reply === "string" ? reply.trim() : JSON.stringify(reply);
	if (!text) throw new Error("Gemini 没有返回有效回复。");
	const finalText = /^```(?:json)?\s*([\s\S]+?)\s*```$/i.exec(text)?.[1] ?? text;
	const usage = result.usage;
	return {
		finalText,
		usage: {
			input_tokens: tokens(usage?.input_tokens),
			output_tokens: tokens(usage?.output_tokens),
			cached_input_tokens: tokens(usage?.cache_read_tokens),
			reasoning_output_tokens: tokens(usage?.thinking_tokens),
		},
	};
}
