import { describe, expect, it } from "vitest";
import { extractOffice } from "../src/documents/office";

function read(extension: string, entries: Record<string, string | Uint8Array>): string {
	const parts = new Map<string, Uint8Array>();
	for (const [path, source] of Object.entries(entries)) {
		parts.set(path, typeof source === "string" ? Buffer.from(source) : source);
	}
	return extractOffice(parts, extension);
}

const word = (body: string) =>
	'<w:document xmlns:w="urn:word" xmlns:wp="urn:wp" xmlns:mc="urn:mc"><w:body>' +
	body +
	"</w:body></w:document>";

describe("原生 Office 文档正文", () => {
	it("DOCX 长篇逐段保留，软换行、分段文字、制表符、表格、图片和脚注按原顺序出现", () => {
		const paragraphs = Array.from(
			{ length: 3200 },
			(_, i) => "<w:p><w:r><w:t>编年" + i + "</w:t></w:r></w:p>",
		);
		const body = [
			...paragraphs,
			"<w:p><w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>甲</w:t><w:br/><w:t>乙</w:t></w:r>",
			'<w:r><w:tab/><w:t xml:space="preserve"> 丙 </w:t><w:t>丁&amp;戊</w:t></w:r></w:p>',
			"<w:tbl><w:tr><w:tc><w:p><w:r><w:t>府库</w:t></w:r></w:p></w:tc>",
			"<w:tc><w:p><w:r><w:t>三万石</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
			"<w:p><w:r><w:instrText>不可执行的字段</w:instrText><w:t>字段结果</w:t></w:r>",
			'<w:del><w:r><w:t>已删除</w:t></w:r></w:del><w:footnoteReference w:id="3"/></w:p>',
			'<w:p><mc:AlternateContent><mc:Choice><w:drawing><wp:docPr descr="城防图"/></w:drawing></mc:Choice>',
			"<mc:Fallback><w:pict/></mc:Fallback></mc:AlternateContent></w:p>",
		].join("");
		const result = read(".docx", {
			"word/document.xml": word(body),
			"word/footnotes.xml":
				'<w:footnotes xmlns:w="urn:word"><w:footnote w:id="3"><w:p><w:t>旧志</w:t></w:p></w:footnote></w:footnotes>',
			"word/header1.xml": '<w:hdr xmlns:w="urn:word"><w:p><w:t>河朔</w:t></w:p></w:hdr>',
		});
		expect(result.match(/编年\d+/g)).toHaveLength(3200);
		expect(result).toContain("编年3199\n甲\n乙\t 丙 丁&戊\n[表格]\n府库\t三万石");
		expect(result).toContain("字段结果[脚注3]\n[图片 城防图]");
		expect(result).toContain("[脚注3] 旧志");
		expect(result).toContain("[页眉] 河朔");
		expect(result).not.toMatch(/不可执行|已删除|\[图片\]/);
	});

	it("无文字的扫描件保留图片位置并提示 OCR，支持 UTF-16 和空文档", () => {
		const scan = Buffer.from("\ufeff" + word("<w:p><w:drawing/></w:p>"), "utf16le");
		expect(read(".docx", { "word/document.xml": scan })).toMatch(/\[图片\][\s\S]*OCR/);
		expect(read(".docx", { "word/document.xml": word("<w:p/>") })).toContain("未提取到正文");
	});

	it("拒绝 DTD、声明实体与损坏的 XML，不读取宏或外部对象", () => {
		const dangerous = '<!DOCTYPE root [<!ENTITY x SYSTEM "file:///never-read">]>' + word("<w:t>&x;</w:t>");
		for (const text of [dangerous, Buffer.from("\ufeff" + dangerous, "utf16le")]) {
			expect(() => read(".docx", { "word/document.xml": text })).toThrow(/DTD/);
		}
		expect(() => read(".docx", { "word/document.xml": "<doc><body></doc>" })).toThrow();
		expect(
			read(".docx", {
				"word/document.xml": word("<w:p><w:t>可见内容</w:t></w:p>"),
				"word/vbaProject.bin": dangerous,
			}),
		).toBe("可见内容");
	});

	it("XLSX 按工作簿顺序解析稀疏行、富文本、日期，公式优先取缓存，未缓存的公式只显示文本", () => {
		const output = read(".xlsx", {
			"xl/workbook.xml":
				'<workbook xmlns:r="urn:rel"><sheets><sheet name="钱粮" r:id="r2"/><sheet name="空表" r:id="r1"/><sheet name="外部" r:id="r3"/></sheets></workbook>',
			"xl/_rels/workbook.xml.rels":
				'<Relationships><Relationship Id="r1" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="r2" Target="worksheets/sheet2.xml"/><Relationship Id="r3" TargetMode="External" Target="https://example.invalid/sheet3.xml"/></Relationships>',
			"xl/sharedStrings.xml": "<sst><si><r><t>库</t></r><r><t>银</t></r><rPh><t>拼音</t></rPh></si></sst>",
			"xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
			"xl/worksheets/sheet1.xml": "<worksheet><sheetData/></worksheet>",
			"xl/worksheets/sheet2.xml": [
				'<worksheet><sheetData><row r="7"><c r="A7" t="s"><v>0</v></c>',
				'<c r="AA7" t="inlineStr"><is><t>一万两</t></is></c><c t="b"><v>1</v></c></row>',
				'<row><c r="B900000"><f>1+1</f><v>2</v></c><c r="D900000"><f>SUM(A7:B7)</f></c>',
				'<c s="1"><v>61</v></c><c><v>0</v></c></row></sheetData></worksheet>',
			].join(""),
		});
		expect(output).toBe(
			[
				"[工作表 钱粮]",
				"第 7 行\tA7=库银\tAA7=一万两\tAB7=TRUE",
				"第 900000 行\tB900000=2\tD900000=SUM(A7:B7)\tE900000=1900-03-01\tF900000=0",
				"[工作表 空表]",
				"[空工作表]",
			].join("\n"),
		);
	});

	it("PPTX 使用演示文稿的关系顺序，保留软换行、表格、纯图片页；忽略没有引用的幻灯片", () => {
		const slide = (content: string) =>
			'<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>' + content + "</p:spTree></p:cSld></p:sld>";
		const output = read(".pptx", {
			"ppt/presentation.xml":
				'<p:presentation xmlns:p="urn:p" xmlns:r="urn:rel"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst></p:presentation>',
			"ppt/_rels/presentation.xml.rels":
				'<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>',
			"ppt/slides/slide1.xml": slide('<p:pic><p:nvPicPr><p:cNvPr descr="地图"/></p:nvPicPr></p:pic>'),
			"ppt/slides/slide2.xml": slide(
				"<p:sp><p:txBody><a:p><a:r><a:t>序章</a:t></a:r><a:br/><a:r><a:t>河东</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tr><a:tc><a:p><a:t>太原</a:t></a:p></a:tc></a:tr></a:tbl>",
			),
			"ppt/slides/slide3.xml": slide("<a:p><a:t>多余</a:t></a:p>"),
		});
		expect(output).toContain("[第 1 页]\n序章\n河东\n[表格]\n太原");
		expect(output).toMatch(/\[第 2 页\]\n\[图片 地图\][\s\S]*OCR/);
		expect(output).not.toContain("多余");
	});
});
