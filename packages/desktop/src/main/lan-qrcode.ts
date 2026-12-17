/**
 * 零依赖 QR Code 编码器（Byte 模式，ECC Level L/M，版本 1–10）。
 *
 * 手机观察页靠这个二维码进入：桌面端把 `http://<ip>:<port>/?t=<token>` 编码成 SVG data URL，
 * 手机系统相机 / 微信「扫一扫」直接打开。刻意不引第三方包（零新增依赖），
 * 实现遵循 ISO/IEC 18004 的标准流程：比特流 → RS 纠错 → 交织 → 模块布局 → 掩码择优 → 格式信息。
 * 版本 10 的 L 级容量为 274 数据码字（约 271 字节），远超带 IPv4 + 端口 + token 的完整 URL。
 */

export type QrEccLevel = "L" | "M";

interface QrBlockGroup {
	/** 该组块数 */
	count: number;
	/** 该组每块数据码字数 */
	dataCodewords: number;
}

interface QrSpec {
	/** 每块纠错码字数 */
	ecCodewordsPerBlock: number;
	groups: QrBlockGroup[];
}

/** 版本 1–10 × ECC L/M 的分块表（其余级别不在本编码器范围内）。 */
const QR_SPECS: Record<QrEccLevel, QrSpec[]> = {
	L: [
		{ ecCodewordsPerBlock: 7, groups: [{ count: 1, dataCodewords: 19 }] },
		{ ecCodewordsPerBlock: 10, groups: [{ count: 1, dataCodewords: 34 }] },
		{ ecCodewordsPerBlock: 15, groups: [{ count: 1, dataCodewords: 55 }] },
		{ ecCodewordsPerBlock: 20, groups: [{ count: 1, dataCodewords: 80 }] },
		{ ecCodewordsPerBlock: 26, groups: [{ count: 1, dataCodewords: 108 }] },
		{ ecCodewordsPerBlock: 18, groups: [{ count: 2, dataCodewords: 68 }] },
		{ ecCodewordsPerBlock: 20, groups: [{ count: 2, dataCodewords: 78 }] },
		{ ecCodewordsPerBlock: 24, groups: [{ count: 2, dataCodewords: 97 }] },
		{ ecCodewordsPerBlock: 30, groups: [{ count: 2, dataCodewords: 116 }] },
		{
			ecCodewordsPerBlock: 18,
			groups: [
				{ count: 2, dataCodewords: 68 },
				{ count: 2, dataCodewords: 69 },
			],
		},
	],
	M: [
		{ ecCodewordsPerBlock: 10, groups: [{ count: 1, dataCodewords: 16 }] },
		{ ecCodewordsPerBlock: 16, groups: [{ count: 1, dataCodewords: 28 }] },
		{ ecCodewordsPerBlock: 26, groups: [{ count: 1, dataCodewords: 44 }] },
		{ ecCodewordsPerBlock: 18, groups: [{ count: 2, dataCodewords: 32 }] },
		{ ecCodewordsPerBlock: 24, groups: [{ count: 2, dataCodewords: 43 }] },
		{ ecCodewordsPerBlock: 16, groups: [{ count: 4, dataCodewords: 27 }] },
		{ ecCodewordsPerBlock: 18, groups: [{ count: 4, dataCodewords: 31 }] },
		{
			ecCodewordsPerBlock: 22,
			groups: [
				{ count: 2, dataCodewords: 38 },
				{ count: 2, dataCodewords: 39 },
			],
		},
		{
			ecCodewordsPerBlock: 22,
			groups: [
				{ count: 3, dataCodewords: 36 },
				{ count: 2, dataCodewords: 37 },
			],
		},
		{
			ecCodewordsPerBlock: 26,
			groups: [
				{ count: 4, dataCodewords: 43 },
				{ count: 1, dataCodewords: 44 },
			],
		},
	],
};

const MIN_VERSION = 1;
const MAX_VERSION = 10;
/** 静区宽度（模块数）：4 是标准下限，微信/系统相机都按这个量级判读。 */
const QUIET_ZONE = 4;
/** 格式信息里 ECC 级别的 2 位编码（L=01、M=00；Q/H 未实现）。 */
const ECC_FORMAT_BITS: Record<QrEccLevel, number> = { L: 1, M: 0 };

