import type { ChannelSubscriptionsSnapshot } from "./channel-subscriptions";
import type {
	ExtensionDialogRequest,
	ExtensionDialogResolved,
	ExtensionEditorTextEvent,
	ExtensionNotifyEvent,
} from "./extension-dialog";
import { APP_CHANNELS, STORAGE_STARTUP_CHANNELS } from "./ipc/app-channels";
import type { AnyChannelDef, ChannelScope } from "./ipc/channel";
import {
	EXTENSION_DIALOG_CHANNELS,
	MCP_CHANNELS,
	PACKAGES_CHANNELS,
	UI_PLUGINS_CHANNELS,
} from "./ipc/extension-channels";
import { LAN_CHANNELS, REMOTE_CHANNELS } from "./ipc/remote-channels";
import { SESSION_CHANNELS } from "./ipc/session-channels";
import { SETTINGS_CHANNELS } from "./ipc/settings-channels";
import { WENYOU_CHANNELS, WENYOU_DESKTOP_CHANNELS } from "./ipc/wenyou-channels";
import type { McpServersChangedPayload } from "./mcp";
import type { RemoteCatalogSnapshot, RemoteConnectionStatus } from "./remote-types";
import type {
	PermissionRequest,
	PermissionResolved,
	SessionEventEnvelope,
	TrustRequest,
	TrustResolved,
} from "./session";
import type { LoginEventPayload } from "./settings";
import type { StorageStartupState } from "./storage-startup";
import type { UiPluginsEventPayload } from "./ui-plugins";
import type { UpdateState } from "./update";
import type { WenyouCanvasEvent } from "./wenyou";

export * from "./ipc/channel";
export {
	APP_CHANNELS,
	EXTENSION_DIALOG_CHANNELS,
	LAN_CHANNELS,
	MCP_CHANNELS,
	PACKAGES_CHANNELS,
	REMOTE_CHANNELS,
	SESSION_CHANNELS,
	SETTINGS_CHANNELS,
	STORAGE_STARTUP_CHANNELS,
	UI_PLUGINS_CHANNELS,
	WENYOU_CHANNELS,
	WENYOU_DESKTOP_CHANNELS,
};

/**
 * IPC invoke 通道单一事实源（D5）：key（= PiApi 方法名）→ 通道字符串 + 参数/返回类型。
 *
 * 约定：
 * - 参数统一「单对象」形态（无参通道 args = void）；main→renderer 单向事件通道不在此表
 *   （见下方 SUBSCRIPTION_TABLE，send-only 无 invoke 返回语义）
 * - ch("domain:action")<{...args}, Ret>()：通道字面量只写一次，运行时包含执行域、读/变更分类与参数校验
 * - main 侧经 registerInvokeHandlers(子表, handlers) 注册；preload 对 CHANNEL_TABLE 循环注册
 */
export const CHANNEL_TABLE = {
	...STORAGE_STARTUP_CHANNELS,
	...REMOTE_CHANNELS,
	...SESSION_CHANNELS,
	...SETTINGS_CHANNELS,
	...PACKAGES_CHANNELS,
	...MCP_CHANNELS,
	...APP_CHANNELS,
	...LAN_CHANNELS,
	...EXTENSION_DIALOG_CHANNELS,
	...UI_PLUGINS_CHANNELS,
	...WENYOU_CHANNELS,
	...WENYOU_DESKTOP_CHANNELS,
} as const;

export type ChannelTable = typeof CHANNEL_TABLE;

/** invoke API 形状推导（表 key = PiApi 方法名；void 参数 → 零参调用） */
export type InvokeApi<T extends Record<string, AnyChannelDef>> = {
	[K in keyof T]: T[K]["args"] extends void
		? () => Promise<T[K]["ret"]>
		: (args: T[K]["args"]) => Promise<T[K]["ret"]>;
};

/** main 侧 handler 形状（handler 构造点 satisfies 校验 args/ret） */
export type InvokeHandlers<T extends Record<string, AnyChannelDef>> = {
	[K in keyof T]: T[K]["args"] extends void
		? () => T[K]["ret"] | Promise<T[K]["ret"]>
		: (args: T[K]["args"]) => T[K]["ret"] | Promise<T[K]["ret"]>;
};

/** 表 → 通道字符串映射（值维度） */
function channelsFromTable<T extends Record<string, AnyChannelDef>>(
	table: T,
): { [K in keyof T]: T[K]["channel"] } {
	return Object.fromEntries(Object.entries(table).map(([key, def]) => [key, def.channel])) as {
		[K in keyof T]: T[K]["channel"];
	};
}

