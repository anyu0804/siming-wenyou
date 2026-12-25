// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pullQqGroupsIncremental, type PiBackend } from "@percho/backend";
import type { PiApi } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
	showSaveDialog: vi.fn(),
	showOpenDialog: vi.fn(),
	showMessageBox: vi.fn(),
	showItemInFolder: vi.fn(),
	trashItem: vi.fn(async () => undefined),
	sendToRenderer: vi.fn(),
	registerInvokeHandlers: vi.fn(),
	fromWebContents: vi.fn(),
}));

vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => [], fromWebContents: electronMocks.fromWebContents },
	dialog: {
		showSaveDialog: electronMocks.showSaveDialog,
		showOpenDialog: electronMocks.showOpenDialog,
		showMessageBox: electronMocks.showMessageBox,
	},
	shell: {
		showItemInFolder: electronMocks.showItemInFolder,
		trashItem: electronMocks.trashItem,
	},
}));

vi.mock("./send", () => ({
	sendToRenderer: electronMocks.sendToRenderer,
}));

vi.mock("./invoke", () => ({
	registerInvokeHandlers: electronMocks.registerInvokeHandlers,
}));
vi.mock("../wenyou-protocol", () => ({
	registerAllowedAssetWorkspace: vi.fn(),
}));

import { registerWenyouIpc, sanitizeDocxFileName, trashMapAssetDialogInWorkspace } from "./wenyou";

const tempDirs: string[] = [];

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("本机私聊预览", () => {
	it("拒绝非本机窗口和子框架，取消不会读取，只放行用户本次确认的范围", async () => {
		const previewPrivate = vi.fn().mockResolvedValue({messages:[],truncated:false});
		registerWenyouIpc({wenyou:{ntqq:{previewPrivate}}} as unknown as PiBackend);
		const { wenyouNtqqPreviewPrivate: call } = electronMocks.registerInvokeHandlers.mock.lastCall![1];
		const end = Math.floor(Date.now() / 1000);
		const args = {peer:"10001",start:end-3600,end};
		const mainFrame = {};
		const sender = {mainFrame,isDestroyed:()=>false};
		await expect(call(args)).rejects.toThrow("本机");
		await expect(call(args,{sender,senderFrame:{}})).rejects.toThrow("本机");
		const event = {sender,senderFrame:mainFrame};
		expect(previewPrivate).not.toHaveBeenCalled();
		electronMocks.fromWebContents.mockReturnValue({isFocused:()=>true});
		electronMocks.showMessageBox.mockResolvedValueOnce({response:0});
		await expect(call(args,event)).resolves.toBeNull();
		expect(previewPrivate).not.toHaveBeenCalled();
		electronMocks.showMessageBox.mockResolvedValueOnce({response:1});
		await expect(call(args,event)).resolves.toEqual({messages:[],truncated:false});
		expect(previewPrivate).toHaveBeenCalledExactlyOnceWith(args);
	});
});

