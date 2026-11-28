import { join } from "node:path";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { JsonStore } from "../json-store";

function configStore(agentDir: string) {
	return new JsonStore<{ enabled?: boolean; only?: boolean }>({
		path: join(agentDir, "codemode.json"),
		defaultValue: () => ({}),
		parse: (raw) => {
			const value = JSON.parse(raw);
			if (!value || typeof value !== "object" || Array.isArray(value))
				throw new Error("Code Mode 配置必须是对象");
			return value;
		},
	});
}

export function readCodemodeEnabled(agentDir: string): boolean {
	return readCodemodeConfig(agentDir).enabled;
}

export function readCodemodeConfig(agentDir: string): { enabled: boolean; only: boolean } {
	const config = configStore(agentDir).readSync();
	return { enabled: config.enabled === true, only: config.only === true };
}

export async function writeCodemodeOnly(agentDir: string, only: boolean): Promise<void> {
	await configStore(agentDir).update((draft) => {
		draft.only = only;
	});
}

export async function writeCodemodeEnabled(agentDir: string, enabled: boolean): Promise<void> {
	await configStore(agentDir).update((draft) => {
		draft.enabled = enabled;
	});
}

const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

/**
 * 文游目录以非轻量（heavy）模式重开历史会话时的内置工具恢复修饰符：
 * 当旧会话曾在 light 模式落盘（transcript 的 system 消息仅记录 read/edit/write），SDK 的
 * `_restoreToolsFromTranscript` 不会自动重激活 `_baseToolDefinitions`；通过 `+name`/`-name`
 * 修饰符（而非字面白名单，避免触发 `_allowedTools` 误杀扩展工具）按当前生效的 `defaultTools`
 * 与 Windows 无 bash 回退策略补齐内置工具，同时尊重用户 `settings.json` 的自定义 `defaultTools`。
 */
export function buildHeavyRestoreToolModifiers(
	resolvedDefaultTools: readonly string[] | undefined,
	fallbackTools: readonly string[] | undefined,
): string[] | undefined {
	const base =
		resolvedDefaultTools !== undefined
			? [...resolvedDefaultTools]
			: ["read", "bash", "edit", "write", "grep", "find", "ls"];
	const replaceBash =
		fallbackTools !== undefined &&
		((fallbackTools.includes("powershell") && !fallbackTools.includes("bash")) ||
			(fallbackTools.includes("-bash") && fallbackTools.includes("+powershell")));

	const modifiers: string[] = [];
	const seen = new Set<string>();
	const push = (entry: string) => {
		if (!seen.has(entry)) {
			seen.add(entry);
			modifiers.push(entry);
		}
	};

	if (replaceBash) push("-bash");
	for (const name of base) {
		if (!BUILTIN_TOOL_NAMES.has(name)) continue;
		if (name === "bash" && replaceBash) {
			push("+powershell");
		} else {
			push(`+${name}`);
		}
	}
	return modifiers.length > 0 ? modifiers : undefined;
}

/** 无用户工具配置时补充只读辅助工具；保留显式选择，另应用 Code Mode 开关。 */
export function codemodeSessionOptions(
	settings: SettingsManager,
	agentDir: string,
	options?: { liteTools?: boolean },
) {
	const enabled = readCodemodeEnabled(agentDir);
	if (options?.liteTools) {
		// 文游轻量省流模式：内置工具精准收敛为 read/edit/write，不注入 +grep/+find/+ls
		// （同时避免国内无代理环境触发 grep/find 自动联网拉取 rg/fd 卡死），并卸载 bash/powershell。
		settings.applyOverrides({
			defaultTools: enabled ? ["read", "edit", "write", "codemode"] : ["read", "edit", "write"],
		});
		return {
			excludeTools: enabled
				? ["bash", "powershell", "grep", "find", "ls"]
				: ["codemode", "bash", "powershell", "grep", "find", "ls"],
		};
	}
	const defaults = settings.getDefaultTools();
	settings.applyOverrides({
		defaultTools: defaults
			? [...defaults.filter((name) => name !== "codemode"), ...(enabled ? ["codemode"] : [])]
			: ["+grep", "+find", "+ls", enabled ? "+codemode" : "-codemode"],
	});
	return { excludeTools: enabled ? undefined : ["codemode"] };
}
