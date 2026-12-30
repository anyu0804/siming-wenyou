import type { PolicyDocxFont } from "@percho/shared";
import {
	Fragment,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { getPi } from "../../api";
import { pushExtensionToast } from "../../stores/toasts";
import { fillWenyouPrompt, useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { MoreIcon } from "../icons";
import { formatShortTime, isRemoteCwd, unwrapCwdPath } from "./wenyou-helpers";

export type PolicyPreviewBlock =
	| { kind: "subheading"; text: string; key: string }
	| { kind: "list-item"; text: string; bullet?: boolean; key: string }
	| { kind: "paragraph"; text: string; key: string };

/** 识别条陈/列表项起始行：`一、`、`（一）`、`1、`、`1.`、`- `、以及 `**条目标题**：内容` / `条目：内容` */
const UNORDERED_ITEM_RE = /^[-*+•·]\s+(.+)$/;
const ORDERED_ITEM_RE =
	/^(?:\d{1,3}(?:\.\s+|\s*[、)）]\s*)|[一二三四五六七八九十百]+[、.．]\s*|[（(][一二三四五六七八九十百\d]+[)）]\s*)/;
const COLON_ITEM_RE = /^(?:\*\*[^*\n]{1,24}\*\*|[^：:，。！？；,.!?;]{1,20})[：:]\s*\S/;
const HORIZONTAL_RULE_RE = /^(?:---+|\*\*\*+|___+)$/;

function stripControlChars(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; i += 1) {
		const code = input.charCodeAt(i);
		out += code < 32 ? "-" : input[i];
	}
	return out;
}

/** 清洗另存为 `.docx` 的默认文件名：去除 `/`/`:` 等非法字符、尾随点空格与保留名 */
export function sanitizePolicyFileName(rawName: string, fallback = "国策文书.docx"): string {
	const withoutExt = rawName.trim().replace(/\.docx$/i, "");
	const cleaned = stripControlChars(withoutExt)
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s*-\s*/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[\s.-]+|[\s.-]+$/g, "")
		.slice(0, 100)
		.replace(/[\s.]+$/g, "");
	if (!cleaned) return fallback;
	const safeStem = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned) ? `${cleaned}-doc` : cleaned;
	return `${safeStem}.docx`;
}

