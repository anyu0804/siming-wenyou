import { roundDecimal } from "./world-numbers";

const MAX_EXPR_LENGTH = 512;
const MAX_EXPR_TOKENS = 128;
const MAX_EXPR_DEPTH = 32;

// ---------- 零 eval 安全数学表达式求值器 ----------

type ExprToken =
	| { kind: "number"; value: number }
	| { kind: "ident"; value: string }
	| { kind: "op"; value: "+" | "-" | "*" | "/" }
	| { kind: "lparen" }
	| { kind: "rparen" }
	| { kind: "comma" };

function tokenizeFormula(expr: string): ExprToken[] {
	const trimmed = expr.trim();
	if (!trimmed) throw new Error("公式表达式不能为空");
	if (trimmed.length > MAX_EXPR_LENGTH) {
		throw new Error(`公式表达式过长（上限 ${MAX_EXPR_LENGTH} 字符）`);
	}

	const tokens: ExprToken[] = [];
	let i = 0;
	while (i < trimmed.length) {
		const ch = trimmed.charAt(i);
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (tokens.length >= MAX_EXPR_TOKENS) {
			throw new Error(`公式词法单元超过上限（${MAX_EXPR_TOKENS}）`);
		}
		if ((ch >= "0" && ch <= "9") || (ch === "." && /\d/.test(trimmed.charAt(i + 1)))) {
			let end = i;
			let seenDot = false;
			while (end < trimmed.length) {
				const c = trimmed.charAt(end);
				if (c >= "0" && c <= "9") {
					end += 1;
				} else if (c === "." && !seenDot) {
					seenDot = true;
					end += 1;
				} else {
					break;
				}
			}
			const rawNum = trimmed.slice(i, end);
			const num = Number(rawNum);
			if (!Number.isFinite(num)) throw new Error(`非法数字字面量：${rawNum}`);
			tokens.push({ kind: "number", value: num });
			i = end;
			continue;
		}
		if (/[A-Za-z_\u4e00-\u9fa5]/.test(ch)) {
			let end = i + 1;
			while (end < trimmed.length && /[A-Za-z0-9_.\u4e00-\u9fa5]/.test(trimmed.charAt(end))) {
				end += 1;
			}
			tokens.push({ kind: "ident", value: trimmed.slice(i, end) });
			i = end;
			continue;
		}
		if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
			tokens.push({ kind: "op", value: ch });
			i += 1;
			continue;
		}
		if (ch === "(") {
			tokens.push({ kind: "lparen" });
			i += 1;
			continue;
		}
		if (ch === ")") {
			tokens.push({ kind: "rparen" });
			i += 1;
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma" });
			i += 1;
			continue;
		}
		throw new Error(`公式包含不支持的字符「${ch}」（仅支持四则运算、括号、变量与白名单数学函数）`);
	}
	return tokens;
}

const SAFE_MATH_FUNCTIONS: Readonly<Record<string, (args: number[]) => number>> = {
	min: (args) => {
		if (args.length < 1) throw new Error("min() 至少需要 1 个参数");
		return Math.min(...args);
	},
	max: (args) => {
		if (args.length < 1) throw new Error("max() 至少需要 1 个参数");
		return Math.max(...args);
	},
	clamp: (args) => {
		if (args.length !== 3) throw new Error("clamp(x, min, max) 需要 3 个参数");
		const [x, lo, hi] = args as [number, number, number];
		if (lo > hi) throw new Error(`clamp 下限(${lo})大于上限(${hi})`);
		return Math.min(hi, Math.max(lo, x));
	},
	round: (args) => {
		const x = args[0];
		if (x === undefined || args.length > 2) throw new Error("round(x, digits?) 需要 1～2 个参数");
		const digits = args[1] !== undefined ? Math.max(0, Math.min(6, Math.trunc(args[1]))) : 0;
		const factor = 10 ** digits;
		return Math.round((x + Math.sign(x) * Number.EPSILON) * factor) / factor;
	},
	floor: (args) => {
		if (args.length !== 1 || args[0] === undefined) throw new Error("floor(x) 需要 1 个参数");
		return Math.floor(args[0]);
	},
	ceil: (args) => {
		if (args.length !== 1 || args[0] === undefined) throw new Error("ceil(x) 需要 1 个参数");
		return Math.ceil(args[0]);
	},
	abs: (args) => {
		if (args.length !== 1 || args[0] === undefined) throw new Error("abs(x) 需要 1 个参数");
		return Math.abs(args[0]);
	},
};

