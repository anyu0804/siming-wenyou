// @vitest-environment node
import { describe, expect, it } from "vitest";
import { renderMobileObserverHtml } from "./lan-mobile-page";
import { encodeQrMatrix, generateQrSvgDataUrl } from "./lan-qrcode";

/**
 * 这里是**独立于编码器**的解码器：自己读格式信息、自己走反向之字形、自己做
 * RS 多项式求值（syndrome 必须全 0）与数据位还原。目的不是信任实现，而是从模块矩阵里
 * 把原始字符串抠回来——手机相机若扫得出来，走的正是这条路。
 */

/** 版本 1–10 的总码字数（含纠错码字，ISO/IEC 18004 标准常量）。 */
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];

/** 标准 RS 分块表（ECC L/M，版本 1–10）：纠错码字数 + 各数据块数据码字数。 */
const STANDARD_BLOCKS: Record<"L" | "M", Array<{ ec: number; dataLengths: number[] }>> = {
	L: [
		{ ec: 7, dataLengths: [19] },
		{ ec: 10, dataLengths: [34] },
		{ ec: 15, dataLengths: [55] },
		{ ec: 20, dataLengths: [80] },
		{ ec: 26, dataLengths: [108] },
		{ ec: 18, dataLengths: [68, 68] },
		{ ec: 20, dataLengths: [78, 78] },
		{ ec: 24, dataLengths: [97, 97] },
		{ ec: 30, dataLengths: [116, 116] },
		{ ec: 18, dataLengths: [68, 68, 69, 69] },
	],
	M: [
		{ ec: 10, dataLengths: [16] },
		{ ec: 16, dataLengths: [28] },
		{ ec: 26, dataLengths: [44] },
		{ ec: 18, dataLengths: [32, 32] },
		{ ec: 24, dataLengths: [43, 43] },
		{ ec: 16, dataLengths: [27, 27, 27, 27] },
		{ ec: 18, dataLengths: [31, 31, 31, 31] },
		{ ec: 22, dataLengths: [38, 38, 39, 39] },
		{ ec: 22, dataLengths: [36, 36, 36, 37, 37] },
		{ ec: 26, dataLengths: [43, 43, 43, 43, 44] },
	],
};

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
	let value = 1;
	for (let index = 0; index < 255; index++) {
		EXP[index] = value;
		LOG[value] = index;
		value <<= 1;
		if (value & 0x100) value ^= 0x11d;
	}
	for (let index = 255; index < 512; index++) EXP[index] = EXP[index - 255] ?? 0;
}

function mul(left: number, right: number): number {
	if (left === 0 || right === 0) return 0;
	return EXP[(LOG[left] ?? 0) + (LOG[right] ?? 0)] ?? 0;
}

/** 标准函数图形（finder/分隔符/时序/对齐/格式/版本/暗模块）占位图。 */
function functionMap(version: number): boolean[][] {
	const size = 17 + version * 4;
	const map = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
	const mark = (row: number, column: number) => {
		if (row >= 0 && row < size && column >= 0 && column < size) map[row]![column] = true;
	};
	const corners: Array<[number, number]> = [
		[0, 0],
		[0, size - 8],
		[size - 8, 0],
	];
	for (const [baseRow, baseColumn] of corners) {
		for (let row = 0; row < 8; row++) for (let column = 0; column < 8; column++) mark(baseRow + row, baseColumn + column);
	}
	for (let index = 0; index < size; index++) {
		mark(6, index);
		mark(index, 6);
	}
	if (version > 1) {
		const count = Math.floor(version / 7) + 2;
		const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
		const positions = [6];
		for (let position = size - 7; positions.length < count; position -= step) positions.splice(1, 0, position);
		for (const centerRow of positions) {
			for (const centerColumn of positions) {
				const onFinder =
					(centerRow === 6 && centerColumn === 6) ||
					(centerRow === 6 && centerColumn === size - 7) ||
					(centerRow === size - 7 && centerColumn === 6);
				if (onFinder) continue;
				for (let row = -2; row <= 2; row++) {
					for (let column = -2; column <= 2; column++) mark(centerRow + row, centerColumn + column);
				}
			}
		}
	}
	for (let index = 0; index < 9; index++) {
		mark(8, index);
		mark(index, 8);
	}
	for (let index = 0; index < 8; index++) mark(8, size - 1 - index);
	for (let index = 0; index < 7; index++) mark(size - 1 - index, 8);
	mark(size - 8, 8);
	if (version >= 7) {
		for (let index = 0; index < 18; index++) {
			mark(Math.floor(index / 3), size - 11 + (index % 3));
			mark(size - 11 + (index % 3), Math.floor(index / 3));
		}
	}
	return map;
}

