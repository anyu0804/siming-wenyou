import { homedir } from "node:os";
import { dirname, parse, resolve, sep, win32 } from "node:path";
import { collectBashCandidates, splitShellSegments } from "./bash-chain";
import { PROTECTED_FILES } from "./config";
import { structuralAction, structuralAsks } from "./destructive";

/**
 * 逐工具权限规则求值 + 模式匹配 + 模式键建议（opencode 风格
 * allow/ask/deny × 通配模式，后命中生效；bash 走命令链最严段）。
 */

export type PermissionAction = "allow" | "ask" | "deny";

/** 单工具规则：直接动作，或「模式 → 动作」表（键序即评估序，后命中生效） */
export type PermissionRule = PermissionAction | Record<string, PermissionAction>;

export interface PermissionRules {
	/** 全局兜底动作（未列出的工具） */
	"*"?: PermissionAction;
	[toolName: string]: PermissionRule | undefined;
}

export interface PermissionOutside {
	/** read/ls/show_image 越界动作（默认 allow，与 bash cat 现状对齐；拦读不换安全只损效率） */
	read: PermissionAction;
	/** edit/write 越界动作（默认 ask） */
	write: PermissionAction;
	/** 路径/删除目标落在系统临时区（os.tmpdir() ∪ /tmp）时的动作（缺省 allow：tmp 易失，
	 * agent 的临时工作流不该被弹窗打断；ask/deny 收紧）。层级：可覆盖 ask，永不可覆盖 deny */
	temporary: PermissionAction;
}

const ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);

/** 通配匹配：* 任意字符序列，? 单字符，其余字面；整串匹配，默认大小写敏感（powershell 传 true） */
export function matchPattern(pattern: string, text: string, caseInsensitive = false): boolean {
	const regex = pattern
		.split("")
		.map((ch) => {
			if (ch === "*") return ".*";
			if (ch === "?") return ".";
			return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		})
		.join("");
	return new RegExp(`^${regex}$`, caseInsensitive ? "i" : undefined).test(text);
}

/** 动作严格度：deny > ask > allow（命令链任一段取最严，危险命令无法藏在链里） */
const ACTION_PRIORITY: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

function isShellTool(toolName: string): toolName is "bash" | "powershell" {
	return toolName === "bash" || toolName === "powershell";
}

/**
 * shell 类工具的等价匹配文本：空白归一（shell 会折叠连续空白，`rm  -rf` 与 `rm -rf` 同义）
 * + 去空引号拼接/反转义（`jso''n` 与 `json` 是同一个文件）。非 shell 工具原样返回。
 */
export function shellMatchTexts(toolName: string, text: string): string[] {
	if (!isShellTool(toolName)) return [text];
	const collapsed = text.replace(/\s+/g, " ");
	const canonical = collapsed.replace(/""|''/g, "").replace(/\\(.)/g, "$1");
	return canonical === collapsed ? [collapsed] : [collapsed, canonical];
}

/**
 * 单段求值：默认值 → "*" 全局动作 → 工具动作 → 工具模式表（后命中覆盖）。
 * matchText 为 null（自定义工具无结构化匹配文本）时只吃工具名级动作与全局兜底。
 */
function evaluateSingle(
	rules: PermissionRules,
	toolName: string,
	matchText: string | null,
	fallback: PermissionAction,
): PermissionAction {
	let action = fallback;
	const globalRule = rules["*"];
	if (globalRule && ACTIONS.has(globalRule)) {
		action = globalRule;
	}
	const toolRule = rules[toolName];
	if (!toolRule) return action;
	if (ACTIONS.has(toolRule as string)) {
		return toolRule as PermissionAction;
	}
	const caseInsensitive = toolName === "powershell";
	if (typeof toolRule === "object") {
		// 模式表规则必须有可匹配文本：自定义 / MCP 工具没有结构化文本时整表不可判定，
		// 回落兜底（缺省 ask）。绝不能落到全局 "*" 的 allow —— 写了收紧规则反而变成自动放行。
		if (matchText === null) return fallback;
		const texts = shellMatchTexts(toolName, matchText);
		for (const [pattern, patternAction] of Object.entries(toolRule)) {
			if (ACTIONS.has(patternAction) && texts.some((text) => matchPattern(pattern, text, caseInsensitive))) {
				action = patternAction;
			}
		}
	}
	return action;
}

