import {
	getAgentDir,
	hasTrustRequiringProjectResources,
	type ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { McpConfigListResult, McpMutationResult, McpUpsertInput } from "@percho/shared";
import { isMcpReconnectable, projectMcpRuntime } from "@percho/shared";
import { importMcpServers, listMcpServers, removeMcpServer, upsertMcpServer } from "../mcp/config-store";
import type { McpRuntimeStore } from "../mcp/runtime-store";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { PiBackendOptions } from "./options";

interface BackendMcpDeps {
	readonly mcpRuntime: McpRuntimeStore;
	readonly registry: SessionRegistry;
	readonly sessionDisposals: WeakMap<RegisteredSession, Promise<void>>;
	readonly options: PiBackendOptions;
	readonly trustStore: ProjectTrustStore;
	getMcpConfig(options: { cwd?: string }): Promise<McpConfigListResult>;
	isStopping(): boolean;
}

export class BackendMcp {
	constructor(private readonly deps: BackendMcpDeps) {}

	private mcpRestartRequired = false;

	/**
	 * MCP 配置列表（spec §5：全局 + 项目级；项目级仅受信时读）。
	 * 只做 JSON 读写 + 形状校验，连接与 `${VAR}` 展开都交给官方 mcp 扩展。
	 */
	async getMcpConfig(
		options: { cwd?: string; instanceId?: string | null } = {},
	): Promise<McpConfigListResult> {
		const cwd = options.cwd;
		const config = await listMcpServers({ cwd, projectTrusted: this.isProjectTrusted(cwd) });
		return projectMcpRuntime(
			{ ...config, contextCwd: cwd, restartRequired: this.mcpRestartRequired },
			this.deps.mcpRuntime.snapshot(),
			options.instanceId,
		);
	}

	async importMcpServers(input: { json: string; cwd?: string }): Promise<McpMutationResult> {
		const cwd = input.cwd;
		await importMcpServers({ ...input, cwd }, { projectTrusted: this.isProjectTrusted(cwd) });
		this.mcpRestartRequired = true;
		return { config: await this.deps.getMcpConfig({ cwd }) };
	}

	/** 新增或编辑配置，只在重启后生效。 */
	async upsertMcpServer(input: McpUpsertInput): Promise<McpMutationResult> {
		const cwd = input.cwd;
		if (input.scope === "project" && !cwd) throw new Error("项目级 MCP 配置需要项目目录");
		const projectTrusted = this.isProjectTrusted(cwd);
		await upsertMcpServer({ ...input, cwd }, { projectTrusted });
		this.mcpRestartRequired = true;
		return { config: await this.deps.getMcpConfig({ cwd }) };
	}

	/** 删除配置，不改变现有连接。 */
	async removeMcpServer(input: {
		scope: "user" | "project";
		cwd?: string;
		name: string;
	}): Promise<McpMutationResult> {
		const cwd = input.cwd;
		if (input.scope === "project") {
			if (!cwd) throw new Error("项目级 MCP 配置需要项目目录");
			if (!this.isProjectTrusted(cwd)) throw new Error("项目未受信，不能修改 MCP 配置");
		}
		await removeMcpServer({ ...input, cwd, projectTrusted: this.isProjectTrusted(cwd) });
		this.mcpRestartRequired = true;
		return { config: await this.deps.getMcpConfig({ cwd }) };
	}

	/** Reconnect exactly the observed server using the official extension command. */
	async reconnectMcpServer(input: { instanceId: string; name: string }): Promise<void> {
		const instance = this.deps.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId);
		const entry = instance && this.deps.registry.get(instance.sessionId);
		if (
			!instance ||
			!entry ||
			entry.readOnly ||
			this.deps.isStopping() ||
			this.deps.sessionDisposals.has(entry)
		)
			throw new Error("MCP 实例已失效，请重新选择会话");
		const server = instance.servers.find((item) => item.name === input.name);
		if (!instance.available || !server || !isMcpReconnectable(server.state))
			throw new Error("MCP 服务器当前无法重连，请等待连接完成或检查服务器状态");
		if (!entry.session.extensionRunner.getCommand("mcp")) throw new Error("MCP 重连命令不可用");
		if (!entry.session.isStreaming && !entry.session.isCompacting) {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) throw new Error("会话正在切换，请稍后重试 MCP 重连");
			lease.release();
		}
		await entry.session.prompt(`/mcp reconnect ${input.name}`);
		const result = this.deps.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId)
			?.servers.find((item) => item.name === input.name);
		if (!result || this.deps.isStopping() || this.deps.sessionDisposals.has(entry))
			throw new Error("MCP 实例已失效，请重新选择会话");
		if (["failed", "needs-auth", "disconnected", "closed", "disabled"].includes(result.state ?? ""))
			throw new Error(result.error || "MCP 服务器重连失败");
	}

	/** Use the SDK command only for the currently observed owner and server. */
	async mcpLogin(input: { instanceId: string; name: string }): Promise<void> {
		const instance = this.deps.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId);
		const entry = instance && this.deps.registry.get(instance.sessionId);
		if (
			!instance ||
			!entry ||
			entry.readOnly ||
			this.deps.isStopping() ||
			this.deps.sessionDisposals.has(entry)
		)
			throw new Error("MCP 实例已失效，请重新选择会话");
		if (
			!instance.available ||
			!instance.servers.some((server) => server.name === input.name && server.state === "needs-auth")
		)
			throw new Error("MCP 服务器当前不需要登录或状态不可用");
		if (!this.deps.options.openExternal)
			throw new Error("此环境无法打开授权页面，请在服务器侧使用维护入口登录");
		// The observed original name has already passed the official SDK loader's validation.
		if (!entry.session.extensionRunner.getCommand("mcp")) throw new Error("MCP 登录命令不可用");
		// During agent_settled the SDK defers prompt; a later reload could remove the command.
		// The public lease excludes that window, and is released before prompt synchronously.
		if (!entry.session.isStreaming) {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) throw new Error("会话正在切换，请稍后重试 MCP 登录");
			lease.release();
		}
		await entry.session.prompt(`/mcp login ${input.name}`);
	}

	/**
	 * 项目是否受信（项目级 mcp.json 只在受信项目读，与官方 trust-manager 同款）。
	 * **同步且无副作用**：列表型 API 不能在这里弹信任窗（那是 session 打开时的行为）——
	 * 已存决策为准；未决且项目确有需信任资源时，只有 default `always` 才算受信（否则面板显示「未受信」）。
	 */
	private isProjectTrusted(cwd: string | undefined): boolean {
		if (!cwd) return false;
		if (!hasTrustRequiringProjectResources(cwd)) return true; // 没有项目级资源 = 无需信任
		const decision = this.deps.trustStore.get(cwd);
		if (decision !== null) return decision;
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
		return settingsManager.getDefaultProjectTrust() === "always";
	}
}
