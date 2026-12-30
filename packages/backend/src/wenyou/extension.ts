import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { WenyouWeightMode } from "@percho/shared";
import { registerArtifactTools } from "./extension-artifact-tools";
import { registerEvidenceTools } from "./extension-evidence-tools";
import { registerMapWorldTools } from "./extension-map-world-tools";
import type { WenyouToolContext } from "./extension-tool-context";
import type { WenyouService } from "./service";

export interface WenyouExtensionOptions {
	service: WenyouService;
	cwd: string;
	getWeightMode?: () => WenyouWeightMode;
}

/**
 * 司命 (Siming) 核心内联扩展：
 * - 注册文游专职工具（采集/回查/记忆/局势书/国策.docx生成/双屏地图/地图快照核账/按需初始化）
 * - 在文游工作区内通过 before_agent_start 单调 Append-only 注入 <=80 字极简态势头（仅首次或变化时追加，保护 100% 前缀缓存）
 */
export function makeWenyouExtension(options: WenyouExtensionOptions): InlineExtension {
	const { service, cwd, getWeightMode } = options;

	return {
		name: "wenyou",
		factory: (pi) => {
			let activeSessionId: string | undefined;
			let lastInjectedStatus: string | undefined;

			const currentWeightMode = (): WenyouWeightMode => (getWeightMode?.() === "heavy" ? "heavy" : "light");

			pi.on("session_start", (_event, ctx) => {
				activeSessionId = ctx.sessionManager.getSessionId();
				lastInjectedStatus = undefined;
				try {
					const branch = ctx.sessionManager.getBranch?.() ?? [];
					for (let i = branch.length - 1; i >= 0; i -= 1) {
						const entry = branch[i] as
							| { type?: unknown; customType?: unknown; content?: unknown }
							| undefined;
						if (
							entry?.type === "custom_message" &&
							entry.customType === "wenyou-workspace-status" &&
							typeof entry.content === "string"
						) {
							lastInjectedStatus = entry.content;
							break;
						}
					}
				} catch {
					// ignore if sessionManager stub has no getBranch
				}
			});

			pi.on("session_shutdown", () => {
				activeSessionId = undefined;
				lastInjectedStatus = undefined;
			});

			pi.on("session_compact", () => {
				lastInjectedStatus = undefined;
			});

			pi.on("session_tree", () => {
				lastInjectedStatus = undefined;
			});

			const session: WenyouToolContext = {
				service,
				cwd,
				currentWeightMode,
				get activeSessionId() {
					return activeSessionId;
				},
			};
			registerEvidenceTools(pi, session);
			registerArtifactTools(pi, session);
			registerMapWorldTools(pi, session);

			// 单调 Append-only 极简态势感知（仅首次发言或态势变化时通过 before_agent_start 持久化追加 <=80 字单行头，绝不破坏前缀缓存）
			pi.on("before_agent_start", async (_event, ctx) => {
				try {
					const workDir = ctx.cwd || cwd;
					const statusLine = await service.readLightweightStatusLine(workDir);
					if (!statusLine || statusLine === lastInjectedStatus) return;
					lastInjectedStatus = statusLine;
					return {
						message: {
							customType: "wenyou-workspace-status",
							content: statusLine,
							display: false,
						},
					};
				} catch {
					// 态势注入失败绝不阻断正常对话
				}
			});
		},
	};
}