/**
 * bash / powershell 命令链求值：所有候选（见 collectBashCandidates）分别求值，动作取最严
 * （deny > ask > allow）——`cd x && ls && rm -rf y`、`echo $(rm -rf y)` 均无法绕过。
 * segment 返回命中最终动作的候选（供弹窗标题定位危险命令；无分隔符时即整串）。
 * segmentOverride（可选）：候选求值后的段动作改写钩子（临时区豁免用，spec §5.4）——返回
 * 非 null 且该候选原动作非 deny 时改写为该值（temporary 分区动作层级高于 ask、低于 deny，
 * deny 永不被覆盖；override=deny 则收紧）。无钩子调用行为逐字节不变；有钩子时平级段
 * 追踪改为后命中生效（豁免后残留的等严段定位到真实危险段，如整串与段同为 ask 时取段）。
 */
export function evaluateBashCommand(
	rules: PermissionRules,
	command: string,
	fallback: PermissionAction = "ask",
	segmentOverride?: (segment: string) => PermissionAction | null,
	toolName: "bash" | "powershell" = "bash",
	/** 记忆钩子（allowAlways）：只把候选的 ask 放宽为 allow；deny 不可覆盖 */
	isRemembered?: (segment: string) => boolean,
): { action: PermissionAction; segment: string } {
	// 从最松（allow）起步，候选结果各自已含 fallback，取最严者
	let action: PermissionAction = "allow";
	let segment = command;
	const consider = (candidate: string, memoryEligible: boolean) => {
		let a = evaluateSingle(rules, toolName, candidate, fallback);
		if (segmentOverride) {
			const override = segmentOverride(candidate);
			// deny 地板：改写只体现 temporary 分区动作，原 deny 永不被覆盖
			if (override !== null && a !== "deny") a = override;
		}
		if (memoryEligible && a === "ask" && isRemembered?.(candidate)) a = "allow";
		const priority = ACTION_PRIORITY[a];
		if (priority > ACTION_PRIORITY[action] || (segmentOverride && priority === ACTION_PRIORITY[action])) {
			action = a;
			segment = candidate;
		}
	};
	if (!isRemembered) {
		for (const candidate of collectBashCandidates(command)) consider(candidate, false);
	} else {
		// 有记忆钩子：逐顶层段判定 —— 每一段（含其替换 / 包装载荷）都必须被规则放行或被记忆命中。
		// 整串只吃规则不吃记忆：`npm test && sudo rm -rf /` 不能因为记得 `npm test*` 而整条放行。
		const segments = splitShellSegments(command);
		if (segments.length > 1) consider(command, false);
		for (const part of segments)
			for (const candidate of collectBashCandidates(part)) consider(candidate, true);
	}
	// 结构化高危兜底（token 级，见 destructive.ts）：包装前缀 / 绝对路径 / flag 缩写 / 链中管道绕过 glob 锚定的那批命令。
	// 只收紧到 ask；临时区 rm 豁免照旧经 segmentOverride 生效；记忆不可覆盖。
	const structural = structuralAction(command, toolName, segmentOverride, isRemembered);
	if (structural && ACTION_PRIORITY[structural.action] > ACTION_PRIORITY[action]) {
		action = structural.action;
		segment = structural.segment;
	}
	return { action, segment };
}

/**
 * 规则求值：bash / powershell 走命令链切段（evaluateBashCommand），其余工具单段求值。
 */
export function evaluateRules(
	rules: PermissionRules,
	toolName: string,
	matchText: string | null,
	fallback: PermissionAction = "ask",
): PermissionAction {
	if (isShellTool(toolName) && matchText !== null) {
		return evaluateBashCommand(rules, matchText, fallback, undefined, toolName).action;
	}
	return evaluateSingle(rules, toolName, matchText, fallback);
}

/** 从 tool_call 输入提取匹配文本；无法提取（自定义工具）返回 null */
export function matchTextFor(toolName: string, input: Record<string, unknown>): string | null {
	const value = (() => {
		switch (toolName) {
			case "bash":
			case "powershell":
				return input.command;
			case "read":
			case "edit":
			case "write":
			case "ls":
				return input.path;
			case "show_image": {
				// 多路径参数取首个做边界抽查（数组整体逃逸是已知边角）
				const paths = input.paths;
				return Array.isArray(paths) ? paths[0] : input.path;
			}
			case "grep":
			case "find":
				return input.pattern;
			default:
				return undefined;
		}
	})();
	return typeof value === "string" && value.length > 0 ? value : null;
}

function isWindowsPath(p: string): boolean {
	return /^[A-Za-z]:(?:[\\/]|$)/.test(p) || /^\\\\[^\\/]+[\\/]/.test(p) || p.includes("\\");
}

function isFilesystemRoot(dir: string): boolean {
	if (!dir || dir === "/" || dir === "\\") return true;
	const parsed = isWindowsPath(dir) ? win32.parse(dir) : parse(dir);
	if (parsed.root === dir) return true;
	if (/^[A-Za-z]:[\\/]?$/.test(dir)) return true;
	if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/.test(dir)) return true;
	return false;
}