describe("main/ipc/wenyou chat export", () => {
	it("只暂存本次挑选的虚构导出到新世界，并由现有入库器生成可追溯记录", async () => {
		const parentDir = await mkdtemp(join(tmpdir(), "siming-export-test-"));
		tempDirs.push(parentDir);
		const source = join(parentDir, "示例主群.json");
		const record = { sender: "示例主持", timestamp: "2026-12-10T00:00:00Z", text: "第一回合开始" };
		const content = JSON.stringify({ groupId: "100000099", groupName: "示例主群", messages: [record] });
		await writeFile(source, content);
		electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] });
		registerWenyouIpc({} as PiBackend);
		const handlers = electronMocks.registerInvokeHandlers.mock.lastCall![1] as Pick<
			PiApi, "wenyouPickChatExport" | "wenyouCreateWorldDir" | "wenyouStageChatExport"
		>;
		const selection = await handlers.wenyouPickChatExport();
		expect(selection?.name).toBe("示例主群.json");
		expect(selection?.preview).toContain(record.text);
		expect(selection?.messages).toEqual([expect.objectContaining({ sender: record.sender, text: record.text })]);
		expect(selection).not.toHaveProperty("path");
		const id = selection!.id;
		await expect(handlers.wenyouStageChatExport({ cwd: parentDir, id })).rejects.toThrow("重新选择");
		const { cwd } = await handlers.wenyouCreateWorldDir({ parentDir, worldTitle: "测试世界", chatExportId: id });
		const inbox = join(cwd, "00-群聊收集");
		await mkdir(inbox);
		await mkdir(join(cwd, ".wenyou"));
		await handlers.wenyouStageChatExport({ cwd, id });
		expect(await readFile(join(inbox, selection!.name), "utf8")).toBe(content);
		expect(await readFile(source, "utf8")).toBe(content);
		await expect(handlers.wenyouStageChatExport({ cwd, id })).rejects.toThrow("重新选择");
		const result = await pullQqGroupsIncremental(cwd);
		expect(result.newlyIngested).toBe(1);
		expect(result.unreportedMessages[0]).toMatchObject({ text: record.text, groupId: "100000099" });
		expect(result.unreportedMessages[0]?.sourceId).toBeTruthy();
	});
	it("batch imports two groups and rolls back the first if the second changed", async () => {
		const parentDir = await mkdtemp(join(tmpdir(), "siming-multiple-"));
		tempDirs.push(parentDir);
		const names = ["100000101.json", "100000102.json"];
		const sources = names.map((name) => join(parentDir, name));
		for (const [i, path] of sources.entries()) {
			await writeFile(path, JSON.stringify({ groupId: names[i]!.slice(0, -5), messages: [
				{ sender: "GM", timestamp: "2024-01-01 10:00:00", text: "Example ruling " + i },
			] }));
		}
		electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: sources });
		registerWenyouIpc({} as PiBackend);
		const handlers = electronMocks.registerInvokeHandlers.mock.lastCall![1] as Pick<
			PiApi, "wenyouPickChatExport" | "wenyouCreateWorldDir" | "wenyouStageChatExport"
		>;
		const picked = (await handlers.wenyouPickChatExport())!;
		expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ properties: ["openFile", "multiSelections"] }));
		expect(picked.preview).toContain(names[0]);
		expect(picked.preview).toContain(names[1]);
		const { cwd } = await handlers.wenyouCreateWorldDir({ parentDir, worldTitle: "Batch", chatExportId: picked.id });
		const inbox = join(cwd, "00-群聊收集");
		await mkdir(inbox);
		await writeFile(sources[1]!, (await readFile(sources[1]!, "utf8")) + "\n");
		await expect(handlers.wenyouStageChatExport({ cwd, id: picked.id })).rejects.toThrow("预览后发生变化");
		await expect(readFile(join(inbox, names[0]!), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		const retry = (await handlers.wenyouPickChatExport())!;
		const second = await handlers.wenyouCreateWorldDir({ parentDir, worldTitle: "Batch retry", chatExportId: retry.id });
		await mkdir(join(second.cwd, "00-群聊收集"));
		await handlers.wenyouStageChatExport({ cwd: second.cwd, id: retry.id });
		const result = await pullQqGroupsIncremental(second.cwd);
		expect(result.newlyIngested).toBe(2);
		expect(result.unreportedMessages.map((msg) => msg.groupId)).toEqual(["100000101", "100000102"]);
	});

	it("拖放和选取共用校验，预览只取已成功解析的聊天片段", async () => {
		const parentDir = await mkdtemp(join(tmpdir(), "siming-export-drop-"));
		tempDirs.push(parentDir);
		const files = [join(parentDir, "主群.txt"), join(parentDir, "内阁.jsonl")];
		await writeFile(files[0]!, "主持 2026-06-16 10:30:00\n第一行\n第二行");
		await writeFile(files[1]!, 'bad line\n{"sender":"甲","text":"发言"}');
		registerWenyouIpc({} as PiBackend);
		const { wenyouPickChatExport: pick } = electronMocks.registerInvokeHandlers.mock.lastCall![1] as Pick<
			PiApi, "wenyouPickChatExport"
		>;
		const sample = await pick({ files });
		expect(electronMocks.showOpenDialog).not.toHaveBeenCalled();
		expect(sample?.name).toBe("2 个聊天记录文件");
		expect(sample?.totalCount).toBe(2);
		expect(sample?.messages).toEqual([
			expect.objectContaining({ sender: "主持", text: "第一行\n第二行" }),
			expect.objectContaining({ sender: "甲", text: "发言" }),
		]);
		await expect(pick({ files: [join(parentDir, "key_map.json")] })).rejects.toThrow("聊天记录文件");
		await expect(pick({ files: ["relative.txt"] })).rejects.toThrow("本机聊天记录");
		const large = join(parentDir, "主群.json");
		const messages = Array.from({ length: 312 }, (_, i) => ({ sender: "主持", text: `第 ${i} 条记录` }));
		await writeFile(large, JSON.stringify({ messages }));
		const complete = await pick({ files: [large] });
		expect(complete?.messages).toHaveLength(4);
		expect(complete?.totalCount).toBe(312);
		await writeFile(large, JSON.stringify({ messages, padding: " ".repeat(512 * 1024) }));
		const partial = await pick({ files: [...files, large] });
		expect(partial?.totalCount).toBeUndefined();
		expect(partial?.messages).toHaveLength(4);
	});

	it("拒绝预览后变化的文件和超出上限的导出，不把它们放入世界", async () => {
		const parentDir = await mkdtemp(join(tmpdir(), "siming-export-changed-"));
		tempDirs.push(parentDir);
		const source = join(parentDir, "示例主群.txt");
		await writeFile(source, "示例消息");
		electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] });
		registerWenyouIpc({} as PiBackend);
		const handlers = electronMocks.registerInvokeHandlers.mock.lastCall![1] as Pick<
			PiApi, "wenyouPickChatExport" | "wenyouCreateWorldDir" | "wenyouStageChatExport"
		>;
		const id = (await handlers.wenyouPickChatExport())!.id;
		const { cwd } = await handlers.wenyouCreateWorldDir({ parentDir, worldTitle: "测试世界", chatExportId: id });
		const inbox = join(cwd, "00-群聊收集");
		await mkdir(inbox);
		await writeFile(source, "发生变化的示例消息");
		await expect(handlers.wenyouStageChatExport({ cwd, id })).rejects.toThrow("预览后发生变化");
		await expect(readFile(join(inbox, "示例主群.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		await truncate(source, 64 * 1024 * 1024 + 1);
		await expect(handlers.wenyouPickChatExport()).rejects.toThrow("64 MB");
	});
});

