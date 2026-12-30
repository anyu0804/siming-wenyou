import type { EnvironmentRef } from "../environment";
import type { LanStatus } from "../lan";
import type {
	MutationReceipt,
	RemoteAddCommand,
	RemoteAuthGuide,
	RemoteCatalogSnapshot,
	RemoteConnectionStatus,
	RemoteRecordCommand,
	RemoteRemoveCommand,
	RemoteSwitchCommand,
	RemoteTokenCommand,
	SshAliasDiscovery,
	SshPreflight,
} from "../remote-types";
import { input } from "../request-validation";
import { ch } from "./channel";

/** LAN 观察域：本机服务开关与远程控制开关 */
export const LAN_CHANNELS = {
	/** 读取局域网观察服务状态（URL/二维码只在启用并监听后提供） */
	lanGetStatus: ch("lan:getStatus", "desktop")<void, LanStatus>(),
	/** 启用或停止局域网只读观察服务；启用时轮换访问 token */
	lanSetEnabled: ch("lan:setEnabled", "desktop")<{ enabled: boolean }, LanStatus>(),
	/** 远程控制二级开关（独立于观察开关；未开观察时允许配置但不生效） */
	lanSetRemoteControl: ch("lan:setRemoteControl", "desktop")<{ enabled: boolean }, LanStatus>(),
} as const;

/** Each control action is bound to the observed desktop epoch, slot and saved target. */
const remoteRecordRules = {
	epoch: input.id,
	generation: input.nonNegativeInt,
	connectionId: input.id,
};

/** Desktop-owned connection control; never forwarded to a remote business handler. */
export const REMOTE_CHANNELS = {
	remoteListSshAliases: ch("remote:listSshAliases", "desktop")<void, SshAliasDiscovery>(),
	remoteAuthGuide: ch("remote:authGuide", "desktop")<{ environment: EnvironmentRef }, RemoteAuthGuide>(),
	remoteGetCatalog: ch("remote:catalog", "desktop")<void, RemoteCatalogSnapshot>(),
	remoteAdd: ch(
		"remote:add",
		"desktop",
	)<RemoteAddCommand, { connectionId: string; catalog: RemoteCatalogSnapshot }>({
		epoch: input.id,
		generation: input.nonNegativeInt,
		catalogRevision: input.nonNegativeInt,
		alias: input.id,
	}),
	remoteResetCatalog: ch(
		"remote:resetCatalog",
		"desktop",
	)<{ epoch: string; token: string }, RemoteCatalogSnapshot>({ epoch: input.id, token: input.id }),
	remoteStopService: ch(
		"remote:stopService",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remotePreflight: ch("remote:preflight", "desktop")<RemoteRecordCommand, SshPreflight>(remoteRecordRules),
	remoteForget: ch(
		"remote:forget",
		"desktop",
	)<RemoteRemoveCommand, RemoteCatalogSnapshot>({
		...remoteRecordRules,
		recordRevision: input.nonNegativeInt,
	}),
	remoteCheckOperation: ch("remote:checkOperation", "desktop")<{ operationId: string }, MutationReceipt>(),
	remoteDismissOperation: ch("remote:dismissOperation", "desktop")<{ operationId: string }, void>(),
	remoteGetStatus: ch("remote:status", "desktop")<void, RemoteConnectionStatus>(),
	remotePrepareInstall: ch(
		"remote:prepareInstall",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteInstall: ch(
		"remote:install",
		"desktop",
	)<RemoteTokenCommand, RemoteConnectionStatus>({
		...remoteRecordRules,
		token: input.id,
	}),
	remoteConfirmTarget: ch(
		"remote:confirmTarget",
		"desktop",
	)<RemoteTokenCommand, RemoteConnectionStatus>({
		...remoteRecordRules,
		token: input.id,
	}),
	remoteConnect: ch(
		"remote:connect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteReconnect: ch(
		"remote:reconnect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteSwitch: ch(
		"remote:switch",
		"desktop",
	)<RemoteSwitchCommand, RemoteConnectionStatus>({
		...remoteRecordRules,
		currentConnectionId: input.id,
	}),
	remoteDisconnect: ch(
		"remote:disconnect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
} as const;
