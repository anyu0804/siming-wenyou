import { posix } from "node:path";
import { type Document, DOMParser, type Element, type Node } from "@xmldom/xmldom";

type Parts = ReadonlyMap<string, Uint8Array>;
const NO_TEXT = "[未提取到正文，文档可能为空或仅含扫描图片。如有图片，请使用 OCR 识别文字。]";

function xml(parts: Parts, path: string): Element {
	const bytes = parts.get(path);
	if (!bytes?.length) throw new Error("Office 文档缺少必要的 XML 内容");
	const encoding =
		(bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 60 && bytes[1] === 0)
			? "utf-16le"
			: (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 60)
				? "utf-16be"
				: "utf-8";
	const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
	if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source) || source.includes("\0")) {
		throw new Error("Office XML 含有禁止的 DTD、实体声明或无效字符");
	}
	const reject = (): never => {
		throw new Error("Office XML 格式损坏");
	};
	const doc: Document = new DOMParser({ onError: reject }).parseFromString(source, "application/xml");
	if (!doc.documentElement || doc.doctype) return reject();
	return doc.documentElement;
}

function* children(node: Element | undefined, name?: string): Generator<Element> {
	for (let n: Node | null = node?.firstChild ?? null; n; n = n.nextSibling) {
		if (n.nodeType === 1 && (!name || n.localName === name)) yield n as Element;
	}
}

function child(node: Element | undefined, name: string): Element | undefined {
	return children(node, name).next().value;
}

function first(node: Element, name: string): Element | undefined {
	return node.getElementsByTagNameNS("*", name).item(0) ?? undefined;
}

function attribute(node: Element, name: string, prefixed = false): string {
	for (let i = 0; i < node.attributes.length; i++) {
		const attr = node.attributes.item(i);
		if (attr?.localName === name && (!prefixed || attr.prefix)) return attr.value;
	}
	return "";
}

