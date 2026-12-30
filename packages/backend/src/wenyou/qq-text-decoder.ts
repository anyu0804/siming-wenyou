// 正文里的「一」(U+4E00) 等汉字也带 NUL，可能稀释甚至反转日期所在侧的优势。
// 优先找按字对对齐的日期。没有日期时，须同时有单侧 NUL 和聊天格式证据。
function decodeBomlessUtf16(buf: Buffer, truncated: boolean): string | undefined {
	if (buf.length < 4 || buf.length % 2 !== 0) return;
	const sample = buf.subarray(0, 4096);
	if (!sample.includes(0)) return;
	let even = 0;
	let odd = 0;
	for (let i = 0; i < sample.length; i += 2) {
		if (buf[i] === 0) even++;
		if (buf[i + 1] === 0) odd++;
	}
	for (const encoding of ["utf-16le", "utf-16be"] as const) {
		const [high, low] = encoding === "utf-16le" ? [odd, even] : [even, odd];
		const ascii = high === sample.length / 2 && low === 0;
		const dominant = high >= 4 && high >= 8 * low;
		if (!ascii && !dominant && high < 8) continue;
		const prefix = new TextDecoder(encoding).decode(sample, { stream: true });
		const dated = /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(prefix);
		const chat = /(?:^|\s)\d{1,2}:\d{2}|消息对象[:：]|"(?:messages|records|sender|text)"\s*:/.test(prefix);
		if (!dated && !(dominant && chat) && !(ascii && /^[\t\r\n -~]+$/.test(prefix))) continue;
		try {
			const text = new TextDecoder(encoding, { fatal: true }).decode(buf, { stream: truncated });
			if (!/(?![\t\r\n])\p{Cc}|[\uFFFE\uFFFF]/u.test(text)) return text;
		} catch {
			// 完整字对里出现非法代理项时，仍按原始字节尝试其他编码。
		}
	}
}

/** 优先按 BOM 解码，再识别无 BOM 的 UTF-16，其余按严格 UTF-8、GB18030 顺序尝试。 */
export function decodeChatTextBuffer(buf: Buffer, { truncated = false } = {}): string {
	// 仅预览允许丢弃末尾不完整的字节或代理对，其他编码仍接收原始长度。
	const options = { stream: truncated };
	const pairs = truncated && buf.length % 2 ? buf.subarray(0, -1) : buf;
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		return new TextDecoder("utf-8").decode(buf.subarray(3), options);
	}
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
		return new TextDecoder("utf-16le").decode(pairs.subarray(2), options);
	}
	if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
		return new TextDecoder("utf-16be").decode(pairs.subarray(2), options);
	}
	const utf16 = decodeBomlessUtf16(pairs, truncated);
	if (utf16 !== undefined) return utf16;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buf, options);
	} catch {
		return new TextDecoder("gb18030").decode(buf, options);
	}
}
