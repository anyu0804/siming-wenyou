import { Fragment, type ReactElement, type ReactNode } from "react";
import { useWenyouCanvasStore } from "../../stores/wenyou-canvas";
import { SourceHoverTrigger } from "./SourceHoverPreview";

/** NTQQ / 旧版显式前缀 sourceId（如 `qq-123-45`、`ntqq-10001-2`、`src-01`、`msg_1`、`ev-3`） */
const PREFIXED_SOURCE_ID_RE = /^(?:ntqq|qq|src|msg|ev)(?:[-_][a-zA-Z0-9._-]+|\d+[a-zA-Z0-9_-]*)$/i;

/**
 * 离线导入 `00-群聊收集/` 生成的 `${groupId}-${hash}`（及去重碰撞后缀 `-${n}`）溯源 ID：
 * `groupId` 可为数字群号、`group-main`、英文 slug 或中文群名；末尾为 6-16 位十六进制指纹哈希及可选碰撞序号
 * （6-7 位时要求含至少 1 位数字，避免误把普通英文单词如 `[next-decade]` 认成哈希）。
 */
const OFFLINE_HASH_SOURCE_ID_RE =
	/^[a-zA-Z0-9\u4e00-\u9fa5][a-zA-Z0-9\u4e00-\u9fa5._-]*-(?:[0-9a-f]{8,16}|(?=[a-f]*\d)[0-9a-f]{6,7})(?:-\d{1,3})?$/;

export function isLikelySourceId(candidate: string, knownSourceIds?: ReadonlySet<string>): boolean {
	if (!candidate) return false;
	if (knownSourceIds?.has(candidate)) return true;
	if (/\s/.test(candidate)) return false;
	return PREFIXED_SOURCE_ID_RE.test(candidate) || OFFLINE_HASH_SOURCE_ID_RE.test(candidate);
}

export type SourceLinkSegment =
	| { kind: "text"; text: string; offset: number }
	| { kind: "source"; id: string; raw: string; offset: number };

/**
 * 扫描正文中的 `[sourceId]` 片段：
 * - 命中当前局势书已知 `coveredSourceIds`/`sourceRefs`，或符合 NTQQ/离线指纹 `groupId-hexHash` 格式时转为可点击脚注；
 * - 自动跳过 Markdown 链接 `[文字](url)` 及普通中文方括号标记（如 `[未定案草案]`）。
 */
export function parseSourceLinkSegments(
	text: string,
	knownSourceIds?: ReadonlySet<string>,
): SourceLinkSegment[] {
	const segments: SourceLinkSegment[] = [];
	const bracketRe = /\[([^[\]\r\n]+)\]/g;
	let cursor = 0;
	for (const match of text.matchAll(bracketRe)) {
		const index = match.index ?? -1;
		const inner = match[1];
		if (index < 0 || !inner) continue;
		const end = index + match[0].length;
		// 紧跟 `(` 时属于 Markdown 链接 `[label](url)`，不拦截为溯源脚注
		if (text[end] === "(") continue;
		if (!isLikelySourceId(inner, knownSourceIds)) continue;
		if (index > cursor) {
			segments.push({ kind: "text", text: text.slice(cursor, index), offset: cursor });
		}
		segments.push({ kind: "source", id: inner, raw: match[0], offset: index });
		cursor = end;
	}
	if (cursor < text.length) {
		segments.push({ kind: "text", text: text.slice(cursor), offset: cursor });
	}
	return segments.length > 0 ? segments : [{ kind: "text", text, offset: 0 }];
}

const words = new Intl.Segmenter("zh", { granularity: "word" });

/** 末词、句末标点与连续脚注一起换行。整组超过栏宽时仍允许在组内折行。 */
function groupNotes(parts: (string | ReactElement)[]) {
	const result: ReactNode[] = [];
	let text = "";
	let notes: ReactElement[] = [];
	const flush = () => {
		const base = text.replace(/[\p{P}\p{Zs}\t]+$/u, "");
		const last = words.segment(base).containing(base.length - 1);
		const start = last && !/\s/u.test(last.segment) ? last.index : base.length;
		result.push(
			<Fragment key={notes[0]?.key}>
				{text.slice(0, start)}
				<span className="inline-block max-w-full align-baseline">
					{text.slice(start)}
					<sup className="relative top-0 ml-1 align-baseline text-ui-15 leading-none">{notes}</sup>
				</span>
			</Fragment>,
		);
		notes = [];
	};
	for (const [index, part] of parts.entries()) {
		if (typeof part !== "string") {
			notes.push(part);
			continue;
		}
		if (notes.length) {
			// 引用之间的水平空白不拆组，保留显式换行和段尾空白。
			if (index < parts.length - 1 && /^[\p{Zs}\t]+$/u.test(part)) continue;
			flush();
		}
		text = part;
	}
	if (notes.length) flush();
	else result.push(text);
	return result;
}

/** 按首次出现顺序编号。同一条原话跨段复用编号，段尾只补充未在行内标出的出处。 */
export function createSourceNotes(knownSourceIds?: ReadonlySet<string>, fullText?: string) {
	const numbers = new Map<string, number>();
	// Markdown 分块渲染的顺序可能与正文顺序不同，先按全文确定脚注编号。
	if (fullText) {
		for (const part of parseSourceLinkSegments(fullText, knownSourceIds)) {
			if (part.kind === "source" && !numbers.has(part.id)) numbers.set(part.id, numbers.size + 1);
		}
	}
	return (text: string, sourceRefs: readonly string[] = [], title = "", progressRow = false) => {
		const known = knownSourceIds ?? new Set(sourceRefs);
		const cited = new Set<string>();
		const number = (id: string) => {
			cited.add(id);
			if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
			return numbers.get(id);
		};
		const note = (id: string, key: string, showLabel = false) => {
			const n = number(id);
			return (
				<SourceHoverTrigger
					key={key}
					sourceIds={[id]}
					ariaLabel={`脚注 ${n}，查看群聊原文`}
					onClick={() => void useWenyouCanvasStore.getState().openSourceContext(id)}
					className="inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded-md px-1.5 py-1 text-ui-15 font-medium text-accent tabular-nums hover:bg-accent/10 focus-visible:outline-accent"
				>
					{showLabel && "原话 "}
					{n}
				</SourceHoverTrigger>
			);
		};
		const inline = (value: string, stripLinks = false) =>
			parseSourceLinkSegments(value, known).map((segment) => {
				if (segment.kind === "text") return segment.text;
				if (!stripLinks) return note(segment.id, String(segment.offset));
				number(segment.id);
				return "";
			});
		const heading = inline(title, progressRow);
		const body = inline(text);
		for (const ref of sourceRefs) {
			if (!ref || cited.has(ref)) continue;
			if (progressRow) number(ref);
			else body.push(note(ref, `ref-${ref}`));
		}
		// 进度条目折叠后仍可核对所有出处，展开时保留段内原有的逐句引用。
		const ids = [...cited];
		return {
			heading: progressRow ? heading.join("") : groupNotes(heading),
			body: groupNotes(body),
			ids,
			links: progressRow ? ids.map((id) => note(id, id, true)) : undefined,
		};
	};
}
