import { LAN_CHANNELS } from "@percho/shared";
import type { DesktopLanService } from "../lan-service";
import { registerInvokeHandlers } from "./invoke";

/**
 * LAN 观察域 IPC：状态读取 + 启停 + 远程控制二级开关。
 * 全部走 desktop scope（本机服务；远端环境不参与），实现体集中在 DesktopLanService。
 */
export function registerLanIpc(lanService: DesktopLanService): void {
	registerInvokeHandlers(LAN_CHANNELS, {
		lanGetStatus: async () => lanService.getStatus(),
		lanSetEnabled: async ({ enabled }) => lanService.setEnabled(enabled),
		lanSetRemoteControl: async ({ enabled }) => lanService.setRemoteControl(enabled),
	});
}
