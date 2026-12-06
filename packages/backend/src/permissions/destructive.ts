import { extractSubstitutions } from "./bash-chain";
import type { PermissionAction } from "./pattern";

/**
 * 结构化高危判定（token 级）。
 *
 * glob 规则表只能从命令文本开头锚定匹配，下面这批同一语义的写法都落在盲区里：
 *   包装前缀 `env rm -rf x` / `nohup rm -rf x` / `xargs rm -rf x`、绝对路径 `/bin/rm -rf x`、
 *   flag 缩写与别名 `rm -R x` / `rm -vrf x` / `rm --force --recursive x`、
 *   全局选项 `git -C . push --force`、`git push origin +main`、链中管道 `true && curl x | sh`、
 *   控制流关键字 `then rm -rf x`、命令替换 `` echo `rm -R x` ``、进程替换 `sh <(curl x)`、
 *   `case` 分支体 `case $x in *) rm -rf x;; esac`、函数定义体 / PowerShell 脚本块 `{ rm -rf x; }`、
 *   包装器长选项 `xargs --max-args 2 rm -rf x`、`watch rm -rf x`、占位符 / stdin 喂操作数的 `rm -rf {}`、
 *   替换体里的分隔符 `cat < <(curl x | sh)`、内联载荷 / `env -C` / source 里的 cd（临时区豁免不适用）。
 * 这里按 token 判定同一批高危语义：命中返回需要确认的命令段（供弹窗定位 / 记忆键），只会收紧
 * （ask，或经段豁免钩子得到 temporary 分区动作），自身不产生 deny。
 * 已知不覆盖：python / perl 的内联代码、shell 别名与函数、下载落盘后再执行（`curl -o f && sh f`）、
 * here-doc 正文按命令逐行判定、模式本身叫 `esac` 的 case 分支。
 * 操作数来自 stdin（xargs / parallel）或 `{}` 占位符的 rm，以及所在载荷 / 替换体里先 cd 后 rm 的命中，
 * 一律不适用临时区豁免（目标不可证明在临时区）。
 * 规则表里的显式 allow 条目盖不住结构化命中（只会收紧）：要跳过确认只能靠项目记忆的精确键，
 * 仅因提权（sudo / doas）命中的段照旧可用前缀键。
 */

export type ShellTool = "bash" | "powershell";

export interface StructuralHit {
	/** 需要确认的命令段（弹窗定位 / 记忆键的来源文本） */
	text: string;
	/** 破坏性命中：记忆只认无通配的精确键；仅因提权（sudo / doas）命中的沿用原有前缀键 */
	exact: boolean;
	/** 目标不可证明在临时区：所在载荷 / 替换体里此前有 cd（相对目标按改后的 cwd 解析），或操作数来自
	 * stdin（xargs / parallel / find -exec）——不适用临时区豁免 */
	unproven?: boolean;
}

/** 无语义的命令包装前缀（其后可跟包装器自己的选项 / env 赋值） */
const WRAPPERS = new Set([
	"command",
	"builtin",
	"exec",
	"env",
	"nohup",
	"time",
	"nice",
	"ionice",
	"stdbuf",
	"xargs",
	"setsid",
	"timeout",
	"watch",
	"parallel",
]);

/**
 * 各包装器自己「带实参」的选项。必须按包装器区分：共用一张表时 `xargs -r rm` 的 `-r`、`time -p rm` 的 `-p`
 * 会把后面的命令名当成自己的实参吞掉，真正的 rm 就从判定里消失。
 * 长选项不进表：`--xxx y` 分写时一律按带实参处理（见 analyze）。
 */
const WRAPPER_OPT_WITH_ARG: Record<string, ReadonlySet<string>> = {
	sudo: new Set(["-u", "-g", "-U", "-C", "-D", "-r", "-t", "-T", "-h", "-p", "-A", "-S"]),
	doas: new Set(["-u", "-C", "-p"]),
	env: new Set(["-u", "-S", "-C"]),
	time: new Set(["-f", "-o"]),
	nice: new Set(["-n"]),
	ionice: new Set(["-c", "-n", "-p"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
	xargs: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]),
	timeout: new Set(["-s", "-k"]),
	watch: new Set(["-n"]),
	parallel: new Set(["-j", "-N", "-a", "-d"]),
};

