import type { PackedCellLayerV2 } from "./map-types";

export const MAX_SAFE_CELL_COUNT = 2_000_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toFiniteNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function toNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * RLE 游程编码（移植自 Stage 0 rle-layer，零外部依赖）。
 */
export function encodeCellLayerRle(cells: readonly number[], maxVal = 65535): PackedCellLayerV2 {
	if (!Array.isArray(cells)) {
		throw new Error("RLE 编码输入必须为整数数组");
	}
	const runs: number[] = [];
	if (cells.length === 0) {
		return { encoding: "rle-v1", cellCount: 0, runs };
	}
	let currentVal = -1;
	let currentLen = 0;
	for (let i = 0; i < cells.length; i += 1) {
		const cell = cells[i];
		if (cell === undefined || !Number.isInteger(cell) || cell < 0 || cell > maxVal) {
			throw new Error(`RLE 编码地块值越界：index=${i}, value=${String(cell)}`);
		}
		if (cell === currentVal) {
			currentLen += 1;
		} else {
			if (currentLen > 0) runs.push(currentVal, currentLen);
			currentVal = cell;
			currentLen = 1;
		}
	}
	if (currentLen > 0) runs.push(currentVal, currentLen);
	return { encoding: "rle-v1", cellCount: cells.length, runs };
}

/**
 * RLE 游程解码（严格校验偶数长度、数值范围与游程总和边界，防溢出）。
 */
export function decodeCellLayerRle(packed: unknown, maxVal = 65535): number[] {
	if (!isRecord(packed)) {
		throw new Error("RLE 图层必须为对象");
	}
	if (packed.encoding !== "rle-v1") {
		throw new Error(`不支持的 RLE 编码格式：${String(packed.encoding)}`);
	}
	const cellCount = packed.cellCount;
	if (typeof cellCount !== "number" || !Number.isInteger(cellCount) || cellCount < 0) {
		throw new Error("RLE cellCount 必须为非负整数");
	}
	if (cellCount > MAX_SAFE_CELL_COUNT) {
		throw new Error(`RLE cellCount（${cellCount}）超出安全上限（${MAX_SAFE_CELL_COUNT}）`);
	}
	const rawRuns = packed.runs;
	if (!Array.isArray(rawRuns) || rawRuns.length % 2 !== 0) {
		throw new Error("RLE runs 必须为偶数长度数组");
	}
	const out = new Array<number>(cellCount);
	let offset = 0;
	for (let i = 0; i < rawRuns.length; i += 2) {
		const val = rawRuns[i];
		const len = rawRuns[i + 1];
		if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > maxVal) {
			throw new Error(`RLE runs[${i}] 地块值非法`);
		}
		if (typeof len !== "number" || !Number.isInteger(len) || len < 1 || len > cellCount) {
			throw new Error(`RLE runs[${i + 1}] 游程长度非法`);
		}
		if (offset + len > cellCount) {
			throw new Error("RLE 游程总和超出 cellCount");
		}
		for (let j = 0; j < len; j += 1) {
			out[offset] = val;
			offset += 1;
		}
	}
	if (offset !== cellCount) {
		throw new Error(`RLE 总长度（${offset}）与 cellCount（${cellCount}）不匹配`);
	}
	return out;
}

export function unpackCellLayer(raw: unknown, maxVal = 65535): number[] {
	if (Array.isArray(raw)) {
		const out = new Array<number>(raw.length);
		for (let i = 0; i < raw.length; i += 1) {
			const n = toFiniteNumber(raw[i]);
			out[i] = n !== undefined && n >= 0 && n <= maxVal ? Math.trunc(n) : 0;
		}
		return out;
	}
	if (isRecord(raw) && raw.encoding === "rle-v1") {
		return decodeCellLayerRle(raw, maxVal);
	}
	return [];
}
