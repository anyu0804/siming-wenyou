// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
	showSaveDialog: vi.fn(),
	showOpenDialog: vi.fn(),
	showMessageBox: vi.fn(),
	showItemInFolder: vi.fn(),
	trashItem: vi.fn(async () => undefined),
	sendToRenderer: vi.fn(),
}));

vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => [] },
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

import { sanitizeDocxFileName, trashMapAssetDialogInWorkspace } from "./wenyou";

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