/** shell 控制流关键字：其后才是真正的命令（`then rm -rf x` / `do rm -rf x` / `until rm -rf x`） */
const CONTROL_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DISK_ERASERS =
	/^(?:mkfs(?:\.[a-z0-9]+)?|mkswap|dd|shred|wipefs|diskpart|format|format\.com|blkdiscard)$/;
const DOWNLOADERS = new Set([
	"curl",
	"wget",
	"fetch",
	"iwr",
	"irm",
	"invoke-webrequest",
	"invoke-restmethod",
]);
/** 读 stdin 即执行、或执行参数脚本的解析器：接到下载命令的管道 / 替换输出 = 远程代码执行 */
const INTERPRETERS = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"fish",
	"csh",
	"tcsh",
	"python",
	"python2",
	"python3",
	"perl",
	"ruby",
	"node",
	"php",
	"powershell",
	"pwsh",
	"cmd",
	"wscript",
	"cscript",
	"eval",
	"iex",
	"invoke-expression",
	"source",
]);
/** 带 `-c` 内联载荷的解析器：载荷递归判定 */
const SHELL_INLINE = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const POWERSHELL_DELETERS = new Set(["remove-item", "ri", "rm", "rmdir", "rd", "del", "erase"]);
const POWERSHELL_DESTROYERS = new Set([
	"format-volume",
	"clear-disk",
	"clear-recyclebin",
	"remove-partition",
	"initialize-disk",
	"invoke-expression",
	"iex",
]);
/** git 需要单独取值的全局选项（子命令在其后） */
const GIT_GLOBAL_WITH_ARG = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--exec-path",
	"--config-env",
]);
/** PowerShell 参数可缩写：`-Rec` / `-Forc` 等价于 `-Recurse` / `-Force` */
const PS_RECURSE_OR_FORCE = /^[-/](?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?|f(?:o(?:r(?:c(?:e)?)?)?)?)$/i;
const CMD_RECURSIVE = /^\/s$/i;
const MAX_DEPTH = 4;

function binName(token: string): string {
	const base = token.toLowerCase().replace(/^.*[\\/]/, "");
	return base.replace(/\.(?:exe|cmd|bat|com)$/, "");
}

interface Tokenized {
	tokens: string[];
	/** 每个 token 首字符在原文里的下标（以引号开头时指向引号），用于回取保留引号的原样子串 */
	starts: number[];
}

/** 引号 / 转义感知的空格分词；重定向操作符及其目标文件、fd 复用（2>&1）不算参数 */
function tokenize(text: string): Tokenized {
	const tokens: string[] = [];
	const starts: number[] = [];
	let current = "";
	let currentStart = 0;
	let quote: string | null = null;
	let dropCurrent = false;
	const add = (ch: string, index: number) => {
		if (current === "") currentStart = index;
		current += ch;
	};
	const flush = () => {
		if (current === "") return;
		if (!dropCurrent) {
			// `{}` 是 find -exec / xargs 的占位符：操作数不在这段文本里，带它的 token 不剥花括号
			// （否则 `'rm -rf {}'` 会被当成未闭合的分组，尾部的 `}` 被剥掉，载荷变成残缺的 `rm -rf {`）
			const placeholder = current.includes("{}");
			const trimmed = current
				// `$(` 开头的 token：剥掉替换前缀，让内层命令名成为 token 本身（`$(curl …` → curl）
				.replace(/^\$\(/, "(")
				.replace(placeholder ? /^[(!]+/ : /^[({!]+/, "")
				.replace(placeholder ? /[)]+$/ : /[)}]+$/, "");
			if (trimmed !== "" && trimmed !== "&") {
				tokens.push(trimmed);
				starts.push(currentStart);
			}
		}
		current = "";
		dropCurrent = false;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < text.length) {
				add(text.charAt(++i), i);
				continue;
			}
			if (ch === quote) {
				quote = null;
				continue;
			}
			add(ch, i);
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			add(text.charAt(++i), i);
			continue;
		}
		if (ch === "'" || ch === '"') {
			if (current === "") currentStart = i;
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			flush();
			continue;
		}
		if (ch === "<" || ch === ">") {
			if (/^\d+$/.test(current)) current = "";
			flush();
			let j = i;
			while (j < text.length && (text.charAt(j) === "<" || text.charAt(j) === ">" || text.charAt(j) === "&"))
				j++;
			const fdDup = text.charAt(j - 1) === "&" && /\d/.test(text.charAt(j));
			if (fdDup) while (/\d/.test(text.charAt(j))) j++;
			else dropCurrent = true;
			i = j - 1;
			continue;
		}
		add(ch, i);
	}
	flush();
	return { tokens, starts };
}