interface QrMatrix {
	version: number;
	ecc: QrEccLevel;
	size: number;
	/** modules[row][col] === true 表示深色模块 */
	modules: boolean[][];
}

/** GF(256) 指数/对数表（本原多项式 0x11D）。 */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
	let value = 1;
	for (let index = 0; index < 255; index++) {
		GF_EXP[index] = value;
		GF_LOG[value] = index;
		value <<= 1;
		if (value & 0x100) value ^= 0x11d;
	}
	for (let index = 255; index < 512; index++) GF_EXP[index] = GF_EXP[index - 255] ?? 0;
}

function gfMultiply(left: number, right: number): number {
	if (left === 0 || right === 0) return 0;
	return GF_EXP[(GF_LOG[left] ?? 0) + (GF_LOG[right] ?? 0)] ?? 0;
}

/** RS 生成多项式的非首项系数（monic，长度 = 纠错码字数）。 */
function rsDivisor(degree: number): Uint8Array {
	const divisor = new Uint8Array(degree);
	divisor[degree - 1] = 1;
	let root = 1;
	for (let index = 0; index < degree; index++) {
		for (let position = 0; position < divisor.length; position++) {
			divisor[position] = gfMultiply(divisor[position] ?? 0, root);
			if (position + 1 < divisor.length) {
				divisor[position] = (divisor[position] ?? 0) ^ (divisor[position + 1] ?? 0);
			}
		}
		root = gfMultiply(root, 0x02);
	}
	return divisor;
}

/** 单块 RS 纠错码字（余数）。 */
function rsRemainder(data: Uint8Array, ecCodewords: number): Uint8Array {
	const divisor = rsDivisor(ecCodewords);
	const result = new Uint8Array(ecCodewords);
	for (const byte of data) {
		const factor = byte ^ (result[0] ?? 0);
		result.copyWithin(0, 1);
		result[ecCodewords - 1] = 0;
		if (factor !== 0) {
			for (let index = 0; index < ecCodewords; index++) {
				result[index] = (result[index] ?? 0) ^ gfMultiply(divisor[index] ?? 0, factor);
			}
		}
	}
	return result;
}

function totalDataCodewords(spec: QrSpec): number {
	return spec.groups.reduce((sum, group) => sum + group.count * group.dataCodewords, 0);
}

/** Byte 模式的字符计数位宽：版本 1–9 为 8 位，10 起为 16 位。 */
function charCountBits(version: number): number {
	return version <= 9 ? 8 : 16;
}

function pickVersion(byteLength: number, ecc: QrEccLevel): number {
	for (let version = MIN_VERSION; version <= MAX_VERSION; version++) {
		const spec = QR_SPECS[ecc][version - 1];
		if (!spec) continue;
		const capacityBits = totalDataCodewords(spec) * 8;
		const neededBits = 4 + charCountBits(version) + byteLength * 8;
		if (neededBits <= capacityBits) return version;
	}
	throw new Error("QR payload too long for versions 1-10");
}

function encodeDataCodewords(payload: Uint8Array, version: number, ecc: QrEccLevel): Uint8Array {
	const spec = QR_SPECS[ecc][version - 1];
	if (!spec) throw new Error(`QR version ${version} is not supported`);
	const capacityBytes = totalDataCodewords(spec);
	const bits: number[] = [];
	const pushBits = (value: number, length: number) => {
		for (let index = length - 1; index >= 0; index--) bits.push((value >>> index) & 1);
	};
	pushBits(0b0100, 4);
	pushBits(payload.length, charCountBits(version));
	for (const byte of payload) pushBits(byte, 8);
	const capacityBits = capacityBytes * 8;
	const terminator = Math.min(4, capacityBits - bits.length);
	for (let index = 0; index < terminator; index++) bits.push(0);
	while (bits.length % 8 !== 0) bits.push(0);
	const codewords = new Uint8Array(capacityBytes);
	for (let index = 0; index < bits.length / 8; index++) {
		let byte = 0;
		for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | (bits[index * 8 + bit] ?? 0);
		codewords[index] = byte;
	}
	// 填充字节固定 0xEC / 0x11 交替（标准 PAD0/PAD1）
	const padBytes = [0xec, 0x11];
	for (let index = bits.length / 8, pad = 0; index < capacityBytes; index++, pad++) {
		codewords[index] = padBytes[pad % 2] ?? 0xec;
	}
	return codewords;
}