/** 拆分自然段与条陈/列表项用于公文纸面预览，避免无空行条陈粘成一行 */
export function parsePolicyParagraphs(content: string): {
	heading?: string;
	paragraphs: string[];
	blocks: PolicyPreviewBlock[];
} {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	let heading: string | undefined;
	const blocks: PolicyPreviewBlock[] = [];
	let buffer: { kind: "paragraph" | "list-item"; bullet?: boolean; lines: string[]; lineNo: number } | null =
		null;

	const flush = () => {
		if (!buffer || buffer.lines.length === 0) {
			buffer = null;
			return;
		}
		const text = buffer.lines.join(" ").trim();
		if (text) {
			const key = `${buffer.kind}-${buffer.lineNo}`;
			blocks.push(
				buffer.kind === "list-item"
					? { kind: "list-item", text, key, ...(buffer.bullet ? { bullet: true } : {}) }
					: { kind: "paragraph", text, key },
			);
		}
		buffer = null;
	};

	for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
		const rawLine = lines[lineNo] ?? "";
		const line = rawLine.trim();
		if (!line) {
			flush();
			continue;
		}
		if (HORIZONTAL_RULE_RE.test(line)) {
			flush();
			continue;
		}
		if (!heading && /^#\s+(.+)$/.test(line)) {
			heading = line.replace(/^#\s+/, "").trim();
			continue;
		}
		if (/^#{2,6}\s+/.test(line)) {
			flush();
			blocks.push({ kind: "subheading", text: line.replace(/^#{2,6}\s+/, "").trim(), key: `sub-${lineNo}` });
			continue;
		}
		const normalizedLine = line.replace(/^>\s*/, "").trim();
		if (!normalizedLine) {
			flush();
			continue;
		}
		const unordered = normalizedLine.match(UNORDERED_ITEM_RE);
		if (unordered?.[1]) {
			flush();
			buffer = { kind: "list-item", bullet: true, lines: [unordered[1].trim()], lineNo };
			continue;
		}
		if (ORDERED_ITEM_RE.test(normalizedLine) || COLON_ITEM_RE.test(normalizedLine)) {
			flush();
			buffer = { kind: "list-item", lines: [normalizedLine], lineNo };
			continue;
		}
		if (!buffer) {
			buffer = { kind: "paragraph", lines: [normalizedLine], lineNo };
		} else {
			buffer.lines.push(normalizedLine);
		}
	}
	flush();
	return { heading, blocks, paragraphs: blocks.map((b) => b.text) };
}

/** 轻量行内富文本解析：将 `***加粗斜体***` / `**加粗**` / `*斜体*` / `` `行内代码` `` 转为真实节点 */
const INLINE_RICH_RE = /(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|\*(?!\s)[^*\n]+?(?<!\s)\*|`[^`\n]+?`)/g;

export function renderPolicyInlineRichText(text: string): ReactNode[] {
	const nodes: ReactNode[] = [];
	let cursor = 0;
	let key = 0;
	for (const match of text.matchAll(INLINE_RICH_RE)) {
		const index = match.index ?? -1;
		const token = match[0];
		if (index < 0 || !token) continue;
		if (index > cursor) {
			nodes.push(<Fragment key={key++}>{text.slice(cursor, index)}</Fragment>);
		}
		if (token.startsWith("***") && token.endsWith("***") && token.length > 6) {
			nodes.push(
				<strong key={key++} className="font-semibold text-ink">
					<em className="italic">{token.slice(3, -3)}</em>
				</strong>,
			);
		} else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
			nodes.push(
				<strong key={key++} className="font-semibold text-ink">
					{token.slice(2, -2)}
				</strong>,
			);
		} else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
			nodes.push(
				<em key={key++} className="italic">
					{token.slice(1, -1)}
				</em>,
			);
		} else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
			nodes.push(
				<code key={key++} className="rounded bg-hover px-1 py-0.5 font-mono text-ui-15">
					{token.slice(1, -1)}
				</code>,
			);
		} else {
			nodes.push(<Fragment key={key++}>{token}</Fragment>);
		}
		cursor = index + token.length;
	}
	if (cursor < text.length) {
		nodes.push(<Fragment key={key++}>{text.slice(cursor)}</Fragment>);
	}
	return nodes.length > 0 ? nodes : [text];
}

export const DRAFT_POLICY_PROMPT = [
	"请读取最新局势书与设定及国力实册，为我起草本轮玩家行动。",
	"默认用现代白话、客观的第三人称写自然段或简短条目，以阵营或机构为主语；只有玩家明确指定时，才用文言、奏疏体或第一人称。",
	"区分已裁定事实和拟采取的行动，不把回合号、考古分期或地图编号写成角色已知的设定，不替玩家新增立场、行动或结果。",
	"定稿后通过 wenyou_write_policy_docx 生成思源宋体排版 Word (.docx) 文档。",
].join("");

const menuItemClass =
	"flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-ui-15 text-ink hover:bg-hover focus-visible:bg-hover";

/** Tab 2 — 国策书案 (.docx) 只读纸面预览面板 */
export function PolicyDeskPanel() {
	const cwd = useWenyouCanvasStore((s) => s.cwd);
	const overview = useWenyouCanvasStore((s) => s.overview);
	const selectedPolicyId = useWenyouCanvasStore((s) => s.selectedPolicyId);
	const setSelectedPolicyId = useWenyouCanvasStore((s) => s.setSelectedPolicyId);

	const [exporting, setExporting] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const menuId = useId();
	const moreRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	const policies = overview?.policies ?? [];
	const currentPolicy = policies.find((p) => p.id === selectedPolicyId) ?? policies[0] ?? null;

	useEffect(() => {
		if (!menuOpen) return;
		menuRef.current?.querySelector("button")?.focus({ preventScroll: true });
		const dismiss = (event: PointerEvent) => {
			const target = event.target as Node;
			if (!menuRef.current?.contains(target) && !moreRef.current?.contains(target)) setMenuOpen(false);
		};
		document.addEventListener("pointerdown", dismiss, true);
		return () => document.removeEventListener("pointerdown", dismiss, true);
	}, [menuOpen]);

	const closeMenu = () => {
		setMenuOpen(false);
		moreRef.current?.focus({ preventScroll: true });
	};

	const navigateMenu = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Tab") {
			closeMenu();
			return;
		}
		if (event.key === "Escape") {
			event.stopPropagation();
			event.preventDefault();
			closeMenu();
			return;
		}
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const items = Array.from(
			event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
		);
		if (items.length === 0) return;
		const index = items.indexOf(document.activeElement as HTMLButtonElement);
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? items.length - 1
					: (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
		items[next]?.focus();
	};

	const rawCwd = unwrapCwdPath(cwd);
	const remote = isRemoteCwd(cwd);

	const parsed = useMemo(
		() => (currentPolicy ? parsePolicyParagraphs(currentPolicy.content) : null),
		[currentPolicy],
	);

	const stats = useMemo(() => {
		if (!currentPolicy || !parsed) return { chars: 0, paras: 0 };
		const cleanChars = currentPolicy.content.replace(/\s+/g, "").length;
		return { chars: cleanChars, paras: parsed.blocks.length };
	}, [currentPolicy, parsed]);

	const handleExportDocx = async (font?: PolicyDocxFont) => {
		if (!rawCwd || !currentPolicy?.docxPath) return;
		if (remote) {
			pushExtensionToast("warning", "远端项目的 .docx 文件请在服务器上直接获取", "司命");
			return;
		}
		setExporting(true);
		try {
			const suffix = font === "simsun" ? "-宋体兼容" : "";
			const defaultName = sanitizePolicyFileName(`${currentPolicy.serialNo}-${currentPolicy.title}${suffix}`);
			const savedPath = await getPi().wenyouExportDocxDialog({
				cwd: rawCwd,
				relPath: currentPolicy.docxPath,
				defaultName,
				...(font ? { font } : {}),
			});
			if (savedPath) {
				pushExtensionToast(
					"info",
					font === "simsun" ? `已另存为宋体兼容 Word 文档：${savedPath}` : `已另存为 Word 文档：${savedPath}`,
					"司命",
				);
			}
		} catch (error) {
			pushExtensionToast(
				"error",
				`导出 Word 文档失败：${error instanceof Error ? error.message : String(error)}`,
				"司命",
			);
		} finally {
			setExporting(false);
		}
	};

	const handleRevealFile = async () => {
		if (!rawCwd || !currentPolicy) return;
		if (remote) {
			pushExtensionToast("warning", "远端文件不支持在本地文件管理器定位", "司命");
			return;
		}
		try {
			await getPi().wenyouRevealFile({
				cwd: rawCwd,
				relPath: currentPolicy.docxPath ?? currentPolicy.markdownPath,
			});
		} catch (error) {
			pushExtensionToast(
				"error",
				`打开目录失败：${error instanceof Error ? error.message : String(error)}`,
				"司命",
			);
		}
	};

	const handleDraftPrompt = () => {
		closeMenu();
		fillWenyouPrompt(DRAFT_POLICY_PROMPT);
	};

	return (
		<div className="wy-policy-desk flex h-full min-h-0 flex-col">
			{currentPolicy && (
				<div className="relative shrink-0">
					<div className="wy-toolbar">
						<span className="mr-auto text-ui-13 text-ink-dim tabular-nums">
							{stats.chars} 字 · {stats.paras} 段
						</span>
						<button
							type="button"
							disabled={exporting || !currentPolicy.docxPath}
							onClick={() => void handleExportDocx()}
							className="wy-primary"
							title={currentPolicy.docxPath ? "另存为 Word 文档" : "这份国策还未生成 Word 文档"}
						>
							{exporting ? "导出中…" : "另存为 Word"}
						</button>
						<button
							ref={moreRef}
							type="button"
							className="wy-btn"
							aria-label="更多国策操作"
							aria-haspopup="menu"
							aria-expanded={menuOpen}
							aria-controls={menuOpen ? menuId : undefined}
							onClick={() => setMenuOpen(!menuOpen)}
							onKeyDown={(event) => {
								if (event.key !== "ArrowDown") return;
								event.preventDefault();
								setMenuOpen(true);
							}}
						>
							<MoreIcon size={18} />
						</button>
					</div>
					{menuOpen && (
						<div
							ref={menuRef}
							id={menuId}
							role="menu"
							aria-label="国策操作"
							className="absolute top-full right-4 z-30 mt-1 max-h-[55vh] min-w-36 max-w-[calc(100%-2rem)] overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-pop"
							onKeyDown={navigateMenu}
							onBlur={(event) => {
								if (
									event.relatedTarget !== moreRef.current &&
									!event.currentTarget.contains(event.relatedTarget)
								) {
									setMenuOpen(false);
								}
							}}
						>
							<button
								type="button"
								role="menuitem"
								tabIndex={-1}
								className={menuItemClass}
								onClick={handleDraftPrompt}
							>
								起草国策
							</button>
							<button
								type="button"
								role="menuitem"
								tabIndex={-1}
								className={menuItemClass}
								onClick={() => {
									closeMenu();
									void handleRevealFile();
								}}
							>
								所在目录
							</button>
							<button
								type="button"
								role="menuitem"
								tabIndex={-1}
								disabled={exporting || !currentPolicy.docxPath}
								className={`${menuItemClass} disabled:cursor-default disabled:opacity-45`}
								title={
									currentPolicy.docxPath
										? "导出系统宋体（SimSun）兼容版 Word，未安装思源宋体的设备打开也不走样"
										: "这份国策还未生成 Word 文档"
								}
								onClick={() => {
									closeMenu();
									void handleExportDocx("simsun");
								}}
							>
								另存为 Word（宋体兼容）
							</button>
							{policies.length > 1 && (
								<fieldset
									aria-label="选择国策文书"
									className="mt-1 w-72 min-w-0 max-w-full border-t border-border pt-1"
								>
									{policies.map((policy) => {
										const label = [policy.serialNo, policy.title, policy.turnLabel]
											.filter(Boolean)
											.join(" · ");
										return (
											<button
												key={policy.id}
												type="button"
												role="menuitemradio"
												aria-checked={currentPolicy.id === policy.id}
												tabIndex={-1}
												className={menuItemClass}
												title={label}
												onClick={() => {
													closeMenu();
													setSelectedPolicyId(policy.id);
												}}
											>
												<span className="truncate">{label}</span>
												{currentPolicy.id === policy.id && (
													<span aria-hidden="true" className="ml-auto">
														✓
													</span>
												)}
											</button>
										);
									})}
								</fieldset>
							)}
						</div>
					)}
				</div>
			)}

			<div key={currentPolicy?.id} className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				{currentPolicy && parsed ? (
					<article
						className="wy-card mx-auto max-w-[54rem] select-text px-[clamp(1.5rem,5%,3.5rem)] py-9"
						style={{
							fontFamily:
								'"Source Han Serif SC", "思源宋体", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "STSong", "SimSun", "宋体", serif',
						}}
					>
						<header className="pb-5 text-center">
							<h2 className="text-ui-28 font-semibold tracking-wide break-words text-ink">
								{renderPolicyInlineRichText(parsed.heading || currentPolicy.title)}
							</h2>
							<p className="mt-2.5 text-ui-13 text-ink-dim">
								{[
									`编号 ${currentPolicy.serialNo}`,
									currentPolicy.actor,
									currentPolicy.turnLabel,
									formatShortTime(currentPolicy.createdAt),
								]
									.filter(Boolean)
									.join(" · ")}
							</p>
						</header>
						<div className="fade-rule" />
						<div className="mt-6 space-y-4 text-ui-15 leading-[1.95] text-ink">
							{parsed.blocks.map((block) => {
								if (block.kind === "subheading") {
									return (
										<h3 key={block.key} className="pt-1 text-ui-18 font-semibold text-ink break-words">
											{renderPolicyInlineRichText(block.text)}
										</h3>
									);
								}
								if (block.kind === "list-item" && block.bullet) {
									return (
										<p key={block.key} className="pl-[1.5em] -indent-[0.9em] break-words">
											<span className="mr-1.5 text-ink-dim">•</span>
											{renderPolicyInlineRichText(block.text)}
										</p>
									);
								}
								return (
									<p key={block.key} className="indent-[2em] break-words">
										{renderPolicyInlineRichText(block.text)}
									</p>
								);
							})}
						</div>
					</article>
				) : (
					<div className="flex flex-col items-center justify-center gap-3 py-14 text-center">
						<p className="wy-title text-ui-18 font-medium text-ink">尚无国策文书</p>
						<div className="mt-1 flex items-center gap-2">
							<button type="button" onClick={handleDraftPrompt} className="wy-primary">
								让司命起草本轮国策
							</button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
