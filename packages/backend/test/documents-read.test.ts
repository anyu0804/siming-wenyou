import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readDocument } from "../src/documents/read";
import { WenyouService } from "../src/wenyou/service";

let cwd: string;
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "siming-docs-"));
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});

it("文游档案精读保留原路径限制，单行超长中文可继续分页", async () => {
	const contents = "甲乙📜".repeat(10000);
	const name = "边镇档案.docx";
	await writeFile(
		join(cwd, name),
		zipSync({
			"word/document.xml": Buffer.from(
				'<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>' +
					contents +
					"</w:t></w:r></w:p></w:body></w:document>",
			),
		}),
	);
	const service = new WenyouService();
	const { content } = await service.readCanonDoc(cwd, name);
	expect(content.replaceAll("\n", "")).toEqual(contents);
	expect(content.split("\n").every((line) => Buffer.byteLength(line) < 50000)).toBe(true);
	for (const blocked of ["../" + name, "private/" + name, "00-群聊收集/" + name])
		await expect(service.readCanonDoc(cwd, blocked)).rejects.toThrow(/非法|禁止|受限/);
});

it("损坏、旧版、取消读取都不会返回压缩数据", async () => {
	const path = join(cwd, "旧档.docx");
	await writeFile(path, "PK broken");
	await expect(readDocument(path)).rejects.toThrow(/无法解析/);
	await expect(readDocument(path, AbortSignal.abort())).rejects.toThrow();
	await expect(readDocument(join(cwd, "旧档.doc"))).rejects.toThrow(/另存为/);
});

// Minimal two-page PDF, one text page and one page without a text layer.
it("PDF 按页保留出处，空白页提示 OCR", async () => {
	const text = "BT /F1 12 Tf 36 90 Td (Policy 2047) Tj ET";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 300 300] >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
		"<< /Type /Page /Parent 2 0 R /Resources << >> >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
	];
	let pdf = "%PDF-1.4\n",
		xref = "xref\n0 7\n0000000000 65535 f \n";
	for (const [index, object] of objects.entries()) {
		xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
		pdf += index + 1 + " 0 obj\n" + object + "\nendobj\n";
	}
	const path = join(cwd, "两页.pdf");
	await writeFile(
		path,
		pdf + xref + "trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n" + pdf.length + "\n%%EOF\n",
	);
	expect(await readDocument(path)).toMatch(/第 1 页.*Policy 2047.*第 2 页.*OCR/s);
});
