const ROUND_SCALE = 1_000_000;

/** 定点舍入（保留最多 6 位小数并抹去 -0），消除 IEEE-754 0.1+0.2 尾差 */
export function roundDecimal(value: number): number {
	if (!Number.isFinite(value)) {
		throw new Error(`数值计算溢出或非有限数：${String(value)}`);
	}
	const rounded = Math.round((value + Math.sign(value) * Number.EPSILON) * ROUND_SCALE) / ROUND_SCALE;
	return Object.is(rounded, -0) ? 0 : rounded;
}

export function formatMetricNumber(value: number): string {
	const rounded = roundDecimal(value);
	return String(rounded);
}

export function formatSignedDelta(delta: number): string {
	const rounded = roundDecimal(delta);
	if (rounded > 0) return `+${rounded}`;
	return String(rounded);
}