/** 数据码字 → （数据块 + 纠错块）→ 交织后的完整码字序列。 */
function interleaveCodewords(data: Uint8Array, version: number, ecc: QrEccLevel): Uint8Array {
	const spec = QR_SPECS[ecc][version - 1];
	if (!spec) throw new Error(`QR version ${version} is not supported`);
	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];
	let offset = 0;
	for (const group of spec.groups) {
		for (let block = 0; block < group.count; block++) {
			const slice = data.slice(offset, offset + group.dataCodewords);
			offset += group.dataCodewords;
			dataBlocks.push(slice);
			ecBlocks.push(rsRemainder(slice, spec.ecCodewordsPerBlock));
		}
	}
	const totalCodewords = totalDataCodewords(spec) + spec.ecCodewordsPerBlock * dataBlocks.length;
	const result = new Uint8Array(totalCodewords);
	let cursor = 0;
	const maxData = Math.max(...dataBlocks.map((block) => block.length));
	for (let index = 0; index < maxData; index++) {
		for (const block of dataBlocks) {
			if (index < block.length) result[cursor++] = block[index] ?? 0;
		}
	}
	for (let index = 0; index < spec.ecCodewordsPerBlock; index++) {
		for (const block of ecBlocks) result[cursor++] = block[index] ?? 0;
	}
	return result;
}

function alignmentPositions(version: number, size: number): number[] {
	if (version === 1) return [];
	const count = Math.floor(version / 7) + 2;
	const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
	const positions = [6];
	for (let position = size - 7; positions.length < count; position -= step) positions.splice(1, 0, position);
	return positions;
}

function createMatrix(version: number): { size: number; modules: boolean[][]; isFunction: boolean[][] } {
	const size = 17 + version * 4;
	const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
	const isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
	return { size, modules, isFunction };
}

function setFunction(
	matrix: { modules: boolean[][]; isFunction: boolean[][] },
	column: number,
	row: number,
	dark: boolean,
): void {
	matrix.modules[row]![column] = dark;
	matrix.isFunction[row]![column] = true;
}

function drawFinderPattern(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	centerX: number,
	centerY: number,
): void {
	for (let deltaY = -4; deltaY <= 4; deltaY++) {
		for (let deltaX = -4; deltaX <= 4; deltaX++) {
			const column = centerX + deltaX;
			const row = centerY + deltaY;
			if (column < 0 || column >= matrix.size || row < 0 || row >= matrix.size) continue;
			const distance = Math.max(Math.abs(deltaX), Math.abs(deltaY));
			setFunction(matrix, column, row, distance !== 2 && distance !== 4);
		}
	}
}

function drawAlignmentPattern(
	matrix: { modules: boolean[][]; isFunction: boolean[][] },
	centerX: number,
	centerY: number,
): void {
	for (let deltaY = -2; deltaY <= 2; deltaY++) {
		for (let deltaX = -2; deltaX <= 2; deltaX++) {
			setFunction(
				matrix,
				centerX + deltaX,
				centerY + deltaY,
				Math.max(Math.abs(deltaX), Math.abs(deltaY)) !== 1,
			);
		}
	}
}

function drawFunctionPatterns(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	version: number,
): void {
	const { size } = matrix;
	for (let index = 0; index < size; index++) {
		setFunction(matrix, 6, index, index % 2 === 0);
		setFunction(matrix, index, 6, index % 2 === 0);
	}
	drawFinderPattern(matrix, 3, 3);
	drawFinderPattern(matrix, size - 4, 3);
	drawFinderPattern(matrix, 3, size - 4);
	const positions = alignmentPositions(version, size);
	for (let vertical = 0; vertical < positions.length; vertical++) {
		for (let horizontal = 0; horizontal < positions.length; horizontal++) {
			const onFinder =
				(vertical === 0 && horizontal === 0) ||
				(vertical === 0 && horizontal === positions.length - 1) ||
				(vertical === positions.length - 1 && horizontal === 0);
			if (onFinder) continue;
			drawAlignmentPattern(matrix, positions[horizontal] ?? 0, positions[vertical] ?? 0);
		}
	}
	drawFormatBits(matrix, "M", 0);
	if (version >= 7) drawVersionBits(matrix, version);
}

