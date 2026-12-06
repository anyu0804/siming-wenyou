import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../log";
import type { PermissionAction, PermissionOutside, PermissionRule, PermissionRules } from "./pattern";

const log = createLogger("permission-rules");

/**
 * 权限配置读取：~/.percho/agent/permissions.json（enabled + outside + rules），
 * 文件规则按工具粒度替换默认；非法内容回退默认配置。
 * enabled 仅手改文件可关（UI 已无入口，spec permission-mode D7 隐藏逃生舱）；本模块不感知会话权限模式（D1：内存态）。
 */

export interface PermissionConfig {
	enabled: boolean;
	/** 路径工具落在全部工作区根之外时的动作（读写分离：观察默认放行，变更默认确认）；
	 * temporary 为路径/删除目标落在系统临时区时的动作（默认 allow，agent 临时工作流免打断） */
	outside: PermissionOutside;
	rules: PermissionRules;
}

const ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);

/** agent 自身权限/信任/凭证配置的文件名（默认规则自保护：改动这些文件必须确认） */
export const PROTECTED_FILES = ["permissions.json", "workspaces.json", "auth.json", "trust.json"] as const;

/**
 * 默认配置：宽松 + 高危兜底（coding agent 效率优先）。
 * 只读工具/编辑/自定义工具默认 allow；bash 默认 allow，枚举的高危命令 ask；
 * 读写分离：路径工具越界时读放行、写确认；系统临时区（tmpdir ∪ /tmp）默认放行
 * （temporary 动作，rm 兜底同理豁免）；agent 自身权限/信任/凭证配置改动必确认。
 */
export const DEFAULT_PERMISSION_CONFIG: PermissionConfig = {
	enabled: true,
	outside: { read: "allow", write: "ask", temporary: "allow" },
	rules: {
		"*": "allow",
		bash: {
			"*": "allow",
			"sudo *": "ask",
			"rm -rf *": "ask",
			"rm -fr *": "ask",
			"rm -r *": "ask",
			"rm -r -f *": "ask",
			"rm -f -r *": "ask",
			"rm --recursive *": "ask",
			"mkfs*": "ask",
			"dd *": "ask",
			"shred *": "ask",
			"git push --force*": "ask",
			"git push -f*": "ask",
			"git reset --hard*": "ask",
			"git clean -f*": "ask",
			"git clean --force*": "ask",
			"curl * | sh*": "ask",
			"curl * | bash*": "ask",
			"wget * | sh*": "ask",
			"wget * | bash*": "ask",
			// 自保护：任何触及权限/信任/凭证配置的命令（含重定向写入）必确认
			"*permissions.json*": "ask",
			"*workspaces.json*": "ask",
			"*auth.json*": "ask",
			"*trust.json*": "ask",
		},
		powershell: {
			"*": "allow",
			"rm -rf *": "ask",
			"rm -fr *": "ask",
			"rm -r *": "ask",
			"rm -r -f *": "ask",
			"rm -f -r *": "ask",
			"rm --recursive *": "ask",
			"Remove-Item*-Recurse*": "ask",
			"Remove-Item*-Force*": "ask",
			"ri *-r*": "ask",
			"ri *-Recurse*": "ask",
			"ri *-Force*": "ask",
			"del /s*": "ask",
			"del *-Recurse*": "ask",
			"del *-Force*": "ask",
			"rd /s*": "ask",
			"rmdir /s*": "ask",
			"Format-Volume*": "ask",
			"Clear-Disk*": "ask",
			"git push --force*": "ask",
			"git push -f*": "ask",
			"git reset --hard*": "ask",
			"git clean -f*": "ask",
			"git clean --force*": "ask",
			"git.exe push --force*": "ask",
			"git.exe push -f*": "ask",
			"git.exe reset --hard*": "ask",
			"git.exe clean -f*": "ask",
			"git.exe clean --force*": "ask",
			"*Invoke-Expression*": "ask",
			"*| iex*": "ask",
			"*|iex*": "ask",
			"iex *": "ask",
			"*iwr * | iex*": "ask",
			"*irm * | iex*": "ask",
			"curl * | sh*": "ask",
			"curl * | bash*": "ask",
			"wget * | sh*": "ask",
			"wget * | bash*": "ask",
			// 自保护：任何触及权限/信任/凭证配置的命令（大小写不敏感匹配）必确认
			"*permissions.json*": "ask",
			"*workspaces.json*": "ask",
			"*auth.json*": "ask",
			"*trust.json*": "ask",
		},
		// 脚本编排本身放行；内部调用仍逐个经过工具权限与工作区边界检查。
		codemode: "allow",
		// 同自保护：edit/write 改权限/信任/凭证文件必确认（路径模式尾缀匹配）
		...Object.fromEntries(
			["edit", "write"].map((tool) => [
				tool,
				Object.fromEntries(PROTECTED_FILES.map((file) => [`*${file}`, "ask"] as const)),
			]),
		),
	},
};

