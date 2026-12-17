import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type NetworkInterfaceInfo, homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { type LanObserverBackend, LanConfigService, LanObserverServer, createLanWenyouProvider } from "@percho/backend";
import type { LanStatus } from "@percho/shared";
import { generateQrSvgDataUrl } from "./lan-qrcode";
import { renderMobileManifest, renderMobileObserverHtml } from "./lan-mobile-page";

/** 本机可用地址的归类（面板据此分区展示「局域网 / Tailscale」）。 */
export interface LanAddress {
	address: string;
	/** lan = 常规私有网段；tailscale = 100.64.0.0/10 的 Tailscale 地址 */
	kind: "lan" | "tailscale";
	/** 所在网卡名（仅服务端日志/排障用） */
	iface: string;
}

export interface DesktopLanServiceOptions {
	backend: LanObserverBackend;
	/** app.getPath("userData")：配置与审计日志都落在这里 */
	userDataDir: string;
	/** 随包 PWA 图标 PNG 二进制（缺省则不下发 /icon.png） */
	iconPng?: Buffer;
	/** 额外的文游世界根目录（缺省 ~/.wenyou-pro/worlds） */
	extraWorldRoots?: () => Promise<string[]>;
	/** 测试注入：静态地址表 */
	interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

const DEFAULT_PORT = 7331;

function isPrivateLan(address: string): boolean {
	const octets = address.split(".").map((part) => Number.parseInt(part, 10));
	if (octets.length !== 4 || octets.some((value) => !Number.isFinite(value))) return false;
	const [first = -1, second = -1] = octets;
	if (first === 192 && second === 168) return true;
	if (first === 10) return true;
	if (first === 172 && second >= 16 && second <= 31) return true;
	return false;
}

/** Tailscale 直连地址段 100.64.0.0/10（100.64.x.x – 100.127.x.x）。 */
function isTailscale(address: string): boolean {
	const octets = address.split(".").map((part) => Number.parseInt(part, 10));
	const [first = -1, second = -1] = octets;
	return first === 100 && second >= 64 && second <= 127;
}

function addressRank(address: string): number {
	if (isPrivateLan(address)) {
		const [first = 0, second = 0] = address.split(".").map((part) => Number.parseInt(part, 10));
		if (first === 192 && second === 168) return 0;
		if (first === 10) return 1;
		return 2;
	}
	if (isTailscale(address)) return 10;
	return 99;
}

/** 枚举本机私有 IPv4：常规局域网在前（192.168 → 10 → 172.16-31），Tailscale 100.x 排后。 */
export function listLanAddresses(
	interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): LanAddress[] {
	const found: LanAddress[] = [];
	for (const [iface, entries] of Object.entries(interfaces)) {
		for (const entry of entries ?? []) {
			if (entry.internal) continue;
			if (entry.family !== "IPv4") continue;
			const address = entry.address;
			if (!isPrivateLan(address) && !isTailscale(address)) continue;
			found.push({ address, kind: isTailscale(address) ? "tailscale" : "lan", iface });
		}
	}
	return found.sort((left, right) => {
		const byRank = addressRank(left.address) - addressRank(right.address);
		if (byRank !== 0) return byRank;
		if (left.address === right.address) return left.iface.localeCompare(right.iface);
		return left.address.localeCompare(right.address);
	});
}

/**
 * 桌面端「跨设备互联」服务：配置持久化 + LAN HTTP/SSE 服务 + 二维码 + PWA 页面。
 *
 * **安全默认**：即使上次退出时 `enabled === true`，重启后也不会自动裸开监听；
 * `initialize()` 会把持久化的 enabled 复位成 false，必须由用户在设置页手动开启
 * （每次开启都会轮换 token，旧链接立刻失效）。
 */
export class DesktopLanService {
	private readonly config: LanConfigService;
	private readonly server: LanObserverServer;
	private readonly interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
	private disposed = false;

	constructor(private readonly options: DesktopLanServiceOptions) {
		this.config = new LanConfigService(join(options.userDataDir, "lan-observer.json"));
		this.interfaces = options.interfaces ?? (() => networkInterfaces());
		this.server = new LanObserverServer(options.backend, this.config, {
			pageHtml: renderMobileObserverHtml(),
			pwaManifest: renderMobileManifest(),
			iconPng: options.iconPng,
			auditPath: join(options.userDataDir, "lan-audit.jsonl"),
			wenyou: createLanWenyouProvider({
				// PiBackend 的只读面与 LanObserverBackend 结构一致；这里保持接口隔离
				backend: options.backend as never,
				extraWorldRoots: options.extraWorldRoots ?? defaultWorldRoots,
			}),
		});
	}

	/** 启动时只读取配置并强制回到「关闭」态（安全优先，绝不静默监听）。 */
	async initialize(): Promise<void> {
		const config = await this.config.load();
		if (config.enabled) await this.config.save({ enabled: false });
	}

	getStatus(): LanStatus {
		const status = this.server.status();
		const token = this.config.cached()?.token ?? null;
		const port = status.port;
		if (!status.enabled || port === null || !token) {
			return { ...status, urls: [], qrDataUrl: null };
		}
		const urls = this.addresses().map(
			(entry) => `http://${entry.address}:${port}/?t=${encodeURIComponent(token)}`,
		);
		return {
			...status,
			urls,
			qrDataUrl: urls[0] ? generateQrSvgDataUrl(urls[0]) : null,
		};
	}

	/** 开启：先轮换 token 再监听（启动失败则回滚 enabled=false）；关闭：停服并持久化 enabled=false。 */
	async setEnabled(enabled: boolean): Promise<LanStatus> {
		if (this.disposed) return this.getStatus();
		if (enabled) {
			await this.config.save({ enabled: true, port: this.config.cached()?.port ?? DEFAULT_PORT });
			await this.config.rotateToken();
			try {
				await this.server.start();
			} catch (error) {
				await this.config.save({ enabled: false });
				throw error;
			}
		} else {
			await this.server.stop();
			await this.config.save({ enabled: false });
		}
		return this.getStatus();
	}

	/** 远程控制二级开关：原子写盘，服务端每次请求实时读缓存 → 立即生效。 */
	async setRemoteControl(enabled: boolean): Promise<LanStatus> {
		if (!this.disposed) await this.config.save({ remoteControl: enabled });
		return this.getStatus();
	}

	/** before-quit 优雅停服（幂等）。 */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		await this.server.stop();
	}

	/** 当前可用地址（面板按 kind 分区展示）。 */
	addresses(): LanAddress[] {
		return listLanAddresses(this.interfaces());
	}
}

async function defaultWorldRoots(): Promise<string[]> {
	return [join(homedir(), ".wenyou-pro", "worlds")];
}

/** 随包图标只在文件存在时异步读入（缺省不影响观察页）。 */
export async function loadLanIcon(path: string | undefined): Promise<Buffer | undefined> {
	if (!path) return undefined;
	try {
		if (!existsSync(path)) return undefined;
		return await readFile(path);
	} catch {
		return undefined;
	}
}
