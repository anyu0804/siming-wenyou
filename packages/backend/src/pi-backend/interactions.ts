import { type AgentSession, type ExtensionError, getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionDialogRequest,
	ExtensionDialogResolved,
	ExtensionDialogRespond,
	ExtensionEditorTextEvent,
	ExtensionNotifyEvent,
	PendingInteractions,
	PermissionAnswer,
	PermissionMode,
	PermissionRequest,
	PermissionResolved,
	TrustAnswer,
	TrustRequest,
	TrustResolved,
} from "@percho/shared";
import { Emitter } from "../emitter";
import { createLogger } from "../log";
import { loadPermissionConfig } from "../permissions";
import { PermissionGate } from "../permissions/gate";
import { TrustGate } from "../project/trust";
import { addAllowedPattern, addWorkspaceRoot } from "../project/workspace-store";
import { ExtensionDialogHost } from "../session/extension-dialog-host";
import type { SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import { makeUiContext } from "../session/ui-context";

const log = createLogger("backend");

interface SessionInteractionsDeps {
	readonly registry: SessionRegistry;
	readonly constructionDialogs: Set<ExtensionDialogHost>;
	readonly shutdownErrors: WeakMap<AgentSession, ExtensionError[]>;
	readonly traces: SessionTraces;
	getPendingPermissionRequests(): PermissionRequest[];
}

export class SessionInteractions {
	constructor(private readonly deps: SessionInteractionsDeps) {}

	private readonly permissionEmitter = new Emitter<PermissionRequest>();
	private readonly permissionResolvedEmitter = new Emitter<PermissionResolved>();
	private readonly trustEmitter = new Emitter<TrustRequest>();
	private readonly trustResolvedEmitter = new Emitter<TrustResolved>();
	private interactionRevision = 0;
	private publishInteraction<T>(emitter: Emitter<T>, event: T): void {
		emitter.emit({ ...event, revision: ++this.interactionRevision });
	}
	readonly trustGate = new TrustGate(
		(req) => this.publishInteraction(this.trustEmitter, req),
		(requestId) => this.publishInteraction(this.trustResolvedEmitter, { requestId }),
	);
	private readonly extensionDialogRequestEmitter = new Emitter<ExtensionDialogRequest>();
	private readonly extensionDialogResolvedEmitter = new Emitter<ExtensionDialogResolved>();
	private readonly extensionNotifyEmitter = new Emitter<ExtensionNotifyEvent>();
	private readonly extensionEditorTextEmitter = new Emitter<ExtensionEditorTextEvent>();
	canAskTrust(): boolean {
		return this.trustEmitter.size > 0;
	}

	clearPermissionListeners(): void {
		this.permissionEmitter.clear();
		this.permissionResolvedEmitter.clear();
		this.trustEmitter.clear();
		this.trustResolvedEmitter.clear();
	}

	clearExtensionListeners(): void {
		this.extensionDialogRequestEmitter.clear();
		this.extensionDialogResolvedEmitter.clear();
		this.extensionNotifyEmitter.clear();
		this.extensionEditorTextEmitter.clear();
	}

	getPendingInteractions(): PendingInteractions {
		return {
			revision: this.interactionRevision,
			permissions: this.deps.getPendingPermissionRequests(),
			dialogs: [
				...new Set([
					...this.deps.registry.list().map((entry) => entry.dialogs),
					...this.deps.constructionDialogs,
				]),
			].flatMap((host) => host.listPending()),
			trust: this.trustGate.listPending(),
		};
	}

	/**
	 * 扩展绑定（无条件，与权限门逃生舱解耦）：对话框宿主 + mode "rpc"（官方半可用语义，
	 * D9：hasUI=true + 对话框可用 + TUI 专属明确降级）+ onError 接 log/trace。
	 * 子代理 runner 不走这里（子会话用 makeUiContext({}) 纯 no-op）。
	 */
	async bindSessionExtensions(
		session: AgentSession,
		sessionId: string,
		cwd: string,
	): Promise<ExtensionDialogHost> {
		const dialogs = new ExtensionDialogHost({
			onRequest: (req) => this.publishInteraction(this.extensionDialogRequestEmitter, { ...req, cwd }),
			onResolved: (result) => this.publishInteraction(this.extensionDialogResolvedEmitter, result),
		});
		dialogs.bind(sessionId, cwd);
		this.deps.constructionDialogs.add(dialogs);
		const recordExtensionError = (err: ExtensionError): void => {
			if (err.event === "session_shutdown") this.deps.shutdownErrors.get(session)?.push(err);
			log.error("extension error", sessionId, err);
			try {
				this.deps.traces.recordCustom(sessionId, "extension_error", {
					path: err.extensionPath,
					event: err.event,
					error: err.error,
				});
			} catch {
				// trace 不可用不影响扩展运行
			}
		};
		try {
			await session.bindExtensions({
				uiContext: makeUiContext({
					dialogs,
					onNotify: (message, level, source) => {
						this.extensionNotifyEmitter.emit({ sessionId, extensionPath: source, message, level });
					},
					onEditorText: (text, source) => this.extensionEditorTextEmitter.emit({ sessionId, text, source }),
				}),
				mode: "rpc",
				onError: recordExtensionError,
			});
		} catch (error) {
			dialogs.dispose();
			throw error;
		} finally {
			this.deps.constructionDialogs.delete(dialogs);
		}

		return dialogs;
	}

	onPermissionRequest(handler: (req: PermissionRequest) => void): () => void {
		return this.permissionEmitter.subscribe(handler);
	}

	/** 权限请求被桌面端实际应答后通知被动观察者。 */
	onPermissionResolved(handler: (result: PermissionResolved) => void): () => void {
		return this.permissionResolvedEmitter.subscribe(handler);
	}

	onTrustResolved(handler: (event: TrustResolved) => void): () => void {
		return this.trustResolvedEmitter.subscribe(handler);
	}
	onTrustRequest(handler: (req: TrustRequest) => void): () => void {
		return this.trustEmitter.subscribe(handler);
	}

	/** 扩展对话框请求/结算/通知/草稿预填订阅（main 进程转发 renderer 用） */
	onExtensionDialogRequest(handler: (req: ExtensionDialogRequest) => void): () => void {
		return this.extensionDialogRequestEmitter.subscribe(handler);
	}

	onExtensionDialogResolved(handler: (result: ExtensionDialogResolved) => void): () => void {
		return this.extensionDialogResolvedEmitter.subscribe(handler);
	}

	onExtensionNotify(handler: (event: ExtensionNotifyEvent) => void): () => void {
		return this.extensionNotifyEmitter.subscribe(handler);
	}

	onExtensionEditorText(handler: (event: ExtensionEditorTextEvent) => void): () => void {
		return this.extensionEditorTextEmitter.subscribe(handler);
	}

	/** renderer 应答扩展对话框（requestId 含 sessionId 全局唯一；非本宿主实例静默忽略，仿 respondPermission 遍历） */
	respondExtensionDialog(requestId: string, answer: ExtensionDialogRespond): void {
		for (const dialogs of this.deps.constructionDialogs) dialogs.respond(requestId, answer);
		for (const { dialogs } of this.deps.registry.list()) {
			dialogs.respond(requestId, answer);
		}
	}

	respondPermission(requestId: string, answer: PermissionAnswer): void {
		if (answer === "allowDir" || answer === "allowAlways") {
			// 持久化决策（仅内置权限扩展的请求带 meta）：
			// allowDir → 根加入 workspaces.json（本次与后续均按界内处置）；
			// allowAlways → 模式键记入当前项目的 allowed[]（跨会话生效）
			for (const { gate } of this.deps.registry.list()) {
				const req = gate.getRequest(requestId);
				if (!req) continue;
				// 先放行 agent 再持久化（D3）：持久化失败（如 workspaces.json 损坏拒写）只丢记忆不挂会话，
				// log.error 留痕——fail-open 与 enabled=false 整体放行的既有语义一致
				gate.respond(requestId, answer);
				const entry = this.deps.registry.get(gate.getSessionId());
				if (entry) {
					try {
						const agentDir = getAgentDir();
						if (answer === "allowDir" && req.meta?.suggestDir) {
							addWorkspaceRoot(agentDir, entry.cwd, req.meta.suggestDir);
						} else if (answer === "allowAlways" && req.meta) {
							addAllowedPattern(agentDir, entry.cwd, req.title);
						}
					} catch (err) {
						log.error("权限决策持久化失败（agent 已放行，本次决策不记忆）", requestId, err);
					}
				}
				return;
			}
			return;
		}
		for (const { gate } of this.deps.registry.list()) {
			if (!gate.getRequest(requestId)) continue;
			gate.respond(requestId, answer);
		}
	}

	/** 权限门控配置（enabled 解析保留；UI 已无开关入口，仅手改 permissions.json 可关 = 隐藏逃生舱） */
	getPermissionConfig(): { enabled: boolean } {
		return { enabled: loadPermissionConfig(getAgentDir()).enabled };
	}

	/** 会话权限模式（default 缺省 fail-safe；关 tab 重开后端已归零，renderer 对齐用） */
	getSessionPermissionMode(sessionId: string): PermissionMode {
		return this.deps.registry.get(sessionId)?.modeRef.current ?? "default";
	}

	/** 切换会话权限模式（内存态即时生效，不落盘；会话不存在时抛可读错误） */
	setSessionPermissionMode(sessionId: string, mode: PermissionMode): void {
		const entry = this.deps.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		entry.modeRef.current = mode;
		log.info("permission mode", sessionId, { mode });
	}

	respondTrust(requestId: string, answer: TrustAnswer): void {
		this.trustGate.respond(requestId, answer);
	}

	createPermissionGate(): PermissionGate {
		return new PermissionGate(
			(req) => this.publishInteraction(this.permissionEmitter, req),
			(result) => this.publishInteraction(this.permissionResolvedEmitter, result),
		);
	}
}
