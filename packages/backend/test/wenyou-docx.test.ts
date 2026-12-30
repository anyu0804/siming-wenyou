import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	buildPolicyDocx,
	buildZipBuffer,
	computeCrc32,
	retargetPolicyDocxFont,
} from "../src/wenyou/docx-builder";
import { WenyouService } from "../src/wenyou/service";

/** 轻量 ZIP 解包验证器（直接校验 PKZIP 本地头、CRC32、DEFLATE 解压） */
function unzipEntries(buf: Buffer): Map<string, string> {
	const out = new Map<string, string>();
	let offset = 0;
	while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
		const method = buf.readUInt16LE(offset + 8);
		const crc = buf.readUInt32LE(offset + 14);
		const compSize = buf.readUInt32LE(offset + 18);
		const uncompSize = buf.readUInt32LE(offset + 22);
		const nameLen = buf.readUInt16LE(offset + 26);
		const extraLen = buf.readUInt16LE(offset + 28);
		const nameStart = offset + 30;
		const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
		const dataStart = nameStart + nameLen + extraLen;
		const compData = buf.subarray(dataStart, dataStart + compSize);
		const raw = method === 8 ? inflateRawSync(compData) : compData;
		expect(raw.length).toBe(uncompSize);
		expect(computeCrc32(raw)).toBe(crc);
		out.set(name, raw.toString("utf8"));
		offset = dataStart + compSize;
	}
	return out;
}