/** 从核心命令首个 token 起的原样子串（保留引号与转义；跳过贴在前面的分组括号 / `!`） */
function coreText(text: string, start: number): string {
	let s = start;
	while (s < text.length && "({!".includes(text.charAt(s))) s++;
	return text.slice(s);
}

/** 进程替换 `<( … )` / `>( … )` 的内层命令（引号 / 转义感知，括号配对） */
function extractProcessSubstitutions(text: string): string[] {
	const out: string[] = [];
	let quote: string | null = null;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charAt(i);
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if ((ch === "<" || ch === ">") && text.charAt(i + 1) === "(") {
			let depth = 1;
			let innerQuote: string | null = null;
			let innerEscaped = false;
			let j = i + 2;
			for (; j < text.length && depth > 0; j++) {
				const c = text.charAt(j);
				if (innerEscaped) {
					innerEscaped = false;
					continue;
				}
				if (c === "\\" && innerQuote !== "'") {
					innerEscaped = true;
					continue;
				}
				if (innerQuote) {
					if (c === innerQuote) innerQuote = null;
					continue;
				}
				if (c === "'" || c === '"') {
					innerQuote = c;
					continue;
				}
				if (c === "(") depth++;
				else if (c === ")") depth--;
			}
			if (depth === 0) {
				out.push(text.slice(i + 2, j - 1));
				i = j - 1;
			}
		}
	}
	return out;
}

function rmHasRecursiveFlag(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--") return false;
		if (arg === "--recursive") return true;
		if (/^-[a-z]+$/i.test(arg) && /[rR]/.test(arg.slice(1))) return true;
	}
	return false;
}

function gitSubcommand(args: string[]): { sub: string; rest: string[] } {
	let i = 0;
	while (i < args.length && (args[i] ?? "").startsWith("-")) {
		const option = args[i] ?? "";
		i += 1;
		if (GIT_GLOBAL_WITH_ARG.has(option)) i += 1;
	}
	return { sub: args[i] ?? "", rest: args.slice(i + 1) };
}

/** fed：操作数不在文本里（xargs 从 stdin 取、find -exec 的 `{}` 被 tokenize 丢弃） */
function isHighRiskCommand(bin: string, args: string[], toolName: ShellTool, fed = false): boolean {
	// `rm -rf` 不带目标（空操作）不算高危：flag 之外至少要有一个操作数（`--` 之后的都算），
	// 或操作数来自 stdin / `{}`（fed）
	if (bin === "rm") {
		const endOfFlags = args.indexOf("--");
		const operands = endOfFlags < 0 ? args.filter((arg) => !arg.startsWith("-")) : args.slice(endOfFlags + 1);
		return (fed || operands.length > 0) && rmHasRecursiveFlag(args);
	}
	if (bin === "rmdir" || bin === "rd")
		return args.some((a) => CMD_RECURSIVE.test(a)) || rmHasRecursiveFlag(args);
	if (bin === "del" || bin === "erase")
		return args.some((a) => CMD_RECURSIVE.test(a) || PS_RECURSE_OR_FORCE.test(a));
	if (DISK_ERASERS.test(bin)) return true;
	if (bin === "git") {
		const { sub, rest } = gitSubcommand(args);
		if (sub === "push")
			return rest.some(
				(arg) =>
					arg === "-f" ||
					arg === "--force" ||
					arg.startsWith("--force-with-lease") ||
					(!arg.startsWith("-") && arg.startsWith("+")),
			);
		if (sub === "reset") return rest.includes("--hard");
		if (sub === "clean")
			return rest.some(
				(arg) => arg.startsWith("--force") || (/^-[a-z]+$/i.test(arg) && /[fF]/.test(arg.slice(1))),
			);
		return false;
	}
	if (bin === "find") {
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] !== "-exec" && args[i] !== "-execdir") continue;
			const end = args.findIndex((a, k) => k > i && (a === ";" || a === "+" || a === "\\;"));
			// 内层命令同样剥包装前缀（sudo / env / xargs …）：带参与不带参两种分析取并集
			const inner = args.slice(i + 1, end < 0 ? undefined : end);
			if (
				[true, false].some((consume) => {
					const analyzed = analyze(
						inner,
						inner.map(() => 0),
						toolName,
						consume,
					);
					// 提权（sudo / doas）在 -exec 里同样要确认：`sudo *` 规则只锚定在整条命令开头
					return analyzed.privileged || isHighRiskCommand(analyzed.bin, analyzed.args, toolName, true);
				})
			)
				return true;
		}
		return false;
	}
	if (POWERSHELL_DELETERS.has(bin) && args.some((a) => PS_RECURSE_OR_FORCE.test(a))) return true;
	return POWERSHELL_DESTROYERS.has(bin);
}

