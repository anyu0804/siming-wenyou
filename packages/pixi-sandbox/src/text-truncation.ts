/** 按 Unicode 码点截断。兵牌把省略号算在限额内，导出摘要保留全部字位。 */
export function truncateCodePoints(text: string, limit: number, marker: "" | "…" = ""): string {
	if (limit <= 0) return "";
	if (text.length <= limit) return text;

	// 长篇来源只需读取到第一个超限字符。
	const prefix: string[] = [];
	for (const character of text) {
		if (prefix.length === limit) {
			if (marker) prefix.pop();
			return prefix.join("") + marker;
		}
		prefix.push(character);
	}
	return text;
}
