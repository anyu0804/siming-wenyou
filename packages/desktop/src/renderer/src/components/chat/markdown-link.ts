/** Markdown 链接不能按 app 页面 URL 解析：相对文件路径必须交给会话 cwd。 */
export type MarkdownLink =
	| { kind: "external"; url: string }
	| { kind: "file"; target: string }
	| { kind: "anchor" }
	| { kind: "unsupported" };

/** Windows 盘符绝对路径（如 `D:/...`、`C:\...`） */
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const LOCAL_FILE_URL_RE = /^file:\/\/(?:localhost)?\/(?![\\/])/i;
/** 合法 URI scheme 至少 2 个字符，避免把单字母 Windows 盘符误判成协议 */
const URI_SCHEME_RE = /^[a-z][a-z\d+.-]+:/i;

/** 会话目录必须是本地文件系统的绝对路径。 */
export function isLocalMarkdownCwd(cwd: string): boolean {
	return WINDOWS_DRIVE_PATH_RE.test(cwd) || /^\/(?![\\/])/.test(cwd);
}

export function isAbsoluteMarkdownFileTarget(target: string): boolean {
	const trimmed = target.trim();
	return (
		LOCAL_FILE_URL_RE.test(trimmed) ||
		isLocalMarkdownCwd(trimmed) ||
		trimmed === "~" ||
		trimmed.startsWith("~/") ||
		trimmed.startsWith("~\\")
	);
}

export function classifyMarkdownLink(href: string): MarkdownLink {
	const target = href.trim();
	if (!target) return { kind: "unsupported" };
	if (target.startsWith("#")) return { kind: "anchor" };
	if (/^https?:\/\//i.test(target)) return { kind: "external", url: target };
	let decoded = target;
	try {
		decoded = decodeURIComponent(target).trimStart();
	} catch {
		// 文件名可含裸 %，主进程同样保留原文。
	}
	if (/^[\\/]{2}/.test(decoded) || (/^file:/i.test(decoded) && !LOCAL_FILE_URL_RE.test(decoded))) {
		return { kind: "unsupported" };
	}
	if (URI_SCHEME_RE.test(target) && !isAbsoluteMarkdownFileTarget(target)) {
		return { kind: "unsupported" };
	}
	return { kind: "file", target };
}