describe("纯 Node 原生 .docx 生成器", () => {
	it("在读取中央目录条目前拒绝过多条目", () => {
		const zip = buildZipBuffer(
			Array.from({ length: 1001 }, (_, index) => ({ name: `${index}.bin`, data: Buffer.alloc(0) })),
		);
		expect(() => retargetPolicyDocxFont(zip, "simsun")).toThrow(/条目数.*1000/);
	});

	it("同时限制声明的条目大小和虚报大小时的实际解压输出", () => {
		const zip = buildZipBuffer([{ name: "padding.bin", data: Buffer.alloc(34 * 1024 * 1024) }]);
		expect(() => retargetPolicyDocxFont(zip, "simsun")).toThrow(/解压.*上限/);
		const central = zip.readUInt32LE(zip.length - 6);
		zip.writeUInt32LE(1, central + 24);
		expect(() => retargetPolicyDocxFont(zip, "simsun")).toThrow(/解压.*上限/);
	});

	it("存储条目与压缩条目共用累计解压预算", () => {
		const data = Buffer.alloc(16 * 1024 * 1024);
		const zip = buildZipBuffer([
			{ name: "extra.bin", data: Buffer.from("x") },
			{ name: "one.bin", data },
			{ name: "two.bin", data },
		]);
		const central = zip.readUInt32LE(zip.length - 6);
		zip.writeUInt16LE(0, 8);
		zip.writeUInt16LE(0, central + 10);
		zip.writeUInt32LE(1, 18);
		zip.writeUInt32LE(1, central + 20);
		zip.write("x", 30 + "extra.bin".length);
		expect(() => retargetPolicyDocxFont(zip, "simsun")).toThrow(/解压.*上限/);
	});

	it("正式国策 Word 包的正文、标题和元数据不携带明确标注的 QQ 号", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "wenyou-docx-privacy-"));
		try {
			const result = await new WenyouService().writePolicyDocx({
				cwd,
				title: "测试 QQ号：900000007",
				author: "QQ ID=900000008",
				content: "人口490000，QQ 账号：(900000009)。",
			});
			if (!result.artifact?.docxPath) throw new Error(result.error ?? "没有 Word 文件");
			const entries = unzipEntries(await readFile(join(cwd, result.artifact.docxPath)));
			expect(result.artifact.docxPath).not.toContain("900000007");
			expect([...entries.values()].join("")).not.toMatch(/90000000[789]/);
			expect(entries.get("word/document.xml")).toContain("人口490000");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
	it("默认生成合法 OOXML ZIP 包，creator/lastModifiedBy 留空并遵守中文排版规范", () => {
		const buf = buildPolicyDocx({
			title: "景平六年春北周整军理财疏",
			subtitle: "北周 · 景平六年春",
			bodyMarkdown: [
				"# 景平六年春北周整军理财疏",
				"",
				"## 一、固守清源与济水北岸",
				"",
				"南楚虽在南岸扩筑木栅，实到战船仅二十二艘。河阳镇当以**清源城**为枢轴，就近收拢三县常平仓春粮，不作无谓强渡。",
				"",
				"## 二、厚结西凉以牵制襄城",
				"",
				"按约交付官盐三万引，另从河东铁监匀拨精铁三千斤交西凉使节，换其夏初牵制南楚西翼。",
			].join("\n"),
			createdAt: "2026-11-26T00:00:00.000Z",
		});

		const entries = unzipEntries(buf);
		expect([...entries.keys()].sort()).toEqual([
			"[Content_Types].xml",
			"_rels/.rels",
			"docProps/app.xml",
			"docProps/core.xml",
			"word/_rels/document.xml.rels",
			"word/document.xml",
			"word/styles.xml",
		]);

		const core = entries.get("docProps/core.xml")!;
		expect(core).toContain("<dc:creator></dc:creator>");
		expect(core).toContain("<cp:lastModifiedBy></cp:lastModifiedBy>");
		expect(core).not.toContain("安钰");
		expect(core).toContain("<dc:title>景平六年春北周整军理财疏</dc:title>");

		const appProps = entries.get("docProps/app.xml")!;
		expect(appProps).toContain("<Application>司命</Application>");

		const styles = entries.get("word/styles.xml")!;
		expect(styles).toContain('w:eastAsia="Source Han Serif SC"');
		expect(styles).toContain('w:sz w:val="21"');
		expect(styles).toContain('w:firstLineChars="200"');
		expect(styles).toContain('w:line="300"');

		const doc = entries.get("word/document.xml")!;
		expect(doc).toContain('w:eastAsia="Source Han Serif SC"');
		expect(styles + doc).not.toContain("SimSun");
		// 居中 15pt (30 half-points) 标题
		expect(doc).toContain('<w:jc w:val="center"/>');
		expect(doc).toContain('<w:sz w:val="30"/>');
		// 行内粗体正确转换，不泄漏 ** 符号
		expect(doc).toContain("<w:b/><w:bCs/>");
		expect(doc).not.toContain("**清源城**");
		expect(doc).toContain("清源城");
	});

	it("显式传入 author 时写入 XML 转义后的 creator 与 lastModifiedBy", () => {
		const buf = buildPolicyDocx({
			title: "河阳防务策",
			bodyMarkdown: "清源城加筑烽燧三座，常平仓收粮八万石。",
			author: "北周<史官>&幕僚",
			createdAt: "2026-11-26T00:00:00.000Z",
		});
		const entries = unzipEntries(buf);
		const core = entries.get("docProps/core.xml")!;
		expect(core).toContain("<dc:creator>北周&lt;史官&gt;&amp;幕僚</dc:creator>");
		expect(core).toContain("<cp:lastModifiedBy>北周&lt;史官&gt;&amp;幕僚</cp:lastModifiedBy>");
	});

	it("单级有序列表独立分段保留序号，且剥离 XML 1.0 非法控制字符", () => {
		const buf = buildPolicyDocx({
			title: "清源军政条陈\x00\x07",
			bodyMarkdown: [
				"今春防务以稳守清源为主。",
				"1. 河阳镇收拢三县常平仓春粮八万石。",
				"2. 临河渡北岸增筑烽燧三座。",
				"一、官盐三万引按约发往凉州\x0B\x1F。",
			].join("\n"),
			createdAt: "2026-11-26T00:00:00.000Z",
		});

		const entries = unzipEntries(buf);
		const doc = entries.get("word/document.xml")!;
		const core = entries.get("docProps/core.xml")!;

		// 不含非法控制字符
		expect(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(doc)).toBe(false);
		expect(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(core)).toBe(false);

		// 每条有序列表均为独立 <w:p> 且保留原始序号，不粘连成同一段
		const paragraphs = [...doc.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);
		expect(paragraphs.some((p) => p.includes("今春防务以稳守清源为主。") && !p.includes("1. 河阳镇"))).toBe(
			true,
		);
		expect(
			paragraphs.some((p) => p.includes("1. 河阳镇收拢三县常平仓春粮八万石。") && !p.includes("2. 临河渡")),
		).toBe(true);
		expect(paragraphs.some((p) => p.includes("2. 临河渡北岸增筑烽燧三座。"))).toBe(true);
		expect(paragraphs.some((p) => p.includes("一、官盐三万引按约发往凉州。"))).toBe(true);
	});

	it("兼容无空格顿号/括号条陈不粘连、保留行首小数、居中标题清零首行缩进并遵守 OOXML pPr 顺序且不吞算式星号", () => {
		const buf = buildPolicyDocx({
			title: "景平七年整军理财疏",
			subtitle: "北周 · 景平七年春",
			bodyMarkdown: [
				"一、整军备战，严防临河渡。",
				"二、理财开源，整顿常平仓。",
				"（一）清点三县库粮。",
				"（二）核减冗费开支。",
				"1、核发步卒冬衣。",
				"2、修缮北岸烽燧。",
				"",
				"粮饷核算：3.14 万石折银 2 * 3 * 4 = 24 万钱，须*重点*督办。",
			].join("\n"),
			createdAt: "2026-11-26T00:00:00.000Z",
		});

		const entries = unzipEntries(buf);
		const doc = entries.get("word/document.xml")!;
		const paragraphs = [...doc.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);

		// 标题与副标题清零首行缩进且严格遵守 CT_PPr 顺序：keepNext -> spacing -> ind -> jc
		const titleP = paragraphs[0]!;
		const subtitleP = paragraphs[1]!;
		for (const p of [titleP, subtitleP]) {
			const pPr = p.match(/<w:pPr>([\s\S]*?)<\/w:pPr>/)?.[1] ?? "";
			expect(pPr).toContain('<w:ind w:firstLine="0" w:firstLineChars="0"/>');
			expect(pPr).toContain('<w:jc w:val="center"/>');
			const keepIdx = pPr.indexOf("<w:keepNext/>");
			const spacingIdx = pPr.indexOf("<w:spacing ");
			const indIdx = pPr.indexOf("<w:ind ");
			const jcIdx = pPr.indexOf("<w:jc ");
			expect(keepIdx).toBeGreaterThanOrEqual(0);
			expect(spacingIdx).toBeGreaterThan(keepIdx);
			expect(indIdx).toBeGreaterThan(spacingIdx);
			expect(jcIdx).toBeGreaterThan(indIdx);
		}

		// 无空格顿号/括号条陈独立分段，绝不粘连
		expect(paragraphs.some((p) => p.includes("一、整军备战") && !p.includes("二、理财开源"))).toBe(true);
		expect(paragraphs.some((p) => p.includes("二、理财开源") && !p.includes("（一）清点"))).toBe(true);
		expect(paragraphs.some((p) => p.includes("（一）清点三县库粮。") && !p.includes("（二）核减"))).toBe(
			true,
		);
		expect(paragraphs.some((p) => p.includes("1、核发步卒冬衣。") && !p.includes("2、修缮"))).toBe(true);

		// 算式星号 2 * 3 * 4 完整保留，而 *重点* 正常转为斜体
		const mathP = paragraphs.find((p) => p.includes("3.14 万石"))!;
		expect(mathP).toBeTruthy();
		expect(mathP).toContain("2 * 3 * 4 = 24");
		expect(mathP).toContain("<w:i/><w:iCs/>");
		expect(mathP).toContain(">重点<");
		expect(mathP).not.toContain("*重点*");
	});

	it("支持系统宋体（SimSun）兼容版生成与已有 .docx 字体无损重映射，且不改动正文内容与排版", () => {
		const input = {
			title: "春修水利条陈",
			subtitle: "工部 · 第一回合",
			bodyMarkdown: "臣请趁春水未涨，先通旧渠，后议新堰。\n\n一、先查渠尾，**逐段查明**。",
			createdAt: "2026-12-25T00:00:00.000Z",
		};
		const simsunDirect = buildPolicyDocx({ ...input, font: "simsun" });
		const directEntries = unzipEntries(simsunDirect);
		const directStyles = directEntries.get("word/styles.xml")!;
		const directDoc = directEntries.get("word/document.xml")!;
		expect(directStyles).toContain('w:eastAsia="SimSun"');
		expect(directDoc).toContain('w:eastAsia="SimSun"');
		expect(directStyles + directDoc).not.toContain("Source Han Serif SC");
		expect(directDoc).toContain("春修水利条陈");
		expect(directDoc).toContain("逐段查明");
		expect(directStyles).toContain('w:firstLineChars="200"');
		expect(directStyles).toContain('w:line="300"');

		const defaultBuf = buildPolicyDocx(input);
		const retargeted = retargetPolicyDocxFont(defaultBuf, "simsun");
		const retargetEntries = unzipEntries(retargeted);
		const retargetStyles = retargetEntries.get("word/styles.xml")!;
		const retargetDoc = retargetEntries.get("word/document.xml")!;
		expect(retargetStyles).toContain('w:eastAsia="SimSun"');
		expect(retargetDoc).toContain('w:eastAsia="SimSun"');
		expect(retargetStyles + retargetDoc).not.toContain("Source Han Serif SC");
		expect(retargetDoc).toContain("臣请趁春水未涨，先通旧渠，后议新堰。");
		expect(retargetDoc).toContain("逐段查明");

		expect(() => retargetPolicyDocxFont(Buffer.from("not-a-zip"), "simsun")).toThrow(/压缩包/);
	});
});