/**
 * `find … -exec <解释器> -c "<载荷>"` 里内联解释器的载荷：isHighRiskCommand 只看得到内层命令名，
 * 载荷要另行递归判定。取 -exec / -execdir 与其结束符（`;` / `+`）之间的部分。
 */
function execPayloads(bin: string, args: string[]): string[] {
	if (bin !== "find") return [];
	const payloads: string[] = [];
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] !== "-exec" && args[i] !== "-execdir") continue;
		const end = args.findIndex((a, k) => k > i && (a === ";" || a === "+" || a === "\\;"));
		const inner = args.slice(i + 1, end < 0 ? undefined : end);
		for (const consume of [true, false]) {
			const analyzed = analyze(
				inner,
				inner.map(() => 0),
				"bash",
				consume,
			);
			if (analyzed.payload && !payloads.includes(analyzed.payload)) payloads.push(analyzed.payload);
		}
	}
	return payloads;
}

interface Analyzed {
	bin: string;
	args: string[];
	/** 核心命令首个 token 在原文里的下标（没有核心命令时为 0） */
	coreStart: number;
	privileged: boolean;
	/** 包装链里有 xargs / parallel：核心命令的操作数来自 stdin */
	stdinFed: boolean;
	/** 包装链里有 env -C / --chdir：核心命令在指定目录下执行 */
	cwdOption: boolean;
	payload: string | null;
	payloadTool: ShellTool;
}

/**
 * 剥掉控制流关键字 / 包装前缀（含其选项与 env 赋值），取核心命令与内联载荷。
 * consumeOptArgs=false 时包装器选项一律不吃实参：与 true 的结果取并集，兜住选项表不全的写法。
 */
