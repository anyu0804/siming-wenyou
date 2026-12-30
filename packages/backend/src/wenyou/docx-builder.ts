import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { PolicyDocxFont } from "@percho/shared";

export type { PolicyDocxFont };

export interface PolicyDocxInput {
	title: string;
	bodyMarkdown: string;
	subtitle?: string;
	createdAt?: string;
	author?: string;
	/** Word 字体槽位：默认思源宋体（Source Han Serif SC），可选系统宋体（SimSun）兼容版 */
	font?: PolicyDocxFont;
}

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let j = 0; j < 8; j++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

export function computeCrc32(buf: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		const byte = buf[i] ?? 0;
		crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(text: string): string {
	return text
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function stripFrontmatter(markdown: string): string {
	const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const openMatch = normalized.match(/^---[ \t]*\n/);
	if (!openMatch) return normalized;
	const rest = normalized.slice(openMatch[0].length);
	const closeMatch = rest.match(/(?:^|\n)---[ \t]*(?:\n|$)/);
	if (!closeMatch || closeMatch.index === undefined) return normalized;
	return rest.slice(closeMatch.index + closeMatch[0].length).replace(/^\n+/, "");
}

const POLICY_FONT_NAMES: Record<PolicyDocxFont, string> = {
	"source-han-serif": "Source Han Serif SC",
	simsun: "SimSun",
};

function resolvePolicyFontName(font: PolicyDocxFont = "source-han-serif"): string {
	return POLICY_FONT_NAMES[font] ?? POLICY_FONT_NAMES["source-han-serif"];
}

function buildPolicyFontsXml(font: PolicyDocxFont = "source-han-serif"): string {
	const name = resolvePolicyFontName(font);
	return `<w:rFonts w:ascii="${name}" w:hAnsi="${name}" w:eastAsia="${name}" w:cs="${name}"/>`;
}

interface InlineRun {
	text: string;
	bold?: boolean;
	italic?: boolean;
}

function parseInlineRuns(text: string): InlineRun[] {
	const runs: InlineRun[] = [];
	const tokenRe =
		/(\*\*[^*\s](?:[^*]*?[^*\s])?\*\*|(?<!\*)\*(?!\*)(?:[^*\s][^*]*?[^*\s]|[^*\s])\*(?!\*)|`[^`]+`)/g;
	let cursor = 0;
	for (const match of text.matchAll(tokenRe)) {
		const idx = match.index ?? 0;
		if (idx > cursor) {
			runs.push({ text: text.slice(cursor, idx) });
		}
		const token = match[0];
		if (token.startsWith("**") && token.endsWith("**")) {
			runs.push({ text: token.slice(2, -2), bold: true });
		} else if (token.startsWith("*") && token.endsWith("*")) {
			runs.push({ text: token.slice(1, -1), italic: true });
		} else if (token.startsWith("`") && token.endsWith("`")) {
			runs.push({ text: token.slice(1, -1) });
		}
		cursor = idx + token.length;
	}
	if (cursor < text.length) {
		runs.push({ text: text.slice(cursor) });
	}
	return runs.length > 0 ? runs : [{ text }];
}

function renderRunsXml(
	runs: InlineRun[],
	fontsXml: string,
	opts: { szHalfPts?: number; bold?: boolean; color?: string } = {},
): string {
	const sz = opts.szHalfPts ?? 21; // 10.5pt 五号
	return runs
		.map((run) => {
			const isBold = opts.bold || run.bold;
			const isItalic = run.italic;
			const rPr = [
				fontsXml,
				isBold ? "<w:b/><w:bCs/>" : "",
				isItalic ? "<w:i/><w:iCs/>" : "",
				opts.color ? `<w:color w:val="${opts.color}"/>` : "",
				`<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`,
			].join("");
			return `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${escapeXml(run.text)}</w:t></w:r>`;
		})
		.join("");
}

function buildBodyParagraphsXml(input: PolicyDocxInput, fontsXml: string): string {
	const blocks: string[] = [];

	// 标题段：居中 15pt (30 half-points)，粗体；清零继承首行缩进并遵守 OOXML CT_PPr 顺序
	blocks.push(
		`<w:p><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="200" w:line="300" w:lineRule="auto"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:jc w:val="center"/></w:pPr>${renderRunsXml(
			[{ text: input.title.trim() }],
			fontsXml,
			{ szHalfPts: 30, bold: true },
		)}</w:p>`,
	);

	if (input.subtitle?.trim()) {
		blocks.push(
			`<w:p><w:pPr><w:keepNext/><w:spacing w:before="0" w:after="200" w:line="300" w:lineRule="auto"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:jc w:val="center"/></w:pPr>${renderRunsXml(
				[{ text: input.subtitle.trim() }],
				fontsXml,
				{ szHalfPts: 20, color: "555555" },
			)}</w:p>`,
		);
	}

	const rawLines = stripFrontmatter(input.bodyMarkdown).split("\n");
	let paragraphBuffer: string[] = [];
	let skippedDuplicateTitle = false;

	const flushParagraph = () => {
		const joined = paragraphBuffer.join("").trim();
		paragraphBuffer = [];
		if (!joined) return;
		blocks.push(
			`<w:p><w:pPr><w:spacing w:before="0" w:after="100" w:line="300" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="420"/></w:pPr>${renderRunsXml(
				parseInlineRuns(joined),
				fontsXml,
			)}</w:p>`,
		);
	};

	for (const rawLine of rawLines) {
		const trimmed = rawLine.trim();
		if (!trimmed) {
			flushParagraph();
			continue;
		}
		const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
		if (hMatch && hMatch[1] && hMatch[2]) {
			flushParagraph();
			const level = hMatch[1].length;
			const headingText = hMatch[2].trim();
			if (level === 1 && !skippedDuplicateTitle && headingText === input.title.trim()) {
				skippedDuplicateTitle = true;
				continue;
			}
			const sz = level <= 2 ? 24 : 21; // 小四 12pt 或 五号加粗 10.5pt
			blocks.push(
				`<w:p><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="100" w:line="300" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="420"/></w:pPr>${renderRunsXml(
					parseInlineRuns(headingText),
					fontsXml,
					{ szHalfPts: sz, bold: true },
				)}</w:p>`,
			);
			continue;
		}
		// 单级无序列表项转为规范正文缩进段（不做 Word 乱缩进）
		const bulletMatch = trimmed.match(/^(?:[-*+]\s+)(.+)$/);
		if (bulletMatch && bulletMatch[1]) {
			flushParagraph();
			blocks.push(
				`<w:p><w:pPr><w:spacing w:before="0" w:after="80" w:line="300" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="420"/></w:pPr>${renderRunsXml(
					parseInlineRuns(bulletMatch[1].trim()),
					fontsXml,
				)}</w:p>`,
			);
			continue;
		}
		// 单级有序列表项独立分段并保留序号文本（兼容无空格顿号/括号条陈，英文句点仍要求后跟空白防误判小数）
		const orderedMatch = trimmed.match(
			/^(?:(?:\d+\.|[一二三四五六七八九十百千万〇零]+\.)\s+\S+|(?:\d+[、)）]|[一二三四五六七八九十百千万〇零]+[、)）]|[（(](?:\d{1,3}|[一二三四五六七八九十百千万〇零]+)[)）])\s*\S+)/,
		);
		if (orderedMatch) {
			flushParagraph();
			blocks.push(
				`<w:p><w:pPr><w:spacing w:before="0" w:after="80" w:line="300" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="420"/></w:pPr>${renderRunsXml(
					parseInlineRuns(trimmed),
					fontsXml,
				)}</w:p>`,
			);
			continue;
		}
		paragraphBuffer.push(trimmed);
	}
	flushParagraph();

	return blocks.join("");
}

function buildContentTypesXml(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
		'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
		'<Default Extension="xml" ContentType="application/xml"/>',
		'<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
		'<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
		'<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
		'<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
		"</Types>",
	].join("");
}

function buildRootRelsXml(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
		'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
		'<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>',
		"</Relationships>",
	].join("");
}

function buildDocumentRelsXml(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
		"</Relationships>",
	].join("");
}

function buildStylesXml(fontsXml: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
		"<w:docDefaults>",
		"<w:rPrDefault><w:rPr>",
		fontsXml,
		'<w:sz w:val="21"/><w:szCs w:val="21"/>',
		'<w:lang w:val="en-US" w:eastAsia="zh-CN"/>',
		"</w:rPr></w:rPrDefault>",
		"<w:pPrDefault><w:pPr>",
		'<w:spacing w:line="300" w:lineRule="auto"/>',
		'<w:ind w:firstLineChars="200" w:firstLine="420"/>',
		"</w:pPr></w:pPrDefault>",
		"</w:docDefaults>",
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal">',
		'<w:name w:val="Normal"/>',
		'<w:pPr><w:spacing w:line="300" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="420"/></w:pPr>',
		`<w:rPr>${fontsXml}<w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>`,
		"</w:style>",
		"</w:styles>",
	].join("");
}

function buildCorePropsXml(title: string, createdIso: string, author = ""): string {
	const safeAuthor = escapeXml(author.trim());
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
		`<dc:title>${escapeXml(title)}</dc:title>`,
		`<dc:creator>${safeAuthor}</dc:creator>`,
		`<cp:lastModifiedBy>${safeAuthor}</cp:lastModifiedBy>`,
		`<dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(createdIso)}</dcterms:created>`,
		`<dcterms:modified xsi:type="dcterms:W3CDTF">${escapeXml(createdIso)}</dcterms:modified>`,
		"</cp:coreProperties>",
	].join("");
}

function buildAppPropsXml(): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">',
		"<Application>司命</Application>",
		"</Properties>",
	].join("");
}

function buildDocumentXml(input: PolicyDocxInput, fontsXml: string): string {
	return [
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
		'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
		"<w:body>",
		buildBodyParagraphsXml(input, fontsXml),
		'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>',
		"</w:body>",
		"</w:document>",
	].join("");
}

interface ZipEntry {
	name: string;
	data: Buffer;
}

function toDosDateTime(date: Date): { time: number; dosDate: number } {
	const year = Math.max(1980, date.getUTCFullYear());
	const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
	const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
	return { time, dosDate };
}

/** 零外部依赖 PKZIP 2.0 打包器（DEFLATE + CRC32 + UTF-8 flag），输出标准 .docx Buffer */
export function buildZipBuffer(entries: readonly ZipEntry[], date = new Date()): Buffer {
	const { time, dosDate } = toDosDateTime(date);
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const uncompressed = entry.data;
		const compressed = deflateRawSync(uncompressed);
		const crc = computeCrc32(uncompressed);

		const localHeader = Buffer.alloc(30 + nameBuf.length);
		localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
		localHeader.writeUInt16LE(20, 4); // version needed: 2.0
		localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
		localHeader.writeUInt16LE(8, 8); // compression method: DEFLATE
		localHeader.writeUInt16LE(time, 10);
		localHeader.writeUInt16LE(dosDate, 12);
		localHeader.writeUInt32LE(crc, 14);
		localHeader.writeUInt32LE(compressed.length, 18);
		localHeader.writeUInt32LE(uncompressed.length, 22);
		localHeader.writeUInt16LE(nameBuf.length, 26);
		localHeader.writeUInt16LE(0, 28); // extra length
		nameBuf.copy(localHeader, 30);

		localParts.push(localHeader, compressed);

		const centralHeader = Buffer.alloc(46 + nameBuf.length);
		centralHeader.writeUInt32LE(0x02014b50, 0); // central dir signature
		centralHeader.writeUInt16LE(20, 4); // version made by
		centralHeader.writeUInt16LE(20, 6); // version needed
		centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
		centralHeader.writeUInt16LE(8, 10); // DEFLATE
		centralHeader.writeUInt16LE(time, 12);
		centralHeader.writeUInt16LE(dosDate, 14);
		centralHeader.writeUInt32LE(crc, 16);
		centralHeader.writeUInt32LE(compressed.length, 20);
		centralHeader.writeUInt32LE(uncompressed.length, 24);
		centralHeader.writeUInt16LE(nameBuf.length, 28);
		centralHeader.writeUInt16LE(0, 30); // extra length
		centralHeader.writeUInt16LE(0, 32); // comment length
		centralHeader.writeUInt16LE(0, 34); // disk number start
		centralHeader.writeUInt16LE(0, 36); // internal file attrs
		centralHeader.writeUInt32LE(0, 38); // external file attrs
		centralHeader.writeUInt32LE(offset, 42); // relative offset of local header
		nameBuf.copy(centralHeader, 46);

		centralParts.push(centralHeader);
		offset += localHeader.length + compressed.length;
	}

	const centralDir = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
	eocd.writeUInt16LE(0, 4); // disk number
	eocd.writeUInt16LE(0, 6); // start disk
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralDir.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20); // comment length

	return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * 免 Python 纯 Node 生成中文国策规范 .docx：
 * - 标题居中 15pt
 * - 正文默认思源宋体（或可选系统宋体 SimSun 兼容版）10.5pt（五号）、首行缩进 2 字符（firstLineChars="200"）、1.25 倍行距（line="300"）
 * - docProps/core.xml creator 默认为空字符串，可由 author 参数指定
 */
export function buildPolicyDocx(input: PolicyDocxInput): Buffer {
	const createdDate = input.createdAt ? new Date(input.createdAt) : new Date();
	const createdIso = Number.isNaN(createdDate.getTime())
		? new Date().toISOString()
		: createdDate.toISOString();
	const fontsXml = buildPolicyFontsXml(input.font);

	const entries: ZipEntry[] = [
		{ name: "[Content_Types].xml", data: Buffer.from(buildContentTypesXml(), "utf8") },
		{ name: "_rels/.rels", data: Buffer.from(buildRootRelsXml(), "utf8") },
		{
			name: "docProps/core.xml",
			data: Buffer.from(buildCorePropsXml(input.title.trim(), createdIso, input.author ?? ""), "utf8"),
		},
		{ name: "docProps/app.xml", data: Buffer.from(buildAppPropsXml(), "utf8") },
		{ name: "word/_rels/document.xml.rels", data: Buffer.from(buildDocumentRelsXml(), "utf8") },
		{ name: "word/styles.xml", data: Buffer.from(buildStylesXml(fontsXml), "utf8") },
		{ name: "word/document.xml", data: Buffer.from(buildDocumentXml(input, fontsXml), "utf8") },
	];

	return buildZipBuffer(entries, Number.isNaN(createdDate.getTime()) ? new Date() : createdDate);
}

const MAX_ZIP_ENTRIES = 1000;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const ZIP_SIZE_ERROR = "Word (.docx) 解压大小超过上限（单项 16 MiB，合计 32 MiB）";

function readZipEntries(buf: Buffer): ZipEntry[] {
	// 从末尾定位 EOCD（0x06054b50），通过中央目录读取每项精确尺寸与偏移，兼容含数据描述符的第三方 .docx
	let eocdOffset = -1;
	const minOffset = Math.max(0, buf.length - 65557);
	for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
		if (buf.readUInt32LE(pos) === 0x06054b50) {
			eocdOffset = pos;
			break;
		}
	}
	if (eocdOffset < 0) {
		throw new Error("无效的 Word (.docx) 压缩包：缺少中央目录结束标记");
	}
	const entryCount = buf.readUInt16LE(eocdOffset + 10);
	if (entryCount > MAX_ZIP_ENTRIES) throw new Error(`Word (.docx) 条目数超过上限 ${MAX_ZIP_ENTRIES}`);
	const centralSize = buf.readUInt32LE(eocdOffset + 12);
	const centralOffset = buf.readUInt32LE(eocdOffset + 16);
	if (centralOffset + centralSize > buf.length) {
		throw new Error("无效的 Word (.docx) 压缩包：中央目录越界");
	}

	const entries: ZipEntry[] = [];
	let remaining = MAX_TOTAL_BYTES;
	let cursor = centralOffset;
	for (let i = 0; i < entryCount; i += 1) {
		if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
			throw new Error("无效的 Word (.docx) 压缩包：中央目录条目损坏");
		}
		const method = buf.readUInt16LE(cursor + 10);
		const crc = buf.readUInt32LE(cursor + 16);
		const compSize = buf.readUInt32LE(cursor + 20);
		const uncompSize = buf.readUInt32LE(cursor + 24);
		const budget = Math.min(MAX_ENTRY_BYTES, remaining);
		if (uncompSize > budget || (method === 0 && compSize > budget)) throw new Error(ZIP_SIZE_ERROR);
		const nameLen = buf.readUInt16LE(cursor + 28);
		const extraLen = buf.readUInt16LE(cursor + 30);
		const commentLen = buf.readUInt16LE(cursor + 32);
		const localHeaderOffset = buf.readUInt32LE(cursor + 42);
		const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
		cursor += 46 + nameLen + extraLen + commentLen;

		if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
			throw new Error(`无效的 Word (.docx) 压缩包：本地文件头损坏（${name}）`);
		}
		const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
		const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
		if (dataStart + compSize > buf.length) {
			throw new Error(`无效的 Word (.docx) 压缩包：条目数据越界（${name}）`);
		}
		const compData = buf.subarray(dataStart, dataStart + compSize);
		let raw: Buffer;
		if (method === 0) {
			raw = compData;
		} else if (method === 8) {
			try {
				raw = inflateRawSync(compData, { maxOutputLength: Math.max(1, budget) });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new Error(ZIP_SIZE_ERROR);
				throw error;
			}
		} else {
			throw new Error(`不支持的 Word (.docx) 压缩方式：${method}`);
		}
		if (raw.length > budget) throw new Error(ZIP_SIZE_ERROR);
		remaining -= raw.length;
		if (raw.length !== uncompSize || computeCrc32(raw) !== crc) {
			throw new Error(`Word (.docx) 条目校验失败（${name}）`);
		}
		entries.push({ name, data: raw });
	}
	return entries;
}

const KNOWN_POLICY_FONT_ATTR_RE =
	/\b(w:(?:ascii|hAnsi|eastAsia|cs))="(?:Source Han Serif SC|思源宋体|Noto Serif CJK SC|Noto Serif SC|SimSun|宋体)"/g;

/** 将已有国策 .docx 的字体名称槽位重映射为指定字体（例如导出系统宋体 SimSun 兼容版），不改正文与段落排版 */
export function retargetPolicyDocxFont(docxBuffer: Buffer, font: PolicyDocxFont): Buffer {
	const targetFont = resolvePolicyFontName(font);
	const entries = readZipEntries(docxBuffer).map((entry) => {
		if (entry.name !== "word/styles.xml" && entry.name !== "word/document.xml") {
			return entry;
		}
		const xml = entry.data.toString("utf8");
		const rewritten = xml.replace(KNOWN_POLICY_FONT_ATTR_RE, `$1="${targetFont}"`);
		return { name: entry.name, data: Buffer.from(rewritten, "utf8") };
	});
	return buildZipBuffer(entries);
}