describe("main/ipc/wenyou sanitizeDocxFileName", () => {
	it("清洗 Windows/macOS 非法路径字符、控制字符、尾随点空格与保留设备名", () => {
		expect(sanitizeDocxFileName("001-河西/北周: 停战协议?.docx")).toBe("001-河西-北周-停战协议.docx");
		expect(sanitizeDocxFileName('002-多行\r\n标题*<>|"...  ')).toBe("002-多行-标题.docx");
		expect(sanitizeDocxFileName("CON.docx")).toBe("CON-doc.docx");
		expect(sanitizeDocxFileName("   /:*?   ", "fallback.docx")).toBe("fallback.docx");
		expect(sanitizeDocxFileName(undefined, "003-默认国策.docx")).toBe("003-默认国策.docx");
	});
});

describe("main/ipc/wenyou trashMapAssetDialogInWorkspace", () => {
	async function makeWorkspace(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "siming-trash-map-"));
		tempDirs.push(dir);
		await mkdir(join(dir, "05-沙盘与图集"), { recursive: true });
		await mkdir(join(dir, "private"), { recursive: true });
		await writeFile(join(dir, "05-沙盘与图集", "world.png"), Buffer.from("png"));
		await writeFile(join(dir, "05-沙盘与图集", "active-sandbox.json"), "{}", "utf8");
		await writeFile(join(dir, "private", "secret.png"), Buffer.from("secret"));
		await writeFile(join(dir, "05-沙盘与图集", "notes.txt"), "note", "utf8");
		return dir;
	}

	it("确认后调用 shell.trashItem 移入回收站并广播 workspace_changed；取消时不删文件", async () => {
		const cwd = await makeWorkspace();
		electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
		const cancelled = await trashMapAssetDialogInWorkspace({
			cwd,
			relPath: "05-沙盘与图集/world.png",
		});
		expect(cancelled).toEqual({ trashed: false, relPath: "05-沙盘与图集/world.png" });
		expect(electronMocks.trashItem).not.toHaveBeenCalled();

		electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
		const confirmed = await trashMapAssetDialogInWorkspace({
			cwd,
			relPath: "05-沙盘与图集/world.png",
		});
		expect(confirmed).toEqual({ trashed: true, relPath: "05-沙盘与图集/world.png" });
		expect(electronMocks.trashItem).toHaveBeenCalledTimes(1);
		expect(electronMocks.sendToRenderer).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ kind: "workspace_changed", cwd, reason: "map_file_trashed" }),
		);
	});

	it("拦截私有目录、路径穿越与非地图扩展名，并仅对 active-sandbox.json 允许静默移入回收站", async () => {
		const cwd = await makeWorkspace();
		await expect(
			trashMapAssetDialogInWorkspace({ cwd, relPath: "private/secret.png" }),
		).rejects.toThrow(/私有目录/);
		await expect(
			trashMapAssetDialogInWorkspace({ cwd, relPath: "../outside.png" }),
		).rejects.toThrow(/私有目录/);
		await expect(
			trashMapAssetDialogInWorkspace({ cwd, relPath: "05-沙盘与图集/notes.txt" }),
		).rejects.toThrow(/扩展名/);

		const silentRes = await trashMapAssetDialogInWorkspace({
			cwd,
			relPath: "05-沙盘与图集/active-sandbox.json",
			silent: true,
		});
		expect(silentRes).toEqual({ trashed: true, relPath: "05-沙盘与图集/active-sandbox.json" });
		expect(electronMocks.showMessageBox).not.toHaveBeenCalled();
		expect(electronMocks.trashItem).toHaveBeenCalledTimes(1);
	});
});
