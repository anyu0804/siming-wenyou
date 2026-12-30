import { roundDecimal } from "./world-state";

const CHINESE_DIGITS: Readonly<Record<string, number>> = {
	零: 0,
	〇: 0,
	一: 1,
	二: 2,
	两: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	七: 7,
	八: 8,
	九: 9,
};

const SMALL_UNITS: Readonly<Record<string, number>> = {
	十: 10,
	百: 100,
	千: 1_000,
};

const BIG_UNITS: Readonly<Record<string, number>> = {
	万: 10_000,
	亿: 100_000_000,
};

/**
 * 解析中文或阿拉伯数字（含小数、千分位逗号、元=1、廿/卅、千/百/十/万/亿与逐位年份如「一九三六」）。
 */
export function parseChineseOrArabicNumber(rawInput: string): number | null {
	const cleaned = rawInput.replace(/[\s,，_]/g, "").trim();
	if (!cleaned) return null;
	if (cleaned === "元") return 1;

	// 1. 阿拉伯数字 + 可选中文量级后缀（如 28万、4.2万、1.5亿、3千）
	const arabicWithScale = /^([+-]?\d+(?:\.\d+)?)(十|百|千|万|亿)?$/.exec(cleaned);
	if (arabicWithScale) {
		const base = Number(arabicWithScale[1]);
		if (!Number.isFinite(base)) return null;
		const suffix = arabicWithScale[2];
		if (!suffix) return roundDecimal(base);
		const mult = BIG_UNITS[suffix] ?? SMALL_UNITS[suffix] ?? 1;
		return roundDecimal(base * mult);
	}

	// 2. 纯中文逐位年份写法（如 一九三六、二〇二六，共 3~4 个纯中文数字无单位）
	if (/^[零〇一二三四五六七八九]{3,4}$/.test(cleaned)) {
		let digits = "";
		for (const ch of cleaned) {
			const d = CHINESE_DIGITS[ch];
			if (d === undefined) return null;
			digits += String(d);
		}
		return Number(digits);
	}

	// 3. 标准中文位值数字（如 二十五、六年、四万二千、二十八万、一千二百、廿五、卅二）
	const expanded = cleaned.replace(/廿/g, "二十").replace(/卅/g, "三十");
	if (!/^[零〇一二两三四五六七八九十百千万亿]+$/.test(expanded)) {
		return null;
	}

	let total = 0;
	let section = 0;
	let currentDigit = 0;
	let hasDigit = false;
	let lastSmallUnit = 0;

	for (let i = 0; i < expanded.length; i += 1) {
		const ch = expanded[i]!;
		if (Object.hasOwn(CHINESE_DIGITS, ch)) {
			const d = CHINESE_DIGITS[ch]!;
			if (d === 0) {
				if (hasDigit) {
					section += currentDigit;
					currentDigit = 0;
					hasDigit = false;
				}
				lastSmallUnit = 0;
			} else {
				currentDigit = d;
				hasDigit = true;
			}
			continue;
		}
		if (Object.hasOwn(SMALL_UNITS, ch)) {
			const unit = SMALL_UNITS[ch]!;
			const val = hasDigit ? currentDigit : 1;
			section += val * unit;
			currentDigit = 0;
			hasDigit = false;
			lastSmallUnit = unit;
			continue;
		}
		if (Object.hasOwn(BIG_UNITS, ch)) {
			const bigUnit = BIG_UNITS[ch]!;
			if (hasDigit) {
				// 处理「三万二」口语缩略（若前一位是千/百/十则补齐，否则按个位）
				section += currentDigit;
				currentDigit = 0;
				hasDigit = false;
			}
			if (section === 0) section = 1;
			total += section * bigUnit;
			section = 0;
			lastSmallUnit = bigUnit;
		}
	}

	if (hasDigit) {
		// 口语「一万二」= 12000，「三千五」= 3500，「二百五」= 250；若前面出现过零（lastSmallUnit === 0）则就是个位
		if (lastSmallUnit >= 100 && section === 0 && total > 0) {
			total += currentDigit * (lastSmallUnit / 10);
		} else if (lastSmallUnit >= 100 && section > 0) {
			section += currentDigit * (lastSmallUnit / 10);
		} else {
			section += currentDigit;
		}
	}

	return roundDecimal(total + section);
}

/** 拆解复合单位（如 "万两" -> { scale: 10000, baseUnit: "两" }，"人" -> { scale: 1, baseUnit: "人" }） */
export function decomposeMetricUnit(rawUnit: string | undefined): { scale: number; baseUnit: string } {
	const u = (rawUnit ?? "").trim();
	if (!u) return { scale: 1, baseUnit: "" };
	const first = u[0]!;
	const scale = BIG_UNITS[first] ?? (first === "千" || first === "百" ? SMALL_UNITS[first] : undefined);
	if (scale && u.length > 1) {
		return { scale, baseUnit: u.slice(1) };
	}
	return { scale: 1, baseUnit: u };
}

export function parseCalendarYear(raw: string) {
	const year = parseChineseOrArabicNumber(raw);
	return year === null || year <= 0 ? null : Math.trunc(year);
}

export function numberScale(unit: string | undefined): number {
	return unit ? (BIG_UNITS[unit] ?? SMALL_UNITS[unit] ?? 1) : 1;
}
