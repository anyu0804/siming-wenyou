import { expect, it } from "vitest";
import { buildChatDigest, isNoiseMessage } from "../src/wenyou/chat-digest";
import { decodeChatTextBuffer, inferGroupMeta, parseChatExport } from "../src/wenyou/qq-ingest";

it.each(["䶮", "𠮷"])("BUG-02 普通玩家只发送扩展汉字 %s 时轻量摘要保留原文", (text) => {
	const message = {
		sourceId: "s1",
		groupId: "g1",
		groupName: "测试群",
		sender: "玩家甲",
		timestamp: "2026-01-01 12:00:00",
		text,
		fingerprint: "fp1",
		lineIndex: 0,
	};
	expect(isNoiseMessage(message)).toBe(false);
	const digest = buildChatDigest([message], { mode: "light" });
	expect(digest.noiseFilteredCount).toBe(0);
	expect(digest.digestText).toContain(text);
});

it.each(["LE", "BE"])("BUG-03 无 BOM 的 UTF-16%s 群聊导出可解码并解析", (order) => {
	const chat = "玩家甲 2026-01-01 12:00:00\r\n䶮与𠮷已到北港。\r\n";
	const bytes = Buffer.from(chat, "utf16le");
	if (order === "BE") bytes.swap16();
	const text = decodeChatTextBuffer(bytes);
	expect(text).toBe(chat);
	const messages = parseChatExport(text, ".txt", inferGroupMeta("测试群.txt"));
	expect(messages).toHaveLength(1);
	expect(messages[0]?.record).toMatchObject({ sender: "玩家甲", text: "䶮与𠮷已到北港。" });
});

it("BUG-03 仅在完整字对中出现明显单侧 NUL 时推断 UTF-16", () => {
	expect(decodeChatTextBuffer(Buffer.from("12", "utf16le"))).toBe("12");
	for (const text of ["a\0", "a\0b\0c", "ab\0cde", "a\0\0b", "玩家甲已抵达"]) {
		expect(decodeChatTextBuffer(Buffer.from(text))).toBe(text);
	}
	expect(decodeChatTextBuffer(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).toBe("中文");
});

it.each(["LE", "BE"])("BUG-03 342 字节的长中文首条消息可按无 BOM UTF-16%s 回读", (order) => {
	const header = "玩家甲 2026-01-01 12:00:00\r\n";
	for (const character of ["甲", "一"]) {
		const body = character.repeat(171 - header.length - 2);
		const chat = header + body + "\r\n";
		const bytes = Buffer.from(chat, "utf16le");
		if (order === "BE") bytes.swap16();
		expect(bytes).toHaveLength(342);
		const text = decodeChatTextBuffer(bytes);
		expect(text).toBe(chat);
		const parsed = parseChatExport(text, ".txt", inferGroupMeta("测试群.txt"));
		expect(parsed[0]?.record).toMatchObject({ sender: "玩家甲", text: body });
	}
});

it.each(["LE", "BE"])("BUG-03 UTF-16%s 无日期短时间、斜线日期和截断代理对", (order) => {
	for (const header of ["甲 12:34\n", "2026/01/01 12:34:56 玩家甲\n", "\uFEFF甲 12:34\n"]) {
		const chat = header + "中".repeat(150);
		const bytes = Buffer.from(chat + "𠮷", "utf16le");
		if (order === "BE") bytes.swap16();
		for (const cut of [1, 2, 3]) {
			expect(decodeChatTextBuffer(bytes.subarray(0, -cut), { truncated: true })).toBe(
				chat.replace(/^\uFEFF/, ""),
			);
		}
	}
});

it("BUG-03 不将 UTF-8、GB18030、零星同侧 NUL 或非法代理对误判为 UTF-16", () => {
	for (const text of [
		"2026-01-01 玩家甲𠮷",
		"a\0b\0c\0d\0plain text",
		"a\0b\0c\0d\0中文",
		"\x01\0\x02\0\x03\0\x04\0",
	]) {
		expect(decodeChatTextBuffer(Buffer.from(text))).toBe(text);
	}
	const gb = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x81, 0x30, 0x81, 0x30]);
	expect(decodeChatTextBuffer(gb)).toBe("中文\u0080");
	const gbWithNuls = Buffer.concat([Buffer.from("a\0b\0c\0d\0"), gb]);
	expect(decodeChatTextBuffer(gbWithNuls)).toBe("a\0b\0c\0d\0中文\u0080");
	const invalid = Buffer.from("2026-01-01 12:00:00\n\uD800!", "utf16le");
	expect(decodeChatTextBuffer(invalid)).toContain("\0");
	const partial = Buffer.from("有效𠮷").subarray(0, -1);
	expect(decodeChatTextBuffer(partial, { truncated: true })).toBe("有效");
});
