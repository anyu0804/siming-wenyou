// @vitest-environment node
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { environmentEntityKey } from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openLocalPath } from "../path-target";

// 只加载桌面端实际依赖的路径解析器，避免引入完整后端；远程输入测试绝不探测网络。
vi.mock("@percho/backend", () => import("../../../../backend/src/path-target"));
const disk = vi.hoisted(() => ({
	existsSync: vi.fn(),
	realpathSync: vi.fn(),
	statSync: vi.fn(),
}));
vi.mock("node:fs", () => disk);

const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
const cwd = resolve("workspace");
const outside = resolve("workspace-other", "note.md");
const chat = (target: string, base: string | null = cwd) =>
	openLocalPath({ target, cwd: base, source: "chat" }, shell);

beforeEach(() => {
	vi.resetAllMocks();
	disk.existsSync.mockReturnValue(true);
	disk.realpathSync.mockImplementation((path: string) => path);
	disk.statSync.mockImplementation((path: string) => ({
		isDirectory: () => path === cwd,
		isFile: () => path !== cwd,
	}));
});

describe("桌面 openPath", () => {
	it.each([
		"\\\\host\\share\\file.md",
		"//host/share/file.md",
		"(/\\host/share/file.md)",
		"%5C%5Chost%5Cshare%5Cfile.md",
		"file://host/share/file.md",
		"FILE://localhost.example/share/file.md",
		"file:////host/share/file.md",
		"file://localhost/%2Fhost/share/file.md",
	])("拒绝 %s，聊天和菜单均不访问文件系统", async (target) => {
		await expect(chat(target)).rejects.toThrow(/Remote/);
		await expect(openLocalPath({ target, cwd }, shell)).rejects.toThrow(/Remote/);
		expect(disk.existsSync).not.toHaveBeenCalled();
		expect(disk.realpathSync).not.toHaveBeenCalled();
		expect(disk.statSync).not.toHaveBeenCalled();
		expect(shell.openPath).not.toHaveBeenCalled();
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it("拒绝缺失、相对、网络共享和 SSH 工作目录，即使目标是本地绝对路径", async () => {
		const remote = environmentEntityKey({ kind: "ssh", connectionId: "a", environmentId: "b" }, "/work");
		for (const base of [null, "  ", "docs", "//host/share", "\\\\host\\share", remote]) {
			await expect(chat(join(cwd, "note.md"), base)).rejects.toThrow();
		}
		await expect(openLocalPath({ target: ".", cwd: "//host/share" }, shell)).rejects.toThrow(/Remote/);
		expect(disk.existsSync).not.toHaveBeenCalled();
		expect(disk.realpathSync).not.toHaveBeenCalled();
		expect(shell.openPath).not.toHaveBeenCalled();
	});

	it("不存在的目录（不先探测目标）、把普通文件当作目录、目标文件不存在时均拒绝", async () => {
		disk.existsSync.mockReturnValue(false);
		await expect(chat("note.md")).rejects.toThrow(/Working directory not found/);
		expect(disk.existsSync).toHaveBeenCalledExactlyOnceWith(cwd);
		disk.existsSync.mockReturnValue(true);
		await expect(chat(".", join(cwd, "file.txt"))).rejects.toThrow(/directory/);
		disk.existsSync.mockImplementation((path: string) => path === cwd);
		await expect(chat("missing.md")).rejects.toThrow(/not found/);
		expect(shell.openPath).not.toHaveBeenCalled();
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it.each([outside, "../workspace-other/note.md", "%2e%2e/workspace-other/note.md"])(
		"拒绝工作区外的 %s",
		async (target) => {
			await expect(chat(target)).rejects.toThrow(/outside/);
			expect(shell.openPath).not.toHaveBeenCalled();
			expect(shell.showItemInFolder).not.toHaveBeenCalled();
		},
	);

	it("按链接真实落点拦截越界，并对工作区内伪装为文档的脚本仅定位", async () => {
		const alias = join(cwd, "note.md");
		const script = join(cwd, "run.cmd");
		disk.realpathSync.mockImplementation((path: string) => (path === alias ? outside : path));
		await expect(chat(alias)).rejects.toThrow(/outside/);
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
		disk.realpathSync.mockImplementation((path: string) => (path === alias ? script : path));
		await chat(alias);
		expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(script);
		expect(shell.openPath).not.toHaveBeenCalled();
	});

	it("工作区本身是链接时以真实目录为界，非普通文件即使有文档后缀也拒绝", async () => {
		const root = resolve("real-workspace");
		const target = join(root, "note.md");
		disk.realpathSync.mockImplementation((path: string) => (path === cwd ? root : target));
		disk.statSync.mockImplementation((path: string) => ({
			isDirectory: () => path === root,
			isFile: () => false,
		}));
		await expect(chat("note.md")).rejects.toThrow(/Unsupported file type/);
		expect(shell.openPath).not.toHaveBeenCalled();
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it("使用真实文件系统解析当前目录和本地源码，无需写入测试文件", async () => {
		const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
		disk.existsSync.mockImplementation(fs.existsSync);
		disk.realpathSync.mockImplementation(fs.realpathSync);
		disk.statSync.mockImplementation(fs.statSync);
		const file = fileURLToPath(import.meta.url);
		const base = dirname(file);
		await chat(".", base);
		await chat(pathToFileURL(file).href.replace("file:///", "file://localhost/"), base);
		expect(shell.openPath).toHaveBeenNthCalledWith(1, fs.realpathSync(base));
		expect(shell.openPath).toHaveBeenNthCalledWith(2, fs.realpathSync(file));
		expect(disk.realpathSync).toHaveBeenCalledWith(base);
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it.each(["notes.md", "..notes.md", "report.pdf", "photo.JPG", "docs/plan.md:42"])("打开工作区内的 %s", async (target) => {
		await chat(target);
		expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(join(cwd, target.replace(":42", "")));
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "win32")("Windows 下拒绝 NTFS ADS 流后缀绕过白名单", async () => {
		const fileUrlAds = `${pathToFileURL(join(cwd, "run.bat")).href}:note.md`;
		for (const target of ["run.bat:note.md", "run.bat::$DATA", fileUrlAds]) {
			await expect(chat(target)).rejects.toThrow(/Alternate data streams/);
		}
		expect(shell.openPath).not.toHaveBeenCalled();
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});

	it.each([
		"run.bat", "run.ps1", "run.js", "run.exe", "run.mjs", "run.cjs", "run.py", "run.sh", "run.vbs",
		"run.wsf", "run.hta", "run.lnk", "run.msi", "run.scr", "run.com", "run.jar", "run.html", "run.htm",
		"run.svg", "report.pdf.EXE", "unknown.xyz", "no-extension",
	])("工作区内的 %s 仅在文件管理器定位", async (target) => {
		await chat(target);
		expect(shell.openPath).not.toHaveBeenCalled();
		expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(join(cwd, target));
	});

	it("显式用户操作、旧版文件菜单和项目菜单保留原有打开行为", async () => {
		await openLocalPath({ target: outside, cwd, source: "user" }, shell);
		await openLocalPath({ target: outside, cwd: null }, shell);
		await openLocalPath({ target: ".", cwd }, shell);
		expect(shell.openPath.mock.calls).toEqual([[outside], [outside], [cwd]]);
		expect(shell.showItemInFolder).not.toHaveBeenCalled();
	});
});
