import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AvailableModel, LoginEventPayload, QuotaInfo } from "@percho/shared";
import { isModelVisible } from "@percho/shared";
import type { Emitter } from "../emitter";
import type { WritableRegisteredSession } from "../session/registry";
import { LoginService } from "../settings/login";
import type { ModelPrefsService } from "../settings/model-prefs";
import { makeQuotaService } from "../settings/quota";
import { SettingsService } from "../settings/settings";

interface BackendModelsDeps {
	readonly loginEmitter: Emitter<LoginEventPayload>;
	getModelPrefs(): ModelPrefsService;
	getModelRuntime(): Promise<ModelRuntime>;
	requireWritable(id: string): WritableRegisteredSession;
	assertRunning(): void;
}

export class BackendModels {
	constructor(private readonly deps: BackendModelsDeps) {}

	/** 设置页（provider/模型/凭证配置）服务 */
	readonly settings = new SettingsService(() => this.deps.getModelRuntime());
	/** opencode-go 套餐额度（TTL 缓存；无 key 返回 null） */
	private readonly quota = makeQuotaService(() => this.deps.getModelRuntime());
	/** provider 交互登录服务（OAuth + api_key 交互，如 Google Vertex），事件经 onLoginEvent 分发 */
	readonly login = new LoginService({
		getRuntime: () => this.deps.getModelRuntime(),
		send: (payload) => this.deps.loginEmitter.emit(payload),
	});

	/** opencode-go 套餐额度（实现在 settings/quota.ts：TTL 缓存 + 官方 API） */
	async getQuota(): Promise<QuotaInfo | null> {
		return this.quota.get();
	}

	async listModels(settings: SettingsService): Promise<AvailableModel[]> {
		const [providers, prefs, runtime] = await Promise.all([
			settings.listProviders(),
			this.deps.getModelPrefs().getPrefs(),
			this.deps.getModelRuntime(),
		]);
		return providers.flatMap((provider) =>
			provider.configured
				? provider.models
						.filter((model) => isModelVisible(prefs, provider.id, model.id))
						.map((model) => {
							// 该模型实际支持的思考深度（SDK 按 reasoning/thinkingLevelMap 判定；不推理的模型只有 off）
							// + 图片输入能力（input 含 image；查不到则缺省，UI fail-open）
							let thinkingLevels: string[] | undefined;
							let imageInput: boolean | undefined;
							try {
								const m = runtime.getModel(provider.id, model.id);
								if (m) {
									thinkingLevels = getSupportedThinkingLevels(m);
									imageInput = m.input.includes("image");
								}
							} catch {
								thinkingLevels = undefined;
								imageInput = undefined;
							}
							return {
								provider: provider.id,
								providerName: provider.name,
								id: model.id,
								label: model.name,
								authed: true,
								thinkingLevels,
								imageInput,
							};
						})
				: [],
		);
	}

	async setModel(sessionId: string, provider: string, modelId: string): Promise<void> {
		const entry = this.deps.requireWritable(sessionId);
		const runtime = await this.deps.getModelRuntime();
		this.deps.assertRunning();
		const model = runtime.getModel(provider, modelId);
		if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
		await entry.session.setModel(model);
	}

	async setThinkingLevel(sessionId: string, level: string): Promise<void> {
		const entry = this.deps.requireWritable(sessionId);
		entry.session.setThinkingLevel(level as ThinkingLevel);
	}
}
