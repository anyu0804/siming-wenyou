import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/**
 * 系统临时区判定 + rm 目标提取（纯函数，供权限门控的地理分区豁免使用）。
 * 设计与边界语义表见 .local/docs/design/spec/permission-tmp-zone.md §5.2/§5.3。
 */

let cachedRoots: string[] | undefined;

/** 判断 target 是否严格位于 root 内（含 root 本身），避免 ..notes.md 等合法文件名被 startsWith("..") 误判越界 */
export function isPathInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

/**
 * 临时区根集合（POSIX：os.tmpdir() ∪ /tmp 双拼写；Windows：仅信任 os.tmpdir() 及其 realpath，不放行裸 /tmp）：
 * macOS 实测（2026-08 双重复核）：os.tmpdir() 字面 = /var/folders/<a>/<b>/T（$TMPDIR 形态，
 * agent/工具最常用）；realpath = /private/var/folders/...（/var 本身是 symlink，两拼写 inode 同址）。
 * 权限匹配文本经 path.resolve（纯词法、不解 symlink），只收 realpath 根会漏掉字面拼写 → 两拼写都收。
 * 进程内计算一次并缓存。
 */
export function temporaryRoots(): string[] {
	if (cachedRoots) return cachedRoots;
	const roots = new Set<string>();
	const literal = resolve(tmpdir());
	roots.add(literal);
	try {
		roots.add(realpathSync(literal));
	} catch {
		// realpath 失败（目录异常消失等）保留字面根即可
	}
	if (process.platform !== "win32") {
		roots.add("/tmp");
		try {
			roots.add(realpathSync("/tmp"));
		} catch {
			// 非 POSIX 平台无 /tmp
		}
	}
	cachedRoots = [...roots];
	return cachedRoots;
}

/** abs 是否落在任一临时区根下（含根本身）。abs 必须是绝对路径；内部自行 resolve（穿越在此塌缩）。 */
export function isTemporaryPath(abs: string): boolean {
	const target = resolve(abs);
	return temporaryRoots().some((root) => isPathInsideRoot(root, target));
}

/** 段首 token 是否为 rm（rm 家族判定；sudo rm / xargs rm / find -exec 的首 token 不是 rm → 不豁免）。 */
export function isRmSegment(segment: string): boolean {
	const first = segment.trim().split(/\s+/)[0] ?? "";
	return first === "rm";
}

interface SegmentToken {
	/** 剥引号后的字面文本 */
	text: string;
	/** 是否曾加引号（引号内 * / ? 是字面字符，不算 glob——bash 语义） */
	quoted: boolean;
	expands: boolean;
	glob: boolean;
}

/**
 * 引号感知 tokenize：引号外空白切分，剥配对引号并记录 quoted 标志。
 * 对非单引号上下文中可能改变引号/展开边界的反斜杠转义（如 `\'$(id)\'`、`\"`、`\\`、尾反斜杠等）
 * 一律 fail-safe 返回空列表拒绝豁免，同时保留 Windows 常规路径分隔符（`\` 后接普通文件名字符）。
 */
function tokenizeSegment(segment: string): SegmentToken[] {
	const tokens: SegmentToken[] = [];
	let current = "";
	let quoted = false;
	let expands = false;
	let glob = false;
	let quote: string | null = null;
	const push = () => {
		if (current.length > 0 || quoted) {
			tokens.push({ text: current, quoted, expands, glob });
			current = "";
			quoted = false;
			expands = false;
			glob = false;
		}
	};
	for (let i = 0; i < segment.length; i++) {
		const ch = segment.charAt(i);
		if (quote !== "'" && ch === "\\") {
			const next = segment[i + 1];
			if (next === undefined || next === "\\" || /['"$`~{}*?[\s]/.test(next)) return [];
		}
		if (quote !== "'" && (ch === "$" || ch === "`")) expands = true;
		if (quote) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			quoted = true;
			continue;
		}
		if (/\s/.test(ch)) {
			push();
			continue;
		}
		if ("{}~".includes(ch)) expands = true;
		if ("*?[".includes(ch)) glob = true;
		current += ch;
	}
	if (quote) return [];
	push();
	return tokens;
}

/** env 赋值前缀形态：VAR=val（shell 前缀赋值，rm 段内出现时跳过、不当路径） */
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * rm 段豁免判定：引号感知 tokenize → 跳过 flag / `--` 前的赋值前缀 → 剩余 token 全部视为
 * 路径参数 → 绝对路径直接判、相对路径按 cwd resolve → 存在路径参数且全部落在临时区才豁免。
 * 任一 token 判不中（变量、~、相对路径落界外、混合目标）→ false（fail-safe：宁可多弹，不可误放）。
 * cwd 缺省时相对路径无从证明 → 仅全绝对路径目标可判（fail-safe）。
 */
export function rmSegmentExempt(segment: string, cwd?: string): boolean {
	if (!isRmSegment(segment)) return false;
	const tokens = tokenizeSegment(segment);
	const paths: SegmentToken[] = [];
	let endOfFlags = false;
	for (const token of tokens.slice(1)) {
		if (token.expands) return false;
		if (!endOfFlags && !token.quoted && token.text === "--") {
			endOfFlags = true;
			continue;
		}
		// flag：- 开头的未引号 token（"-" 单独是 stdin 参数，按路径处理 → fail-safe）
		if (!endOfFlags && !token.quoted && token.text.startsWith("-") && token.text.length > 1) {
			continue;
		}
		// 赋值前缀仅在首个路径参数之前（VAR=val cmd 形态的前缀位置）跳过
		if (!endOfFlags && paths.length === 0 && !token.quoted && ASSIGNMENT_PREFIX.test(token.text)) {
			continue;
		}
		paths.push(token);
	}
	if (paths.length === 0) return false;
	// 占位符（find -exec / xargs 的 `{}`）的真实目标不在这段文本里，无从证明落在临时区 → 不豁免（fail-safe）
	if (paths.some((p) => p.text.includes("{}"))) return false;
	if (cwd === undefined && paths.some((p) => !isAbsolute(p.text))) return false;
	return paths.every((token) => {
		if (token.glob && /(?:^|[\\/])\.\.(?:$|[\\/])/.test(token.text)) return false;
		const target = resolve(cwd ?? "", token.text);
		return isTemporaryPath(target) && isTemporaryPath(dirname(target));
	});
}
