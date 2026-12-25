import { CHANNEL_TABLE, type DesktopApi, type PiApi, SUBSCRIPTION_TABLE } from "@percho/shared";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { createEnvironmentApi } from "./environment-api";
import { installRemoteEventGate } from "./remote-event-gate";

installRemoteEventGate(ipcRenderer, false);

/** Invoke remains independent: single-object args pass through unchanged. */
const invokeApi = Object.fromEntries(
	Object.entries(CHANNEL_TABLE)
		.filter(([, def]) => def.scope === "desktop")
		.map(([key, def]) => [key, (args: unknown) => ipcRenderer.invoke(def.channel, args)]),
) as unknown as DesktopApi;

/** Each subscription owns exactly the listener removed by its returned unsubscribe function. */
const subscriptionApi = Object.fromEntries(
	Object.entries(SUBSCRIPTION_TABLE)
		.filter(([, def]) => def.scope === "desktop")
		.map(([key, def]) => [
			key,
			(cb: (...args: unknown[]) => void) => {
				const listener = (_event: unknown, payload: unknown, _source?: unknown) => {
					if (def.noPayload) cb();
					else cb(payload);
				};
				ipcRenderer.on(def.channel, listener);
				return () => ipcRenderer.removeListener(def.channel, listener);
			},
		]),
) as unknown as DesktopApi;

const api: PiApi = {
	forEnvironment: (environment) => createEnvironmentApi(ipcRenderer, environment),
	platform: process.platform,
	getPathForFile: (file) => webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),
	...invokeApi,
	...subscriptionApi,
	// Never allow the page to turn a caller-supplied path into a readable chat export.
	wenyouPickChatExport: async (args) => {
		if (args === undefined) return invokeApi.wenyouPickChatExport();
		if (!Array.isArray(args.files) || !args.files.length) throw new Error("请拖入本机聊天记录文件");
		const files = Array.from(args.files, (file) => {
			const path = webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]);
			if (!path) throw new Error("无法读取拖入的文件，请点击选择");
			return path;
		});
		return invokeApi.wenyouPickChatExport({ files });
	},
};
contextBridge.exposeInMainWorld("pi", api);