function getBit(value: number, index: number): boolean {
	return ((value >>> index) & 1) !== 0;
}

function formatBitsValue(ecc: QrEccLevel, mask: number): number {
	const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
	let remainder = data;
	for (let index = 0; index < 10; index++) {
		remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
	}
	return ((data << 10) | remainder) ^ 0x5412;
}

function drawFormatBits(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	ecc: QrEccLevel,
	mask: number,
): void {
	const bits = formatBitsValue(ecc, mask);
	const { size } = matrix;
	for (let index = 0; index <= 5; index++) setFunction(matrix, 8, index, getBit(bits, index));
	setFunction(matrix, 8, 7, getBit(bits, 6));
	setFunction(matrix, 8, 8, getBit(bits, 7));
	setFunction(matrix, 7, 8, getBit(bits, 8));
	for (let index = 9; index < 15; index++) setFunction(matrix, 14 - index, 8, getBit(bits, index));
	for (let index = 0; index < 8; index++) setFunction(matrix, size - 1 - index, 8, getBit(bits, index));
	for (let index = 8; index < 15; index++) setFunction(matrix, 8, size - 15 + index, getBit(bits, index));
	setFunction(matrix, 8, size - 8, true);
}

function drawVersionBits(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	version: number,
): void {
	let remainder = version;
	for (let index = 0; index < 12; index++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
	const bits = (version << 12) | remainder;
	for (let index = 0; index < 18; index++) {
		const dark = getBit(bits, index);
		const high = matrix.size - 11 + (index % 3);
		const low = Math.floor(index / 3);
		setFunction(matrix, high, low, dark);
		setFunction(matrix, low, high, dark);
	}
}

function drawCodewords(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	codewords: Uint8Array,
): void {
	let bitIndex = 0;
	for (let right = matrix.size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		for (let vertical = 0; vertical < matrix.size; vertical++) {
			for (let columnOffset = 0; columnOffset < 2; columnOffset++) {
				const column = right - columnOffset;
				const upward = ((right + 1) & 2) === 0;
				const row = upward ? matrix.size - 1 - vertical : vertical;
				if (matrix.isFunction[row]![column]) continue;
				if (bitIndex >= codewords.length * 8) continue;
				matrix.modules[row]![column] = getBit(codewords[bitIndex >>> 3] ?? 0, 7 - (bitIndex & 7));
				bitIndex++;
			}
		}
	}
}

function maskBit(mask: number, column: number, row: number): boolean {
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

function applyMask(
	matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] },
	mask: number,
): void {
	for (let row = 0; row < matrix.size; row++) {
		for (let column = 0; column < matrix.size; column++) {
			if (matrix.isFunction[row]![column]) continue;
			if (maskBit(mask, column, row)) {
				matrix.modules[row]![column] = !matrix.modules[row]![column];
			}
		}
	}
}

/** 掩码惩罚分（四条标准规则），分越低越好。 */
function penaltyScore(modules: boolean[][]): number {
	const size = modules.length;
	let penalty = 0;
	const runPenalty = (runLength: number) => (runLength >= 5 ? 3 + (runLength - 5) : 0);
	for (let row = 0; row < size; row++) {
		let runColor = modules[row]![0];
		let runLength = 1;
		for (let column = 1; column < size; column++) {
			if (modules[row]![column] === runColor) {
				runLength++;
			} else {
				penalty += runPenalty(runLength);
				runColor = modules[row]![column];
				runLength = 1;
			}
		}
		penalty += runPenalty(runLength);
	}
	for (let column = 0; column < size; column++) {
		let runColor = modules[0]![column];
		let runLength = 1;
		for (let row = 1; row < size; row++) {
			if (modules[row]![column] === runColor) {
				runLength++;
			} else {
				penalty += runPenalty(runLength);
				runColor = modules[row]![column];
				runLength = 1;
			}
		}
		penalty += runPenalty(runLength);
	}
	for (let row = 0; row < size - 1; row++) {
		for (let column = 0; column < size - 1; column++) {
			const color = modules[row]![column];
			if (
				color === modules[row]![column + 1] &&
				color === modules[row + 1]![column] &&
				color === modules[row + 1]![column + 1]
			) {
				penalty += 3;
			}
		}
	}
	const finderLike = (get: (index: number) => boolean): number => {
		let count = 0;
		const pattern = [true, false, true, true, true, false, true];
		for (let start = 0; start + 7 <= size; start++) {
			let matches = true;
			for (let offset = 0; offset < 7; offset++) {
				if (get(start + offset) !== pattern[offset]) {
					matches = false;
					break;
				}
			}
			if (!matches) continue;
			// 需要一侧 4 个浅色模块（静区语义）
			const before = start - 4 >= 0;
			const after = start + 11 <= size;
			const lightBefore =
				before &&
				[1, 2, 3, 4].every((offset) => get(start - offset) === false);
			const lightAfter =
				after && [7, 8, 9, 10].every((offset) => get(start + offset) === false);
			if (lightBefore || lightAfter) count++;
		}
		return count;
	};
	for (let row = 0; row < size; row++) penalty += 40 * finderLike((index) => modules[row]?.[index] === true);
	for (let column = 0; column < size; column++) {
		penalty += 40 * finderLike((index) => modules[index]?.[column] === true);
	}
	let dark = 0;
	for (const row of modules) for (const module of row) if (module) dark++;
	const total = size * size;
	const percent = (dark * 100) / total;
	penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;
	return penalty;
}

