import MarkdownRender, { type NodeComponentProps, setCustomComponents } from "markstream-react";
import "markstream-react/index.css";
import { createContext, useContext, useMemo } from "react";
import { useT } from "../../i18n";
import { useThemeStore } from "../../stores/theme";
import { markdownParseOptions } from "../chat/markdown-parse-options";
import { createSourceNotes, parseSourceLinkSegments } from "./SourceNotes";

// 档案是只读史料。保留 Markdown 层次和原文引用，不执行 HTML、访问外链或加载远程图片。
const ArchiveNotes = createContext<ReturnType<typeof createSourceNotes> | null>(null);
const ARCHIVE_RENDERER = "siming-archive";

function ArchiveText({ node }: NodeComponentProps<{ content: string }>) {
	const annotate = useContext(ArchiveNotes);
	return (
		<span className="whitespace-pre-wrap">
			{annotate && node.content.includes("[") ? annotate(node.content).body : node.content}
		</span>
	);
}

setCustomComponents(ARCHIVE_RENDERER, {
	text: ArchiveText,
	image: ({ node }: NodeComponentProps<{ alt: string }>) => (
		<span className="text-ink-dim">{node.alt || "图片"}</span>
	),
	link: ({ node }: NodeComponentProps<{ text: string }>) => <span className="font-medium">{node.text}</span>,
});

function archiveExcerpt(excerpt: string) {
	const text = parseSourceLinkSegments(excerpt)
		.map((part) => (part.kind === "text" ? part.text : ""))
		.join("")
		.trim();
	// 目录摘录最多 80 字。截到下一句或列表序号时，收在上一个完整句末。
	if (excerpt.length < 80 || !text) return text;
	return text.match(/^.*[。！？][」』”’）】]*/u)?.[0] ?? `${text}…`;
}

function ArchiveDocument({ text }: { text: string }) {
	const isDark = useThemeStore((state) => state.resolved === "dark");
	const annotate = useMemo(() => createSourceNotes(undefined, text), [text]);
	return (
		<article className="markdown-body wy-card mx-auto max-w-[48rem] break-words px-7 py-6 text-ui-14 leading-[1.9] text-ink select-text">
			<ArchiveNotes.Provider value={annotate}>
				<MarkdownRender
					content={text}
					final
					htmlPolicy="escape"
					customId={ARCHIVE_RENDERER}
					parseOptions={markdownParseOptions}
					renderCodeBlocksAsPre
					isDark={isDark}
					fade={false}
					smoothStreaming={false}
					deferNodesUntilVisible={false}
				/>
			</ArchiveNotes.Provider>
		</article>
	);
}

import type { WenyouWorkspaceOverview } from "@percho/shared";
export function CanonDocsTab({
	canonDocs,
	previewDocPath,
	previewLoading,
	previewError,
	previewDocContent,
	handleOpenCanonDoc,
}: {
	canonDocs: WenyouWorkspaceOverview["canonDocs"];
	previewDocPath: string | null;
	previewLoading: boolean;
	previewError: string | null;
	previewDocContent: string | null;
	handleOpenCanonDoc: (path: string) => void;
}) {
	const t = useT();
	return (
		<div className="mx-auto max-w-[48rem] space-y-3">
			{previewDocPath ? (
				<>
					<details className="text-ui-11 text-ink-dim">
						<summary className="cursor-pointer">档案详情</summary>
						<code className="select-text break-all">{previewDocPath}</code>
					</details>
					{previewLoading ? (
						<p className="py-6 text-center text-ui-12 text-ink-dim">读取中…</p>
					) : previewError ? (
						<p role="alert" className="wy-card p-4 text-ui-12 text-err">
							读取档案失败：{previewError}
						</p>
					) : previewDocContent !== null ? (
						<ArchiveDocument text={previewDocContent} />
					) : null}
				</>
			) : !canonDocs.length ? (
				<p className="py-10 text-center text-ui-13 text-ink-dim">还没有设定实册或编年史。</p>
			) : (
				<div className="wy-card overflow-hidden">
					{canonDocs.map((doc, idx) => (
						<div key={doc.relPath}>
							{idx > 0 && <div className="fade-rule" />}
							<button
								type="button"
								onClick={() => void handleOpenCanonDoc(doc.relPath)}
								className="block w-full space-y-1.5 px-5 py-4 text-left transition-colors hover:bg-hover"
							>
								<span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
									<span className="wy-title min-w-0 truncate text-ui-15 font-medium text-ink">
										{doc.title}
									</span>
									<span className="min-w-0 truncate text-ui-11 text-ink-dim">
										{[
											doc.kind === "setting" ? t("wenyou.setting") : t("wenyou.chronicle"),
											doc.era && !doc.title.includes(doc.era) ? doc.era : null,
											doc.turn != null ? t("wenyou.turn", { turn: doc.turn }) : null,
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</span>
								{doc.excerpt && (
									<span className="line-clamp-2 break-words text-ui-13 leading-relaxed text-ink-2">
										{archiveExcerpt(doc.excerpt)}
									</span>
								)}
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