function analyze(tokens: string[], starts: number[], toolName: ShellTool, consumeOptArgs: boolean): Analyzed {
	let i = 0;
	let privileged = false;
	let stdinFed = false;
	let cwdOption = false;
	let envSplit: string | null = null;
	let watchPayload: string | null = null;
	let splitToEnd = false;
	const at = (index: number) => tokens[index] ?? "";
	while (i < tokens.length && ASSIGNMENT.test(at(i))) i += 1;
	while (i < tokens.length) {
		const head = binName(at(i));
		if (head === "sudo" || head === "doas") privileged = true;
		if (head === "xargs" || head === "parallel") stdinFed = true;
		else if (!CONTROL_KEYWORDS.has(head) && head !== "timeout" && !WRAPPERS.has(head)) break;
		i += 1;
		if (CONTROL_KEYWORDS.has(head)) continue;
		while (i < tokens.length && (at(i).startsWith("-") || ASSIGNMENT.test(at(i)))) {
			const option = at(i);
			i += 1;
			// 长选项不维护表：`--max-args 2`、`--chdir /x` 这类分写实参的长选项一律按带实参处理，
			// 实参不再被误当成核心命令；不带实参的长选项（`--no-run-if-empty rm`）由 consumeOptArgs=false 的那次兜住
			const longTakesArg = option.startsWith("--") && !option.includes("=");
			const takesArg = consumeOptArgs && (longTakesArg || (WRAPPER_OPT_WITH_ARG[head]?.has(option) ?? false));
			if (head === "env") {
				// `env -S "<string>"`（长选项与贴写形态同理）：string 会按空白拆分后执行
				if (option === "-S" || option === "--split-strings") envSplit = at(i);
				else if (option.startsWith("--split-strings=")) envSplit = option.slice("--split-strings=".length);
				else if (option.startsWith("-S") && option.length > 2) {
					// 贴写形态 `env -S'rm -rf /x'` / `env -Srm -rf /x`：这个 token 只是 string 的开头，其余 token 都是它的参数
					envSplit = [option.slice(2), ...tokens.slice(i)].join(" ");
					splitToEnd = true;
				}
				// `env -C <dir>`：其后的命令在指定目录下执行，相对目标的真实 cwd 不再是项目根
				if (option.startsWith("-C") || option.startsWith("--chdir")) cwdOption = true;
			}
			if (splitToEnd) break;
			if (takesArg) i += 1;
		}
		if (head === "timeout" && /^[\d.]+[smhd]?$/.test(at(i))) i += 1;
		// `watch '<cmd>'` / `parallel '<cmd>'`：带引号的整条命令是单个参数，按内联载荷处理
		if (head === "watch" || head === "parallel") watchPayload = at(i);
	}
	// env -S 贴写形态：其后全部 token 都属于 string，没有独立的核心命令
	if (splitToEnd) i = tokens.length;
	const bin = binName(at(i));
	const args = tokens.slice(i + 1);
	const result: Analyzed = {
		bin,
		args,
		coreStart: starts[i] ?? 0,
		privileged,
		stdinFed,
		cwdOption,
		payload: null,
		payloadTool: toolName,
	};
	if (SHELL_INLINE.has(bin) || bin === "eval") {
		const k = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
		result.payload = bin === "eval" ? args.join(" ") : (args[k + 1] ?? null);
	} else if (bin === "powershell" || bin === "pwsh") {
		const k = args.findIndex((arg) => /^-(?:c|command|ec|encodedcommand)$/i.test(arg));
		const flag = (args[k] ?? "").toLowerCase();
		const raw = args[k + 1] ?? "";
		if (flag === "-ec" || flag === "-encodedcommand") {
			result.payload = /^[A-Za-z0-9+/=]+$/.test(raw) ? Buffer.from(raw, "base64").toString("utf16le") : null;
		} else if (k >= 0) result.payload = args.slice(k + 1).join(" ");
		result.payloadTool = "powershell";
	} else if (bin === "cmd") {
		const k = args.findIndex((arg) => /^\/[ck]$/i.test(arg));
		if (k >= 0) result.payload = args.slice(k + 1).join(" ");
	}
	// `env -S "<string>"`：string 会按空白拆分后执行
	if (envSplit !== null && envSplit !== "") result.payload = envSplit;
	if (watchPayload !== null && watchPayload !== "") result.payload = watchPayload;
	return result;
}

interface CommandPiece {
	text: string;
	/** 本段之后是 `|`（管道）而非 `&&` / `||` / `;` */
	pipeToNext: boolean;
}

/**
 * case 头的廉价预判：段首或空白 / 括号之后的 `case` 单词（引号、反斜杠拆开的拼法也算），命中才做完整分词分析；
 * 只用于省掉重复分词，漏判方向由其后的 coreOf 兜底
 */
