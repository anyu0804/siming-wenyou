export const WENYOU_STANDARD_DIRS = [
	"00-群聊收集",
	"01-设定与国力实册",
	"02-局势简报与台账",
	"03-国策与文书",
	"04-编年史与条约",
	"05-沙盘与图集",
	"private",
	".wenyou",
] as const;

export const WENYOU_ASSET_PROTOCOL = "wenyou-asset";

export function buildWenyouAssetUrl(cwd: string, relPath: string, versionTag?: number | string): string {
	const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
	const params = new URLSearchParams({ cwd, path: normalized });
	if (versionTag !== undefined && versionTag !== "") {
		params.set("v", String(versionTag));
	}
	return `${WENYOU_ASSET_PROTOCOL}://vault?${params.toString()}`;
}

export const WENYOU_MAP_BRIDGE_PROTOCOL = "wenyou-map-bridge/v1";
export const WENYOU_ACTIVE_SANDBOX_FILE = "active-sandbox.json";
export const WENYOU_ACTIVE_SANDBOX_PATH = `05-沙盘与图集/${WENYOU_ACTIVE_SANDBOX_FILE}`;
export const WENYOU_EMPTY_SANDBOX_CONTENT = '{"format":"wenyou-sandbox-empty","version":1}';
export const WENYOU_SANDBOX_PROTOCOL = "wenyou-sandbox";
export const BUILTIN_PIXI_SANDBOX_URL = `${WENYOU_SANDBOX_PROTOCOL}://app/index.html`;
export const DEFAULT_PIXI_SANDBOX_URL = BUILTIN_PIXI_SANDBOX_URL;
export const PIXI_SANDBOX_PRESET_URLS = [
	BUILTIN_PIXI_SANDBOX_URL,
	"http://127.0.0.1:5173",
	"http://127.0.0.1:5174",
] as const;

export function buildBuiltinSandboxUrl(workspaceKey?: string | null): string {
	const trimmed = workspaceKey?.trim();
	if (!trimmed) return BUILTIN_PIXI_SANDBOX_URL;
	const params = new URLSearchParams({ workspace: trimmed });
	return `${BUILTIN_PIXI_SANDBOX_URL}?${params.toString()}`;
}

/**
 * 校验 http(s) 主机名是否为本机回环（localhost / 127.0.0.0/8 / ::1）或私有局域网主机
 * （RFC1918 10.x / 172.16-31.x / 192.168.x、链路本地 169.254.x、mDNS *.local），明确拒绝公网域名与公网 IP。
 */
export function isLoopbackOrPrivateLanHostname(rawHostname: string): boolean {
	const trimmed = rawHostname.trim().toLowerCase();
	if (!trimmed) return false;
	const host = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	if (!host) return false;
	if (host === "localhost" || host === "::1") return true;

	const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4Match) {
		const a = Number(ipv4Match[1]);
		const b = Number(ipv4Match[2]);
		const c = Number(ipv4Match[3]);
		const d = Number(ipv4Match[4]);
		if (a > 255 || b > 255 || c > 255 || d > 255) return false;
		if (a === 127) return true;
		if (a === 10) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 169 && b === 254) return true;
		return false;
	}

	return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.local$/.test(host);
}