function maskRule(mask: number, column: number, row: number): boolean {
	switch (mask) {
		case 0:
			return (column + row) % 2 === 0;
		case 1:
			return row % 2 === 0;
		case 2:
			return column % 3 === 0;
		case 3:
			return (column + row) % 3 === 0;
		case 4:
			return (Math.floor(column / 3) + Math.floor(row / 2)) % 2 === 0;
		case 5:
			return ((column * row) % 2) + ((column * row) % 3) === 0;
		case 6:
			return (((column * row) % 2) + ((column * row) % 3)) % 2 === 0;
		default:
			return (((column + row) % 2) + ((column * row) % 3)) % 2 === 0;
	}
}

interface Decoded {
	ecc: "L" | "M";
	mask: number;
	codewords: Uint8Array;
	data: Uint8Array;
	text: string;
}

function decodeMatrix(matrix: { version: number; size: number; modules: boolean[][] }): Decoded {
	const modules = matrix.modules;
	const size = matrix.size;
	// 格式信息第一份：位 i 的位置由标准固定
	const readFormatBit = (index: number): number => {
		if (index <= 5) return modules[index]![8] ? 1 : 0;
		if (index === 6) return modules[7]![8] ? 1 : 0;
		if (index === 7) return modules[8]![8] ? 1 : 0;
		if (index === 8) return modules[8]![7] ? 1 : 0;
		return modules[8]![14 - index] ? 1 : 0;
	};
	let raw = 0;
	for (let index = 0; index < 15; index++) raw |= readFormatBit(index) << index;
	const unmasked = raw ^ 0x5412;
	let remainder = unmasked >> 10;
	for (let index = 0; index < 10; index++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
	expect((remainder & 0x3ff) === (unmasked & 0x3ff), "格式信息 BCH 余数必须自洽").toBe(true);
	const eccCode = (unmasked >> 13) & 0x3;
	expect(eccCode === 1 || eccCode === 0, "仅支持 ECC L(01)/M(00)").toBe(true);
	const ecc = eccCode === 1 ? "L" : "M";
	const mask = (unmasked >> 10) & 0x7;

	// 反向之字形取位（自己实现，不依赖编码器的遍历）
	const isFunction = functionMap(matrix.version);
	const bits: number[] = [];
	let upward = true;
	for (let right = size - 1; right > 0; right -= 2) {
		if (right === 6) right = 5;
		for (let step = 0; step < size; step++) {
			const row = upward ? size - 1 - step : step;
			for (let offset = 0; offset < 2; offset++) {
				const column = right - offset;
				if (isFunction[row]![column]) continue;
				const value = (modules[row]![column] ? 1 : 0) ^ (maskRule(mask, column, row) ? 1 : 0);
				bits.push(value);
			}
		}
		upward = !upward;
	}
	const codewords = new Uint8Array(Math.floor(bits.length / 8));
	for (let index = 0; index < codewords.length; index++) {
		let byte = 0;
		for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | (bits[index * 8 + bit] ?? 0);
		codewords[index] = byte;
	}

	const spec = STANDARD_BLOCKS[ecc][matrix.version - 1]!;
	const blocks = spec.dataLengths.map((length) => new Uint8Array(length + spec.ec));
	let cursor = 0;
	const maxData = Math.max(...spec.dataLengths);
	for (let index = 0; index < maxData; index++) {
		for (const [blockIndex, length] of spec.dataLengths.entries()) {
			if (index < length) blocks[blockIndex]![index] = codewords[cursor++] ?? 0;
		}
	}
	for (let index = 0; index < spec.ec; index++) {
		for (const [blockIndex, length] of spec.dataLengths.entries()) {
			blocks[blockIndex]![length + index] = codewords[cursor++] ?? 0;
		}
	}
	// RS 校验：每个块的生成多项式根 α^0..α^(ec-1) 处取值必须为 0
	for (const block of blocks) {
		for (let root = 0; root < spec.ec; root++) {
			let evaluation = 0;
			for (const byte of block) evaluation = mul(evaluation, EXP[root] ?? 1) ^ byte;
			expect(evaluation, "RS syndrome 必须为 0").toBe(0);
		}
	}
	const data = new Uint8Array(spec.dataLengths.reduce((sum, length) => sum + length, 0));
	let dataCursor = 0;
	for (const block of blocks) {
		for (let index = 0; index < block.length - spec.ec; index++) data[dataCursor++] = block[index] ?? 0;
	}

	// 拼接数据块后按 Byte 模式解析
	const bitAt = (index: number) => ((data[index >>> 3] ?? 0) >>> (7 - (index & 7))) & 1;
	let pointer = 0;
	const take = (length: number): number => {
		let value = 0;
		for (let index = 0; index < length; index++) value = (value << 1) | bitAt(pointer + index);
		pointer += length;
		return value;
	};
	expect(take(4), "Byte 模式指示符").toBe(0b0100);
	const lengthBits = matrix.version <= 9 ? 8 : 16;
	const byteLength = take(lengthBits);
	const bytes: number[] = [];
	for (let index = 0; index < byteLength; index++) bytes.push(take(8));
	return {
		ecc,
		mask,
		codewords,
		data,
		text: new TextDecoder().decode(Uint8Array.from(bytes)),
	};
}

describe("零依赖 QR 编码器", () => {
	it("标准分块表与总码字数自洽（版本 1–10 × L/M）", () => {
		for (const level of ["L", "M"] as const) {
			for (let version = 1; version <= 10; version++) {
				const spec = STANDARD_BLOCKS[level][version - 1]!;
				const dataTotal = spec.dataLengths.reduce((sum, length) => sum + length, 0);
				expect(dataTotal + spec.ec * spec.dataLengths.length, `${level}${version}`).toBe(
					TOTAL_CODEWORDS[version - 1],
				);
			}
		}
	});

	it("按载荷长度选择最小版本，矩阵尺寸 = 21 + 4*(版本-1)", () => {
		const url = "http://192.168.1.100:7331/?t=0123456789ab";
		expect(url.length).toBe(41);
		// 41 字节 → 4+8+328 = 340 bit ≤ v3-M 的 352 bit
		const medium = encodeQrMatrix(url);
		expect(medium.ecc).toBe("M");
		expect(medium.version).toBe(3);
		expect(medium.size).toBe(21 + 4 * (medium.version - 1));
		expect(medium.modules).toHaveLength(medium.size);
		expect(medium.modules.every((row) => row.length === medium.size)).toBe(true);

		const long = encodeQrMatrix("https://example.test/?token=" + "a".repeat(150));
		expect(long.version).toBeGreaterThan(medium.version);
		expect(long.size).toBe(21 + 4 * (long.version - 1));

		// 强制 L 级：容量更大，版本不会更高
		const low = encodeQrMatrix("https://example.test/?token=" + "a".repeat(150), { ecc: "L" });
		expect(low.ecc).toBe("L");
		expect(low.version).toBeLessThanOrEqual(long.version);
	});

	it("模块矩阵能被独立解码器还原成原文（含中文 UTF-8）", () => {
		const payloads = [
			"http://192.168.1.100:7331/?t=0123456789ab",
			"http://10.0.0.7:7331/?t=AbCdEfGhIjKlMnOpQrSt",
			"司命·跨设备互联：扫码查看局势与待裁定",
			"x".repeat(200),
		];
		for (const payload of payloads) {
			for (const ecc of ["M", "L"] as const) {
				const matrix = encodeQrMatrix(payload, { ecc });
				const decoded = decodeMatrix(matrix);
				expect(decoded.text, payload.slice(0, 24)).toBe(payload);
				expect(decoded.ecc).toBe(ecc);
				expect(decoded.codewords.length).toBe(TOTAL_CODEWORDS[matrix.version - 1]);
			}
		}
	});

	it("输出带静区的合法黑白 SVG data URL", () => {
		const dataUrl = generateQrSvgDataUrl("http://192.168.1.100:7331/?t=0123456789ab");
		expect(dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
		const svg = Buffer.from(dataUrl.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
		const matrix = encodeQrMatrix("http://192.168.1.100:7331/?t=0123456789ab");
		const dimension = (matrix.size + 8) * 8;
		expect(svg.startsWith("<svg xmlns=\"http://www.w3.org/2000/svg\"")).toBe(true);
		expect(svg).toContain(`width="${dimension}"`);
		expect(svg).toContain(`viewBox="0 0 ${dimension} ${dimension}"`);
		expect(svg).toContain('fill="#ffffff"');
		expect(svg).toContain('fill="#000000"');
		expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
		// 深色模块数量与矩阵一致（每个模块一个 rect）
		const darkCount = matrix.modules.flat().filter(Boolean).length;
		expect(svg.split("<rect").length - 1).toBe(darkCount + 1);
	});

	it("定位图形、时序图形与暗模块落在标准位置", () => {
		const matrix = encodeQrMatrix("http://192.168.1.100:7331/?t=abcd", { ecc: "M" });
		const { modules, size } = matrix;
		// 左上 finder：中心 3x3 深色、外圈浅环、最外圈深色
		expect(modules[0]![0]).toBe(true);
		expect(modules[1]![1]).toBe(false);
		expect(modules[2]![2]).toBe(true);
		expect(modules[3]![3]).toBe(true);
		expect(modules[0]![7]).toBe(false);
		// 时序图形：第 6 行/列深浅交替
		for (let index = 8; index < size - 8; index++) {
			expect(modules[6]![index]).toBe(index % 2 === 0);
			expect(modules[index]![6]).toBe(index % 2 === 0);
		}
		// 暗模块固定为 (row = 4*版本+9, col = 8)
		expect(modules[4 * matrix.version + 9]![8]).toBe(true);
	});

	it("手机观察页保留 doc-view 挂载、settlement 筛选与单例 watchdog", () => {
		const html = renderMobileObserverHtml();
		expect(html).toContain('docView.id = "doc-view"');
		expect(html).toContain('["settlement", "数值结算"]');
		expect(html).toContain("if (!state.watchdog)");
		expect(html).not.toContain("innerHTML");
	});
});