const CASE_HEAD_RE = /(?:^|[\s!$(['"])c(?:['"\\]{0,2})a(?:['"\\]{0,2})s(?:['"\\]{0,2})e(?=\s|$|['"])/;
/** 段首的 esac（可带分组括号 / 替换前缀）：case 的结束，不是分支模式 */
const ESAC_RE = /^[(!$]*esac(?:\s|$)/;

/** 与 splitShellSegments 同样的引号 / 转义规则，但保留「下一段是否由管道接入」 */
function splitCommands(command: string): CommandPiece[] {
	const pieces: CommandPiece[] = [];
	let current = "";
	let quote: string | null = null;
	let escaped = false;
	/** 括号层级：子 shell / 命令替换 / 进程替换 / PowerShell 条件里的 `)` 不是分隔符 */
	let parenDepth = 0;
	/** 命令替换 / 进程替换开在哪个括号层级上：其中的分隔符属于内层命令，不切（整段交给替换提取递归判定） */
	const substAt: number[] = [];
	/** 各括号层级上打开着的 case 个数：其分支模式可以带一层括号（`case $x in (a) cmd`、同一 case 的后续分支 `(b) cmd`） */
	const caseByDepth: number[] = [0];
	/** 一段文本分词后的核心命令与末位 token（引号 / 转义形态与 tokenize 一致；analyze 剥掉包装前缀与控制流关键字） */
	const coreOf = (text: string): { bin: string; last: string } => {
		const { tokens } = tokenize(text);
		return {
			bin: analyze(
				tokens,
				tokens.map(() => 0),
				"bash",
				true,
			).bin,
			last: tokens[tokens.length - 1] ?? "",
		};
	};
	const push = (pipeToNext: boolean) => {
		const trimmed = current.trim();
		if (trimmed) {
			// case / esac 按核心命令识别：`echo esac` 里的 esac 是数据，不会提前关掉 case；
			// 以 `)` 结尾的 esac 段（`esac)`）已在括号闭合处记过账
			const { bin } = coreOf(trimmed);
			const open = caseByDepth[parenDepth] ?? 0;
			caseByDepth[parenDepth] = open;
			if (bin === "case") caseByDepth[parenDepth] = open + 1;
			else if (bin === "esac" && open > 0 && !trimmed.endsWith(")")) caseByDepth[parenDepth] = open - 1;
			pieces.push({ text: trimmed, pipeToNext: false });
		}
		const last = pieces[pieces.length - 1];
		if (pipeToNext && last) last.pipeToNext = true;
		current = "";
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command.charAt(i);
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			current += ch;
			quote = ch;
			continue;
		}
		// 替换体内的分隔符属于内层命令：不切
		if ((ch === "&" || ch === "|") && substAt.length > 0) {
			current += ch;
			continue;
		}
		if ((ch === ";" || ch === "\n" || ch === "\r") && substAt.length > 0) {
			current += ch;
			continue;
		}
		if (ch === "&" || ch === "|") {
			const prev = current.trimEnd();
			// 重定向复制 fd（2>&1、<&0）不是命令分隔
			if (ch === "&" && (prev.endsWith(">") || prev.endsWith("<"))) {
				current += ch;
				continue;
			}
			const doubled = command.charAt(i + 1) === ch;
			if (doubled) i++;
			push(ch === "|" && !doubled);
			continue;
		}
		if (ch === "(" && i > 0 && "$<>".includes(command.charAt(i - 1))) {
			// `$(` / `<(` / `>(`：命令替换 / 进程替换的开头，记录其所在的括号层级
			substAt.push(parenDepth);
			parenDepth += 1;
			caseByDepth[parenDepth] = 0;
			current += ch;
			continue;
		}
		if (ch === "(") {
			// case 分支模式的括号不计入层级（其 `)` 仍然是模式的结束）：`case $x in (a) cmd` 的首个分支看
			// 括号前是否为 case 头（核心命令是 case、末位 token 是 in），同一 case 的后续分支 `(b) cmd` 则在段首
			const soFar = current.trim();
			const core = soFar !== "" && CASE_HEAD_RE.test(soFar) ? coreOf(soFar) : { bin: "", last: "" };
			const patternParen =
				soFar === "" ? (caseByDepth[parenDepth] ?? 0) > 0 : core.bin === "case" && core.last === "in";
			if (!patternParen) {
				parenDepth += 1;
				caseByDepth[parenDepth] = 0;
			}
			current += ch;
			continue;
		}
		if (ch === ")") {
			if (parenDepth === 0) {
				// 括号外未加引号的 `)`：case 分支的模式到此为止，其后才是命令（`case $x in a) rm -rf y`）
				push(false);
				continue;
			}
			// 括号里的 case：分支模式的 `)` 既不是括号也不是替换的闭合（`(case $x in *) rm -rf x`、同一 case 的
			// 后续分支）。本层有打开的 case，或本段是 case 头（替换体内看最后一个 `$(` 之后的部分）才算；
			// 误切只是多出几段各自判定（fail-safe），漏切才会让分支体藏在模式后面
			const soFar = current.trim();
			const open = caseByDepth[parenDepth] ?? 0;
			const closesSubst = substAt[substAt.length - 1] === parenDepth - 1;
			let patternEnd = false;
			// 仍然等在分支模式上的 case 头 / case 体里，段内不会出现分隔符；替换体内不切段，整条 case 语句都留在
			// 同一段里（`$(case $x in (a) rm -rf x;; esac)`），那不是在等模式结束
			const head = closesSubst ? soFar.slice(soFar.lastIndexOf("$(") + 2) : soFar;
			if (!ESAC_RE.test(soFar) && !/[;\n\r]/.test(head) && (open > 0 || CASE_HEAD_RE.test(soFar))) {
				const core = head === "" ? null : coreOf(head);
				patternEnd = core === null ? open > 0 : core.bin !== "esac" && (core.bin === "case" || open > 0);
			}
			if (closesSubst && !patternEnd) {
				substAt.pop();
				parenDepth -= 1;
				current += ch;
			} else if (patternEnd) {
				push(false);
			} else {
				// 括号闭合：本层的 case 到此为止（`esac)` 的账记在这里）
				caseByDepth[parenDepth] = 0;
				parenDepth -= 1;
				current += ch;
			}
			continue;
		}
		// 后随空白或紧接在 `)` 之后的 `{`、前导空白的 `}`：函数定义体 / PowerShell 脚本块与外层命令切开
		// （`f(){ rm -rf y; }`、`if ($x) { Remove-Item -Recurse y }`）；`${var}`、`{a,b}`、`-I{}` 不受影响
		if (ch === "{" && (/\s/.test(command.charAt(i + 1)) || current.trimEnd().endsWith(")"))) {
			push(false);
			continue;
		}
		if (ch === "}" && /\s$/.test(current)) {
			push(false);
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "\r") {
			push(false);
			continue;
		}
		current += ch;
	}
	push(false);
	return pieces;
}
function coreBinOf(command: string, toolName: ShellTool): string {
	const { tokens, starts } = tokenize(command);
	return analyze(tokens, starts, toolName, true).bin;
}

/**
 * 命令里需要确认的高危段（token 级判定）。包装形态的命中取核心命令文本、内联载荷 / 命令替换的命中取内层文本，
 * 这样段豁免钩子（临时区 rm）与记忆键看到的都是真正的 rm / rd 段。depth 防御递归深度。
 */
export function structuralAsks(command: string, toolName: ShellTool, depth = 0): StructuralHit[] {
	if (depth > MAX_DEPTH || !command.trim()) return [];
	const hits: StructuralHit[] = [];
	const push = (hit: StructuralHit) => {
		const existing = hits.find((item) => item.text === hit.text);
		if (!existing) hits.push(hit);
		// 同文本的命中只留一条，但「目标不可证明」的标记取并集（宁可多弹）
		else if (hit.unproven) existing.unproven = true;
	};
	let pipeline: string[] = [];
	let pipedFromDownload = false;
	// 内层文本（替换体 / 内联载荷 / find -exec 的解释器载荷）里此前有 cd：其中的命中不适用临时区豁免
	const inner = (innerText: string, innerTool: ShellTool): StructuralHit[] => {
		const cwdChanged = changesCwd(innerText);
		return structuralAsks(innerText, innerTool, depth + 1).map((hit) =>
			cwdChanged ? { ...hit, unproven: true } : hit,
		);
	};
	for (const piece of splitCommands(command)) {
		const { tokens, starts } = tokenize(piece.text);
		const primary = analyze(tokens, starts, toolName, true);
		const secondary = analyze(tokens, starts, toolName, false);
		// 两次分析的核心命令与载荷都相同才只跑一次（载荷不同时第二次分析仍可能给出另一个内联载荷）
		const analyses =
			primary.bin === secondary.bin && primary.payload === secondary.payload
				? [primary]
				: [primary, secondary];
		// env -S 贴写形态两次分析都没有核心命令：用载荷的首个词（`curl … | env -S'sh'` 仍是下载器喂解释器）
		const bin = primary.bin || secondary.bin || (primary.payload ? coreBinOf(primary.payload, toolName) : "");
		// 命令替换 $(…) / 反引号、进程替换 <(…) 的内层命令照常执行，逐个判定
		const feeds = [...extractSubstitutions(piece.text), ...extractProcessSubstitutions(piece.text)];
		for (const feed of feeds) for (const hit of inner(feed, toolName)) push(hit);
		const fedByDownload = feeds.some((feed) => DOWNLOADERS.has(coreBinOf(feed, toolName)));
		if ((pipedFromDownload || fedByDownload) && INTERPRETERS.has(bin))
			push({ text: [...pipeline, piece.text].join(" | "), exact: true });
		for (const analyzed of analyses) {
			if (analyzed.privileged) push({ text: piece.text, exact: false });
			if (isHighRiskCommand(analyzed.bin, analyzed.args, toolName, analyzed.stdinFed))
				// 操作数来自 stdin（xargs / parallel）：文本里的目标不是全部目标，临时区豁免不适用
				push({
					text: coreText(piece.text, analyzed.coreStart),
					exact: true,
					...(analyzed.stdinFed ? { unproven: true } : {}),
				});
			// `find … -exec sh -c '…'`：内层解释器的载荷递归判定
			for (const payload of execPayloads(analyzed.bin, analyzed.args))
				for (const hit of inner(payload, analyzed.payloadTool)) push(hit);
			if (analyzed.payload) for (const hit of inner(analyzed.payload, analyzed.payloadTool)) push(hit);
		}
		if (piece.pipeToNext) {
			pipeline = [...pipeline, piece.text];
			pipedFromDownload = pipedFromDownload || DOWNLOADERS.has(bin);
		} else {
			pipeline = [];
			pipedFromDownload = false;
		}
	}
	return hits;
}

/** 规则 / 记忆求值之后的结构化收紧：只把 allow 抬到 ask（或经段豁免钩子改写为 temporary 分区动作） */
export function structuralAction(
	command: string,
	toolName: ShellTool,
	segmentOverride?: (segment: string) => PermissionAction | null,
	isRemembered?: (segment: string) => boolean,
): { action: PermissionAction; segment: string } | null {
	let strictest: { action: PermissionAction; segment: string } | null = null;
	for (const hit of structuralAsks(command, toolName)) {
		// 临时区豁免照旧经 segmentOverride 生效（返回 temporary 分区动作；deny 地板语义不变）；
		// 目标不可证明在临时区的命中（先 cd 后 rm、操作数来自 stdin）不豁免
		const action = hit.unproven ? "ask" : (segmentOverride?.(hit.text) ?? "ask");
		// 记忆：结构化命中只认整段精确键（patternMatchesText 对破坏性命令已排除通配键）；
		// 钩子给出的 deny（temporary=deny）不可被记忆覆盖，记忆只对 ask 生效
		if (action === "ask" && isRemembered?.(hit.text)) continue;
		if (action === "allow") continue;
		// 多个命中取最严：钩子按段返回不同动作时，靠前的 ask 不能盖住靠后的 deny；同级取第一个（弹窗定位段不变）
		if (!strictest || (action === "deny" && strictest.action !== "deny"))
			strictest = { action, segment: hit.text };
	}
	return strictest;
}

/** 改变 cwd 的命令：bash 的 cd / pushd / popd，PowerShell 另有 Set-Location / Push-Location / Pop-Location 及其别名 */
const CWD_CHANGERS = new Set([
	"cd",
	"pushd",
	"popd",
	"set-location",
	"push-location",
	"pop-location",
	"sl",
	"chdir",
]);
/** 在当前 shell 内执行、内容无法静态判定的命令（source / `.`）：脚本里可以有 cd，一律按会改变 cwd 处理 */
const CWD_OPAQUE = new Set(["source", "."]);

/**
 * 命令里是否有段会改变 cwd（任一段算，含子 shell 里的 cd：同一括号组内其后的 rm 目标按改后的 cwd 解析）。
 * 按切段后各段的核心命令判断（包装前缀、引号、转义、大小写归一）：`"cd" /x`、`\cd /x`、`builtin cd /x`、
 * PowerShell `Set-Location x` 都算；`env -C <dir>`、source 的脚本、内联载荷里的 cd（`bash -c "cd / && rm -rf x"`、
 * `eval "cd /"`）、带变量 / 命令替换而无从判定的载荷（`eval $x`）同样算；引号里的 `cd`
 * （`git commit -m "a; cd b"`）不改变 cwd，不算。
 */
export function changesCwd(command: string, depth = 0): boolean {
	// 深度上限与 structuralAsks 一致：再深的载荷无从判定，按会改变 cwd 处理（宁可多弹）
	if (depth > MAX_DEPTH) return true;
	return splitCommands(command).some((piece) => {
		const { tokens, starts } = tokenize(piece.text);
		const analyzed = analyze(tokens, starts, "bash", true);
		if (CWD_CHANGERS.has(analyzed.bin) || CWD_OPAQUE.has(analyzed.bin) || analyzed.cwdOption) return true;
		if (analyzed.payload === null) return false;
		// 载荷里带变量 / 命令替换（`eval $x`）无从判定：按会改变 cwd 处理（与 source 同一口径）
		if (/[$`]/.test(analyzed.payload)) return true;
		// 内联载荷里的 cd 对同一载荷里的 rm 同样生效：递归判定（载荷每层变短，必然终止）
		return changesCwd(analyzed.payload, depth + 1);
	});
}