function orderedParts(parts: Parts, pattern: RegExp): string[] {
	return [...parts.keys()]
		.filter((path) => pattern.test(path))
		.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// 只用包内的关系对工作表、幻灯片排序。绝不打开 URI 或访问本地文件。
function relationships(parts: Parts, manifest: string): Map<string, string> {
	const dir = posix.dirname(manifest);
	const path = posix.join(dir, "_rels", posix.basename(manifest) + ".rels");
	const targets = new Map<string, string>();
	if (!parts.has(path)) return targets;
	for (const rel of children(xml(parts, path), "Relationship")) {
		const target = attribute(rel, "Target");
		if (attribute(rel, "TargetMode").toLowerCase() === "external" || /[:\\?#]|^\/\//.test(target)) continue;
		const normalized = posix.join(target.startsWith("/") ? "" : dir, target).replace(/^\/+/, "");
		if (parts.has(normalized)) targets.set(attribute(rel, "Id"), normalized);
	}
	return targets;
}

/** Word 文本、DrawingML 文本和表格共用一趟按文档顺序的读取。只读显示文字，不执行字段、宏或链接。 */
function render(node: Element, state: { hasText: boolean }, depth = 0): string {
	if (depth > 128) throw new Error("Office XML 嵌套过深");
	const read = (n: Element) => render(n, state, depth + 1);
	switch (node.localName) {
		case "t": {
			const value = node.textContent ?? "";
			if (value.trim()) state.hasText = true;
			return value;
		}
		case "br":
		case "cr":
			return "\n";
		case "tab":
		case "ptab":
			return "\t";
		case "noBreakHyphen":
			return "\u2011";
		case "softHyphen":
			return "\u00ad";
		case "footnoteReference":
		case "endnoteReference":
			return "[" + (node.localName === "footnoteReference" ? "脚注" : "尾注") + attribute(node, "id") + "]";
		case "del":
		case "moveFrom":
		case "instrText":
		case "pPr":
		case "rPr":
		case "sectPr":
		case "extLst":
			return "";
		case "AlternateContent": {
			const selected = child(node, "Choice") ?? child(node, "Fallback");
			return selected ? read(selected) : "";
		}
		case "drawing":
		case "pict":
		case "object":
		case "pic": {
			const textbox = first(node, "txbxContent") ?? first(node, "txBody");
			if (textbox) return read(textbox);
			const props = first(node, "docPr") ?? first(node, "cNvPr") ?? first(node, "shape");
			const alt =
				props && (attribute(props, "descr") || attribute(props, "title") || attribute(props, "alt"));
			return (alt?.trim() ? "[图片 " + alt.trim() + "]" : "[图片]") + (node.localName === "pic" ? "\n" : "");
		}
		case "tr":
			return Array.from(children(node, "tc"), (cell) => read(cell).replace(/\n$/, "")).join("\t") + "\n";
	}
	const content = Array.from(children(node), read).join("");
	if (node.localName === "tbl") return "[表格]\n" + content + "[/表格]\n";
	return node.localName === "p" ? content + "\n" : content;
}

function word(parts: Parts): string {
	const doc = xml(parts, "word/document.xml");
	const state = { hasText: false };
	const body = render(child(doc, "body") ?? doc, state).trimEnd();
	const sections = [body];
	if (!state.hasText) sections.push(NO_TEXT);
	for (const tag of ["footnote", "endnote"]) {
		const path = "word/" + tag + "s.xml";
		if (!parts.has(path)) continue;
		for (const note of children(xml(parts, path), tag)) {
			if (["separator", "continuationSeparator", "continuationNotice"].includes(attribute(note, "type")))
				continue;
			const value = render(note, state).trimEnd();
			if (value)
				sections.push("[" + (tag === "footnote" ? "脚注" : "尾注") + attribute(note, "id") + "] " + value);
		}
	}
	for (const path of orderedParts(parts, /^word\/(?:header|footer)\d*\.xml$/)) {
		const value = render(xml(parts, path), state).trimEnd();
		if (value) sections.push((path.startsWith("word/header") ? "[页眉] " : "[页脚] ") + value);
	}
	return sections.filter(Boolean).join("\n\n");
}

function slides(parts: Parts): string {
	const manifest = "ppt/presentation.xml";
	const refs = relationships(parts, manifest);
	const paths: string[] = [];
	const pattern = /^ppt\/slides\/slide\d+\.xml$/;
	const order = parts.has(manifest) ? child(xml(parts, manifest), "sldIdLst") : undefined;
	if (order && parts.has("ppt/_rels/presentation.xml.rels")) {
		for (const slide of children(order, "sldId")) {
			const path = refs.get(attribute(slide, "id", true));
			if (path && pattern.test(path)) paths.push(path);
		}
	} else {
		paths.push(...orderedParts(parts, pattern));
	}
	if (!paths.length) return NO_TEXT;
	const seen = new Set<string>();
	return paths
		.map((path, index) => {
			if (seen.has(path)) throw new Error("幻灯片包含重复引用");
			seen.add(path);
			const root = xml(parts, path);
			const state = { hasText: false };
			const value = render(first(root, "spTree") ?? root, state).trimEnd();
			return ["[第 " + (index + 1) + " 页]", value, state.hasText ? "" : NO_TEXT].filter(Boolean).join("\n");
		})
		.join("\n\n");
}

function richText(node: Element | undefined): string {
	const text: string[] = [];
	for (const item of children(node)) {
		const run = item.localName === "r" ? child(item, "t") : item.localName === "t" ? item : undefined;
		if (run?.textContent) text.push(run.textContent);
	}
	return text.join("");
}

type DateKind = "date" | "time" | "datetime" | undefined;

function dateKinds(parts: Parts): DateKind[] {
	if (!parts.has("xl/styles.xml")) return [];
	const root = xml(parts, "xl/styles.xml");
	const formats = new Map<number, string>();
	for (const format of children(child(root, "numFmts"), "numFmt")) {
		formats.set(Number(attribute(format, "numFmtId")), attribute(format, "formatCode"));
	}
	return Array.from(children(child(root, "cellXfs"), "xf"), (style): DateKind => {
		const id = Number(attribute(style, "numFmtId"));
		const code = formats.get(id)?.replace(/"[^"]*"|\\.|\[[^\]]*]/g, "") ?? "";
		const date = (id >= 14 && id <= 17) || id === 22 || /[yd]/i.test(code);
		const time = (id >= 18 && id <= 22) || id === 45 || id === 47 || /[hs]/i.test(code);
		return date ? (time ? "datetime" : "date") : time ? "time" : undefined;
	});
}

function excelDate(raw: string, kind: DateKind, date1904: boolean): string {
	const serial = Number(raw);
	if (!kind || !Number.isFinite(serial) || serial < 0 || serial >= 2958466) return raw;
	// Excel 的 1900 日期系统额外保留了一个虚构的闰日。
	const day = Math.floor(serial);
	const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
	const millis = Math.round((serial - (!date1904 && day > 60 ? 1 : 0)) * 86400000);
	const iso = new Date(base + millis).toISOString();
	const date = !date1904 && day === 60 ? "1900-02-29" : iso.slice(0, 10);
	const time = iso.slice(11, 19);
	return kind === "time" ? time : kind === "date" ? date : date + " " + time;
}

function columnName(n: number): string {
	let name = "";
	for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
	return name;
}

function cellValue(cell: Element, strings: string[], styles: DateKind[], date1904: boolean): string {
	const type = attribute(cell, "t");
	if (type === "inlineStr") return richText(child(cell, "is"));
	const value = child(cell, "v")?.textContent;
	if (!value) {
		const formula = child(cell, "f")?.textContent;
		return formula ? "=" + formula : "";
	}
	if (type === "s") return strings[Number(value)] ?? "[缺少共享字符串]";
	if (type === "b") return value === "1" ? "TRUE" : "FALSE";
	if (!type || type === "n") return excelDate(value, styles[Number(attribute(cell, "s"))], date1904);
	return value;
}

function workbook(parts: Parts): string {
	const manifest = "xl/workbook.xml";
	const root = parts.has(manifest) ? xml(parts, manifest) : undefined;
	const props = child(root, "workbookPr");
	const date1904 = !!props && ["1", "true"].includes(attribute(props, "date1904"));
	const refs = relationships(parts, manifest);
	const pattern = /^xl\/worksheets\/[^/]+\.xml$/;
	const sheets = child(root, "sheets");
	const order = new Map<string, string>();
	if (sheets && parts.has("xl/_rels/workbook.xml.rels")) {
		for (const sheet of children(sheets, "sheet")) {
			const path = refs.get(attribute(sheet, "id", true));
			if (path && pattern.test(path)) order.set(path, attribute(sheet, "name"));
		}
	} else {
		for (const path of orderedParts(parts, pattern)) order.set(path, posix.basename(path, ".xml"));
	}
	const strings = parts.has("xl/sharedStrings.xml")
		? Array.from(children(xml(parts, "xl/sharedStrings.xml"), "si"), richText)
		: [];
	const styles = dateKinds(parts);
	const output: string[] = [];
	// 压缩包和 XML 都很小时，重复的共享字符串仍可能使展开文本异常庞大。
	let remaining = 16 * 1024 * 1024;
	let populated = false;
	for (const [path, name] of order) {
		output.push("[工作表 " + name + "]");
		const data = child(xml(parts, path), "sheetData");
		let rowNumber = 0;
		let empty = true;
		for (const row of children(data, "row")) {
			const firstAddress = child(row, "c")?.getAttribute("r") ?? "";
			rowNumber = Number(attribute(row, "r")) || Number(firstAddress.match(/\d+$/)?.[0]) || rowNumber + 1;
			const cells: string[] = [];
			let column = 0;
			for (const cell of children(row, "c")) {
				const address = attribute(cell, "r")
					.toUpperCase()
					.match(/^([A-Z]{1,3})(\d{1,7})$/);
				if (address?.[1]) {
					column = 0;
					for (const letter of address[1]) column = column * 26 + letter.charCodeAt(0) - 64;
				} else {
					column++;
				}
				const value = cellValue(cell, strings, styles, date1904);
				if (!value) continue;
				remaining -= value.length + 16;
				if (remaining < 0) throw new Error("Excel 展开后的文本过大，请拆分工作表");
				cells.push(
					(address?.[0] ?? columnName(column) + rowNumber) + (value.startsWith("=") ? "" : "=") + value,
				);
			}
			if (!cells.length) continue;
			empty = false;
			populated = true;
			output.push("第 " + rowNumber + " 行\t" + cells.join("\t"));
		}
		if (empty) output.push("[空工作表]");
	}
	if (!populated) output.push(NO_TEXT);
	return output.join("\n");
}

export function extractOffice(parts: ReadonlyMap<string, Uint8Array>, extension: string): string {
	switch (extension) {
		case ".docx":
			return word(parts);
		case ".xlsx":
			return workbook(parts);
		case ".pptx":
			return slides(parts);
		default:
			throw new Error("不支持的 Office 文档类型");
	}
}
