import { open } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { unzipSync } from "fflate";
// @ts-expect-error Node source workers require the extension.
import { extractOffice } from "./office.ts";

const MiB = 1024 * 1024;
const maxChars = 16 * MiB;
const officeEntries: Record<string, RegExp> = {
	".docx": /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/,
	".xlsx": /^xl\/((workbook|sharedStrings|styles|worksheets\/[^/]+)\.xml|_rels\/workbook\.xml\.rels)$/,
	".pptx": /^ppt\/((presentation|slides\/slide\d+)\.xml|_rels\/presentation\.xml\.rels)$/,
};

class DocumentError extends Error {}

// Only decompress text parts. Never extract a path to disk or follow a document link.
function office(data: Uint8Array, extension: string): string {
	const allowed = officeEntries[extension];
	if (!allowed) throw new DocumentError("不支持该文档格式。");
	if (data[0] === 0xd0 && data[1] === 0xcf)
		throw new DocumentError("文档可能已加密或使用旧格式，请先另存为无密码的新版 Office 文件。");
	let entries = 0;
	let remaining = 32 * MiB;
	const expected = new Map<string, number>();
	const files = unzipSync(data, {
		filter({ name, originalSize, compression, size }) {
			if (++entries > 20000) throw new DocumentError("压缩包内文件过多，请拆分文档。");
			if (!allowed.test(name)) return false;
			if (!Number.isSafeInteger(originalSize) || originalSize < 0 || (remaining -= originalSize) < 0)
				throw new DocumentError("文档展开后的 XML 超过 32 MiB，请拆分文档。");
			if (expected.has(name) || (!compression && size !== originalSize))
				throw new DocumentError("Office 压缩包条目重复或大小不符。");
			expected.set(name, originalSize);
			return true;
		},
	});
	const parts = new Map(Object.entries(files));
	for (const [name, length] of expected) {
		if (parts.get(name)?.length !== length) throw new DocumentError("Office 压缩包不完整。");
	}
	if (
		!parts.size ||
		(extension === ".xlsx" && ![...parts.keys()].some((k) => k.startsWith("xl/worksheets/")))
	)
		throw new DocumentError("找不到文档正文，请确认文件格式与扩展名一致。");
	return extractOffice(parts, extension);
}

async function pdfText(bytes: Uint8Array): Promise<string> {
	const { getDocumentProxy } = await import("unpdf");
	const pdf = await getDocumentProxy(bytes, { useWorkerFetch: false, disableFontFace: true, verbosity: 0 });
	try {
		if (pdf.numPages > 2000) throw new DocumentError("PDF 超过 2,000 页，请拆分后读取。");
		const pages: string[] = [];
		let remaining = maxChars;
		for (let n = 1; n <= pdf.numPages; n++) {
			const page = await pdf.getPage(n);
			const { items } = await page.getTextContent();
			const text = items
				.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
				.join("")
				.trimEnd();
			page.cleanup();
			if ((remaining -= text.length) < 0) throw new DocumentError("PDF 正文过长，请分册读取。");
			pages.push("[第 " + n + " 页]\n" + (text.trim() ? text : "[本页没有可提取的文字。扫描图片需要 OCR。]"));
		}
		return pages.join("\n\n");
	} finally {
		await pdf.loadingTask.destroy();
	}
}

async function extract(path: string, extension: string): Promise<string> {
	const handle = await open(path, "r");
	let bytes: Uint8Array;
	try {
		const info = await handle.stat();
		if (!info.isFile() || !info.size) throw new DocumentError("请选择非空的常规文档文件。");
		if (info.size > 64 * MiB) throw new DocumentError("单份文档超过 64 MiB，请拆分后读取。");
		bytes = new Uint8Array(info.size);
		let pos = 0;
		while (pos < bytes.length) {
			const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
			if (!bytesRead) throw new DocumentError("文件在读取时发生变化，请重试。");
			pos += bytesRead;
		}
	} finally {
		await handle.close();
	}
	const text = extension === ".pdf" ? await pdfText(bytes) : office(bytes, extension);
	if (text.length > maxChars) throw new DocumentError("文档展开后过长，请拆分后读取。");
	if (!text.trim()) throw new DocumentError("没有可提取的正文，请检查文件或先进行 OCR。");
	// Avoid the SDK's single-line byte limit without breaking surrogate pairs.
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => {
			if (line.length <= 12000) return line;
			return line.match(/.{1,12000}/gsu)?.join("\n") ?? line;
		})
		.join("\n");
}

const { path, extension } = workerData;
extract(path, extension).then(
	(text) => parentPort?.postMessage({ text }),
	(error: unknown) => {
		const reason =
			error instanceof DocumentError
				? error.message
				: error instanceof Error && error.name === "PasswordException"
					? "PDF 受密码保护，请提供可直接打开的副本。"
					: extension === ".pdf"
						? "PDF 无法解析，请检查文件是否完整或受密码保护。"
						: "Office 文档无法解析，请检查文件是否损坏、已加密或格式不符。";
		parentPort?.postMessage({ error: reason });
	},
);