/**
 * 零 eval / 零 Function 的确定性递归下降数学表达式求值器：
 * 支持 + - * / ( )、一元正负号、变量字典与 min/max/clamp/round/floor/ceil/abs。
 */
export function evaluateFormulaExpression(
	expression: string,
	variables: ReadonlyMap<string, number>,
): number {
	return evaluateWithResolver(expression, (key) => variables.get(key));
}

export function evaluateWithResolver(
	expression: string,
	resolveVariable: (name: string) => number | undefined,
): number {
	const tokens = tokenizeFormula(expression);
	let pos = 0;

	const peek = (): ExprToken | undefined => tokens[pos];
	const consume = (): ExprToken | undefined => tokens[pos++];

	const parseExpression = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式括号嵌套层数过深");
		let left = parseTerm(depth + 1);
		while (true) {
			const tok = peek();
			if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
				consume();
				const right = parseTerm(depth + 1);
				left = tok.value === "+" ? roundDecimal(left + right) : roundDecimal(left - right);
			} else {
				break;
			}
		}
		return left;
	};

	const parseTerm = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		let left = parseUnary(depth + 1);
		while (true) {
			const tok = peek();
			if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
				consume();
				const right = parseUnary(depth + 1);
				if (tok.value === "/") {
					if (right === 0) throw new Error("公式计算出现除以 0");
					left = roundDecimal(left / right);
				} else {
					left = roundDecimal(left * right);
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseUnary = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		const tok = peek();
		if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
			consume();
			const val = parseUnary(depth + 1);
			return tok.value === "-" ? roundDecimal(-val) : val;
		}
		return parsePrimary(depth + 1);
	};

	const parsePrimary = (depth: number): number => {
		if (depth > MAX_EXPR_DEPTH) throw new Error("公式嵌套层数过深");
		const tok = consume();
		if (!tok) throw new Error("公式意外结束，缺少操作数");
		if (tok.kind === "number") return roundDecimal(tok.value);
		if (tok.kind === "lparen") {
			const inner = parseExpression(depth + 1);
			const close = consume();
			if (close?.kind !== "rparen") throw new Error("公式缺少右括号 )");
			return inner;
		}
		if (tok.kind === "ident") {
			if (peek()?.kind === "lparen") {
				consume(); // consume "("
				const fnName = tok.value.toLowerCase();
				const fn = Object.hasOwn(SAFE_MATH_FUNCTIONS, fnName) ? SAFE_MATH_FUNCTIONS[fnName] : undefined;
				if (!fn) {
					throw new Error(`公式包含未授权函数「${tok.value}」（仅允许 min/max/clamp/round/floor/ceil/abs）`);
				}
				const args: number[] = [];
				if (peek()?.kind !== "rparen") {
					while (true) {
						args.push(parseExpression(depth + 1));
						if (peek()?.kind === "comma") {
							consume();
							continue;
						}
						break;
					}
				}
				const close = consume();
				if (close?.kind !== "rparen") throw new Error(`函数 ${tok.value}() 缺少右括号 )`);
				return roundDecimal(fn(args));
			}
			const resolved = resolveVariable(tok.value);
			if (resolved === undefined) {
				throw new Error(`公式变量「${tok.value}」未定义（请检查指标名或通过 vars 传入）`);
			}
			return roundDecimal(resolved);
		}
		throw new Error(`公式语法错误：意外标记 ${tok.kind}`);
	};

	const result = parseExpression(0);
	if (pos < tokens.length) {
		throw new Error(`公式尾端存在多余内容（第 ${pos + 1} 个标记起无法解析）`);
	}
	return roundDecimal(result);
}