/** 配置规则与默认值按工具粒度合并：文件里的单工具规则整体替换默认的同名规则；outside 字段级合并 */
export function mergeWithDefaults(config: Partial<PermissionConfig>): PermissionConfig {
	return {
		enabled: config.enabled ?? true,
		outside: {
			read: config.outside?.read ?? DEFAULT_PERMISSION_CONFIG.outside.read,
			write: config.outside?.write ?? DEFAULT_PERMISSION_CONFIG.outside.write,
			temporary: config.outside?.temporary ?? DEFAULT_PERMISSION_CONFIG.outside.temporary,
		},
		rules: { ...DEFAULT_PERMISSION_CONFIG.rules, ...(config.rules ?? {}) },
	};
}

/**
 * 逐条清洗规则表：非法条目丢弃、合法条目保留。出现过非法条目时补一条置于首位的 `"*": "ask"`
 * 兜底（后命中生效 → 排在后面的具体条目仍然优先）。绝不整表回落到默认的 allow（fail-closed）。
 */
function sanitizeRule(rule: unknown): PermissionRule | undefined {
	if (typeof rule === "string") return ACTIONS.has(rule) ? (rule as PermissionAction) : undefined;
	if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return undefined;
	const entries: Array<[string, PermissionAction]> = [];
	let invalid = false;
	for (const [pattern, value] of Object.entries(rule as Record<string, unknown>)) {
		if (typeof value === "string" && ACTIONS.has(value)) entries.push([pattern, value as PermissionAction]);
		else invalid = true;
	}
	// 用 fromEntries 建表：`__proto__` 这类键也要成为普通自有属性，不能经原型赋值被静默丢掉
	const table = Object.fromEntries(entries) as Record<string, PermissionAction>;
	if (!invalid) return table;
	return table["*"] ? table : { "*": "ask", ...table };
}

function parseOutside(raw: unknown): PermissionOutside | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const input = raw as { read?: unknown; write?: unknown; temporary?: unknown };
	const result: Partial<PermissionOutside> = {};
	if (typeof input.read === "string" && ACTIONS.has(input.read)) {
		result.read = input.read as PermissionAction;
	}
	if (typeof input.write === "string" && ACTIONS.has(input.write)) {
		result.write = input.write as PermissionAction;
	}
	if (typeof input.temporary === "string" && ACTIONS.has(input.temporary)) {
		result.temporary = input.temporary as PermissionAction;
	}
	return result.read || result.write || result.temporary ? (result as PermissionOutside) : undefined;
}

function parseConfig(raw: unknown): Partial<PermissionConfig> {
	if (typeof raw !== "object" || raw === null) return {};
	const input = raw as { enabled?: unknown; outside?: unknown; rules?: unknown };
	const result: Partial<PermissionConfig> = {};
	if (typeof input.enabled === "boolean") result.enabled = input.enabled;
	result.outside = parseOutside(input.outside);
	if (typeof input.rules === "object" && input.rules !== null && !Array.isArray(input.rules)) {
		const rules: PermissionRules = {};
		for (const [tool, rule] of Object.entries(input.rules)) {
			if (tool === "*") {
				// 全局兜底的值非法时不能落回默认的 allow：fail-closed 为 ask
				rules["*"] = typeof rule === "string" && ACTIONS.has(rule) ? (rule as PermissionAction) : "ask";
				continue;
			}
			const sanitized = sanitizeRule(rule);
			if (sanitized) rules[tool] = sanitized;
		}
		result.rules = rules;
	}
	return result;
}

export function permissionConfigPath(agentDir: string): string {
	return join(agentDir, "permissions.json");
}

/** 读取权限配置；文件不存在或非法时回退默认配置 */
export function loadPermissionConfig(agentDir: string): PermissionConfig {
	const path = permissionConfigPath(agentDir);
	if (!existsSync(path)) return mergeWithDefaults({});
	try {
		const text = readFileSync(path, "utf-8");
		const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
		const raw = JSON.parse(clean);
		return mergeWithDefaults(parseConfig(raw));
	} catch (err) {
		log.warn("permissions.json 解析失败，使用默认配置", path, err);
		return mergeWithDefaults({});
	}
}

/** mtime 缓存的配置读取：扩展在每次 tool_call 前调用，开关/规则修改即时生效 */
export function createPermissionConfigLoader(agentDir: string): () => PermissionConfig {
	let cached: { mtimeMs: number | null; config: PermissionConfig } | undefined;
	return () => {
		const path = permissionConfigPath(agentDir);
		let mtimeMs: number | null = null;
		try {
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			mtimeMs = null;
		}
		if (cached && cached.mtimeMs === mtimeMs) return cached.config;
		const config = loadPermissionConfig(agentDir);
		cached = { mtimeMs, config };
		return config;
	};
}