/** Payload is a type-only slot like invoke args/ret; void requires an explicit runtime marker. */
function subscription<P, S extends ChannelScope = "environment">(scope: S = "environment" as S) {
	return <const A extends string, const C extends string>(
		alias: A,
		channel: C,
		...noPayload: [P] extends [ReturnType<() => void>] ? [true] : []
	) =>
		({ alias, channel, scope, noPayload: noPayload[0] ?? false }) as {
			alias: A;
			channel: C;
			payload: P;
			scope: S;
			noPayload: boolean;
		};
}

/** Sole subscription definition: API key + explicit legacy alias + channel + payload type. */
export const SUBSCRIPTION_TABLE = {
	onSessionCatalogChanged: subscription<import("./session-catalog").SessionCatalogChange>()(
		"SessionCatalogChanged",
		"session:catalogChanged",
	),
	onTaskNotificationClick: subscription<import("./task-notifications").TaskNotificationClick, "desktop">(
		"desktop",
	)("TaskNotificationClick", "notifications:clicked"),
	onStorageStartup: subscription<StorageStartupState, "desktop">("desktop")(
		"StorageStartup",
		"storageStartup:changed",
	),
	onRemoteCatalog: subscription<RemoteCatalogSnapshot, "desktop">("desktop")(
		"RemoteCatalog",
		"remote:catalogChanged",
	),
	onRemoteConnectionStatus: subscription<RemoteConnectionStatus, "desktop">("desktop")(
		"RemoteConnectionStatus",
		"remote:statusChanged",
	),
	onProviderLoginEvent: subscription<LoginEventPayload>()("SettingsLoginEvent", "settings:loginEvent"),
	onMcpServersChanged: subscription<McpServersChangedPayload>()("McpServersChanged", "mcp:serversChanged"),
	onChannelSubscriptionsChanged: subscription<ChannelSubscriptionsSnapshot>()(
		"ChannelSubscriptionsChanged",
		"channel:subscriptionsChanged",
	),
	onUiPluginsEvent: subscription<UiPluginsEventPayload, "desktop">("desktop")(
		"UiPluginsEvent",
		"uiPlugins:event",
	),
	onQuitRequested: subscription<void, "desktop">("desktop")("QuitRequested", "app:quit-requested", true),
	onUpdateEvent: subscription<UpdateState, "desktop">("desktop")("UpdateEvent", "update:event"),
	onEvent: subscription<SessionEventEnvelope>()("Event", "pi:event"),
	onPermissionRequest: subscription<PermissionRequest>()("PermissionRequest", "pi:permission-request"),
	onPermissionResolved: subscription<PermissionResolved>()("PermissionResolved", "pi:permission-resolved"),
	onTrustResolved: subscription<TrustResolved>()("TrustResolved", "pi:trustResolved"),
	onTrustRequest: subscription<TrustRequest>()("TrustRequest", "pi:trust-request"),
	onExtensionDialogRequest: subscription<ExtensionDialogRequest>()(
		"ExtensionDialogRequest",
		"pi:extension-dialog-request",
	),
	onExtensionDialogResolved: subscription<ExtensionDialogResolved>()(
		"ExtensionDialogResolved",
		"pi:extension-dialog-resolved",
	),
	onExtensionNotify: subscription<ExtensionNotifyEvent>()("ExtensionNotify", "pi:extension-notify"),
	onExtensionEditorText: subscription<ExtensionEditorTextEvent>()(
		"ExtensionEditorText",
		"pi:extension-editor-text",
	),
	onWenyouCanvasEvent: subscription<WenyouCanvasEvent>()("WenyouCanvasEvent", "wenyou:canvasEvent"),
} as const;

export type SubscriptionApi<T extends Record<string, { payload: unknown }>> = {
	[K in keyof T]: (
		cb: T[K]["payload"] extends void ? () => void : (payload: T[K]["payload"]) => void,
	) => () => void;
};
export type SubscriptionChannel = (typeof SUBSCRIPTION_TABLE)[keyof typeof SUBSCRIPTION_TABLE]["channel"];
export type SubscriptionPayload<C extends SubscriptionChannel> = {
	[K in keyof typeof SUBSCRIPTION_TABLE as (typeof SUBSCRIPTION_TABLE)[K]["channel"]]: (typeof SUBSCRIPTION_TABLE)[K]["payload"];
}[C];

const EVENT_CHANNELS = Object.fromEntries(
	Object.values(SUBSCRIPTION_TABLE).map((def) => [def.alias, def.channel]),
) as {
	[K in keyof typeof SUBSCRIPTION_TABLE as (typeof SUBSCRIPTION_TABLE)[K]["alias"]]: (typeof SUBSCRIPTION_TABLE)[K]["channel"];
};

/** 全通道字符串常量：main→renderer 事件通道 + 表化 invoke（key = PiApi 方法名） */
export const IpcChannels = Object.freeze({
	...EVENT_CHANNELS,
	...channelsFromTable(CHANNEL_TABLE),
});
