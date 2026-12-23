import { Fragment } from "react";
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

/** 按首次出现顺序编号。同一条原话跨段复用编号，段尾只补充未在行内标出的出处。 */
export function createSourceNotes(knownSourceIds?: ReadonlySet<string>, fullText?: string) {
	const numbers = new Map<string, number>();
	// Markdown 分块渲染的顺序可能与正文顺序不同，先按全文确定脚注编号。
	if (fullText) {
		for (const part of parseSourceLinkSegments(fullText, knownSourceIds)) {
			if (part.kind === "source" && !numbers.has(part.id)) numbers.set(part.id, numbers.size + 1);
		}
	}
	return (text: string, sourceRefs: readonly string[] = [], title = "") => {
		const known = knownSourceIds ?? new Set(sourceRefs);
		const cited = new Set<string>();
		const number = (id: string) => {
			cited.add(id);
			if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
			return numbers.get(id);
		};
		const note = (id: string, key: string) => {
			const n = number(id);
			return (
				<sup
					key={key}
					className="relative -top-0.5 mx-px inline-block align-baseline text-ui-10 leading-none"
				>
					<SourceHoverTrigger
						sourceIds={[id]}
						ariaLabel={`脚注 ${n}，查看群聊原文`}
						onClick={() => void useWenyouCanvasStore.getState().openSourceContext(id)}
						className="min-w-3.5 cursor-pointer rounded-sm px-0.5 py-1 font-medium text-accent tabular-nums hover:bg-hover focus-visible:outline-accent"
					>
						{n}
					</SourceHoverTrigger>
				</sup>
			);
		};
		const inline = (value: string) =>
			parseSourceLinkSegments(value, known).map((segment) =>
				segment.kind === "text" ? (
					<Fragment key={segment.offset}>{segment.text}</Fragment>
				) : (
					note(segment.id, String(segment.offset))
				),
			);
		const heading = inline(title);
		const body = inline(text);
		for (const ref of sourceRefs) {
			if (ref && !cited.has(ref)) body.push(note(ref, `ref-${ref}`));
		}
		return { heading, body, ids: [...cited] };
	};
}