function cloneMatrix(matrix: { size: number; modules: boolean[][]; isFunction: boolean[][] }): boolean[][] {
	return matrix.modules.map((row) => [...row]);
}

/** 生成模块矩阵（含掩码择优；对外暴露给单测做独立解码校验）。 */
export function encodeQrMatrix(text: string, options: { ecc?: QrEccLevel } = {}): QrMatrix {
	const payload = new TextEncoder().encode(text);
	const preferred = options.ecc ?? "M";
	let ecc: QrEccLevel = preferred;
	let version: number;
	try {
		version = pickVersion(payload.length, ecc);
	} catch (error) {
		if (preferred === "L") throw error;
		ecc = "L";
		version = pickVersion(payload.length, ecc);
	}
	const dataCodewords = encodeDataCodewords(payload, version, ecc);
	const codewords = interleaveCodewords(dataCodewords, version, ecc);
	const matrix = createMatrix(version);
	drawFunctionPatterns(matrix, version);
	drawCodewords(matrix, codewords);
	let bestMask = 0;
	let bestScore = Number.POSITIVE_INFINITY;
	let bestModules: boolean[][] | null = null;
	for (let mask = 0; mask < 8; mask++) {
		applyMask(matrix, mask);
		drawFormatBits(matrix, ecc, mask);
		const score = penaltyScore(matrix.modules);
		if (score < bestScore) {
			bestScore = score;
			bestMask = mask;
			bestModules = cloneMatrix(matrix);
		}
		applyMask(matrix, mask);
	}
	drawFormatBits(matrix, ecc, bestMask);
	return {
		version,
		ecc,
		size: matrix.size,
		modules: bestModules ?? cloneMatrix(matrix),
	};
}

/** 单模块像素尺寸（SVG 用户单位）：足够大，输出清晰可扫。 */
const MODULE_PX = 8;

/** 生成可直接塞进 `<img src>` 的黑白二维码 SVG data URL（含 4 模块静区）。 */
export function generateQrSvgDataUrl(text: string): string {
	const matrix = encodeQrMatrix(text);
	const dimension = (matrix.size + QUIET_ZONE * 2) * MODULE_PX;
	const rectangles: string[] = [];
	for (let row = 0; row < matrix.size; row++) {
		for (let column = 0; column < matrix.size; column++) {
			if (!matrix.modules[row]![column]) continue;
			const x = (column + QUIET_ZONE) * MODULE_PX;
			const y = (row + QUIET_ZONE) * MODULE_PX;
			rectangles.push(`<rect x="${x}" y="${y}" width="${MODULE_PX}" height="${MODULE_PX}"/>`);
		}
	}
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" width="${dimension}" height="${dimension}" ` +
		`viewBox="0 0 ${dimension} ${dimension}" shape-rendering="crispEdges" role="img">` +
		`<rect width="${dimension}" height="${dimension}" fill="#ffffff"/>` +
		`<g fill="#000000">${rectangles.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}
