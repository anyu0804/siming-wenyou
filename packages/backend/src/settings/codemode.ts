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