function isSameOrAncestorDir(ancestor: string, target: string): boolean {
	const winMode = process.platform === "win32" || isWindowsPath(ancestor) || isWindowsPath(target);
	const normA = winMode ? ancestor.replace(/\//g, "\\").toLowerCase() : ancestor;
	const normT = winMode ? target.replace(/\//g, "\\").toLowerCase() : target;
	if (normA === normT) return true;
	const dirSep = winMode ? "\\" : sep;
	const prefix = normA.endsWith("/") || normA.endsWith("\\") ? normA : normA + dirSep;
	return normT.startsWith(prefix);
}

/** 目录粒度过宽的守卫：/、Windows 盘符根/UNC 根、home、home 祖先下的直接子文件用精确路径，不做目录模式 */
function tooBroadDir(dir: string, home: string): boolean {
	if (isFilesystemRoot(dir)) return true;
	const homeIsWin = isWindowsPath(home);
	const resolvedHome = homeIsWin ? win32.resolve(home) : resolve(home);
	const homeParent = homeIsWin ? win32.dirname(resolvedHome) : dirname(resolvedHome);
	return isSameOrAncestorDir(dir, resolvedHome) || isSameOrAncestorDir(dir, homeParent);
}

/**
 * 路径工具的 allowAlways 模式键：父目录前缀（`edit: /dir/*`）。
 * 精确文件粒度太细——换一个文件又弹；目录粒度在用户点过「总是允许」后是合理授权面。
 * 过宽目录（/、盘符根、UNC 根、home、home 祖先）退回精确路径，绝不因记忆键放大到整个家目录或整盘。
 */
function pathToolPattern(toolName: string, path: string, home: string): string {
	const dir = isWindowsPath(path) ? win32.dirname(path) : dirname(path);
	if (tooBroadDir(dir, home)) return `${toolName}: ${path}`;
	if (dir.endsWith("/") || dir.endsWith("\\")) return `${toolName}: ${dir}*`;
	const lastSlash = path.lastIndexOf("/");
	const lastBackslash = path.lastIndexOf("\\");
	const joinSep = lastSlash > lastBackslash ? "/" : lastBackslash > lastSlash ? "\\" : sep;
	return `${toolName}: ${dir}${joinSep}*`;
}

/** 不做前缀记忆的破坏性命令（bash + powershell 名，统一小写比较） */
export const NEVER_PREFIX_REMEMBER = new Set([
	"rm",
	"rmdir",
	"rd",
	"del",
	"ri",
	"remove-item",
	"clear-disk",
	"format-volume",
	"clear-recyclebin",
]);

/** 无语义的命令包装前缀：判定「核心命令」时剥离（`sudo rm -rf x` / `env X=1 rm -rf x` 的核心都是 rm） */
const WRAPPER_TOKENS = new Set([
	"sudo",
	"doas",
	"command",
	"env",
	"nohup",
	"time",
	"exec",
	"nice",
	"ionice",
	"stdbuf",
	"builtin",
]);

/** 剥掉包装前缀（含 env 赋值 token）后的核心命令文本；仅 token 级近似，供记忆键的保守判定 */
export function coreCommand(text: string): string {
	const tokens = text.trim().split(/\s+/);
	let i = 0;
	while (i < tokens.length) {
		const base = (tokens[i] ?? "").toLowerCase().replace(/^.*[\\/]/, "");
		if (WRAPPER_TOKENS.has(base) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "")) i += 1;
		else break;
	}
	return tokens.slice(i).join(" ");
}

/** 破坏性命令（剥包装后首 token 属删除 / 格式化家族） */
export function isDestructiveCommand(text: string): boolean {
	const first = coreCommand(text).split(/\s+/)[0] ?? "";
	return NEVER_PREFIX_REMEMBER.has(first.replace(/^.*[\\/]/, "").toLowerCase());
}

/** agent 自身的权限 / 信任 / 凭证配置文件名（小写；与 config.ts 默认规则的自保护同源） */
const PROTECTED_FILE_NAMES: ReadonlySet<string> = new Set(PROTECTED_FILES.map((name) => name.toLowerCase()));

/**
 * 文本是否触及受保护文件：shell 命令按归一后的子串（`Permissions.JSON`、`auth"".json` 都算），
 * 路径工具按文件名，均不区分大小写（Windows / macOS 文件系统不区分大小写）。
 */
export function mentionsProtectedFile(toolName: string, text: string): boolean {
	if (!isShellTool(toolName)) {
		const name = text.split(/[\\/]/).pop() ?? "";
		return PROTECTED_FILE_NAMES.has(name.toLowerCase());
	}
	return shellMatchTexts(toolName, text).some((variant) => {
		const lower = variant.toLowerCase();
		return [...PROTECTED_FILE_NAMES].some((name) => lower.includes(name));
	});
}

/**
 * 只允许精确记忆键（无通配）的文本：破坏性 / 结构化命中命令，以及触及受保护文件的调用。
 * 目录前缀键、`rm -rf*` 这类通配键不得被放大成对它们的授权；
 * 用户对同一条命令 / 同一个文件点过「总是允许」仍然生效。
 */
function exactOnlyKey(toolName: string, text: string): boolean {
	return (
		isDestructiveCommand(text) ||
		(isShellTool(toolName) && structuralAsks(text, toolName).some((hit) => hit.exact)) ||
		mentionsProtectedFile(toolName, text)
	);
}

/** matchText 是文件路径的工具（路径目录化记忆；与 permission-extension 的边界检查工具集对应） */
const PATH_PATTERN_TOOLS = new Set(["read", "edit", "write", "ls", "show_image"]);

/**
 * ask 弹窗的模式键（PermissionGate 会话内记忆 + workspaces.json 项目级持久化）。
 * bash 取前两 token（第二 token 须为子命令形态如 `git push` 或 flag 形态如 `rm -rf`），
 * flag 规整让 allowAlways 粒度是「rm -rf*」而非「rm*」；路径工具用父目录前缀（pathToolPattern）。
 */
export function suggestPattern(toolName: string, input: Record<string, unknown>): string {
	const matchText = matchTextFor(toolName, input);
	if (isShellTool(toolName) && matchText) {
		const tokens = matchText.trim().split(/\s+/);
		const first = tokens[0] ?? "";
		const second = tokens[1] ?? "";
		// 破坏性 / 结构化命中、受保护文件只记忆整条命令（空白归一后的精确键）：前缀键会把「删 ./build」
		// 放大成「删任意路径」，目录前缀键会覆盖 agent 自身的权限 / 信任 / 凭证文件
		if (exactOnlyKey(toolName, matchText))
			return `${toolName}: ${shellMatchTexts(toolName, matchText)[0] ?? matchText.trim()}`;
		if (first && /^(?:[a-zA-Z][a-zA-Z0-9-]*|-[a-zA-Z][a-zA-Z0-9-]*)$/.test(second)) {
			return `${toolName}: ${first} ${second}*`;
		}
		return `${toolName}: ${first}*`;
	}
	if (matchText) {
		if (PATH_PATTERN_TOOLS.has(toolName)) {
			// 受保护文件只记精确路径键：目录前缀键不得覆盖 agent 自身的权限 / 信任 / 凭证文件
			if (mentionsProtectedFile(toolName, matchText)) return `${toolName}: ${matchText}`;
			return pathToolPattern(toolName, matchText, homedir());
		}
		return `${toolName}: ${matchText}`;
	}
	return toolName;
}

/**
 * 项目级记忆匹配（workspaces.json 的 allowed[] 模式键 vs 本次工具调用）。
 * 键格式同 suggestPattern："bash: git push*" / "powershell: Remove-Item -Recurse*" / "write: /dir/*" / "my_tool"。
 * bash / powershell 与命令链求值同构：任一切段/替换/包装候选命中即算命中（powershell 大小写不敏感）。
 */
export function patternMatchesToolCall(pattern: string, toolName: string, matchText: string | null): boolean {
	const idx = pattern.indexOf(": ");
	const pTool = idx > 0 ? pattern.slice(0, idx) : pattern;
	const pText = idx > 0 ? pattern.slice(idx + 2) : null;
	if (pTool !== toolName) return false;
	if (pText === null) return true;
	if (matchText === null) return false;
	// 与命令链求值同构（任一候选命中即算命中），但破坏性 / 受保护目标只认精确键（见 patternMatchesText）
	if (isShellTool(toolName))
		return collectBashCandidates(matchText).some((candidate) =>
			patternMatchesText(pattern, toolName, candidate),
		);
	return patternMatchesText(pattern, toolName, matchText);
}

/** 单段文本与记忆键匹配（不展开命令链）；供逐段记忆判定与调用方复用 */
export function patternMatchesText(pattern: string, toolName: string, text: string): boolean {
	const idx = pattern.indexOf(": ");
	const pTool = idx > 0 ? pattern.slice(0, idx) : pattern;
	const pText = idx > 0 ? pattern.slice(idx + 2) : null;
	if (pTool !== toolName) return false;
	// 破坏性 / 结构化命中、受保护文件只认无通配的精确键：旧版记下的 `rm -rf*`、`bash: *`、目录前缀键
	// 一律不生效（需重新确认一次）
	const exactOnly = exactOnlyKey(toolName, text);
	if (pText === null) return !exactOnly;
	if (exactOnly && /[*?]/.test(pText)) return false;
	return shellMatchTexts(toolName, text).some((t) => matchPattern(pText, t, toolName === "powershell"));
}
