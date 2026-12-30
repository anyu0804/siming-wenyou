import { describe, expect, it } from "vitest";
import { classifyMarkdownLink, isAbsoluteMarkdownFileTarget, isLocalMarkdownCwd } from "./markdown-link";

describe("classifyMarkdownLink", () => {
	it("会话相对文件、POSIX/Windows 绝对路径与本机文件 URL 交给文件桥", () => {
		for (const target of [
			".local/docs/html/tenant-isolation-architecture.html",
			"../notes/a%20b.html",
			"/Users/me/project/report.html",
			"~/notes/a.md",
			"~\\notes\\a.md",
			"file:///Users/me/a%20b.html",
			"file:///D:/vault/doc.md",
			"D:/vault/doc.md",
			"C:\\tools\\readme.md",
			"file://localhost/D:/vault/doc.md",
		]) {
			expect(classifyMarkdownLink(target)).toEqual({ kind: "file", target });
		}
	});
	it("网页链接在系统浏览器打开，页内锚点保留原生行为", () => {
		expect(classifyMarkdownLink("https://example.com/docs")).toEqual({
			kind: "external",
			url: "https://example.com/docs",
		});
		expect(classifyMarkdownLink("#section")).toEqual({ kind: "anchor" });
	});
	it("拒绝协议相对地址和不受支持的协议", () => {
		for (const url of ["//example.com", "javascript:alert(1)", "mailto:a@b.com", "data:text/html,x", ""]) {
			expect(classifyMarkdownLink(url)).toEqual({ kind: "unsupported" });
		}
	});
	it.each([
		"\\\\fileserver\\share\\doc.md",
		"//fileserver/share/doc.md",
		"/\\fileserver/share/doc.md",
		"%5C%5Cfileserver%5Cshare%5Cdoc.md",
		"file://fileserver/share/doc.md",
		"FILE://localhost.example/share/doc.md",
		"file:////fileserver/share/doc.md",
		"file://localhost//fileserver/share/doc.md",
		"file:///%5Cfileserver/share/doc.md",
	])("拒绝远程文件目标 %s", (target) => {
		expect(classifyMarkdownLink(target)).toEqual({ kind: "unsupported" });
	});
	it("工作目录只接受本地绝对路径", () => {
		for (const cwd of ["/workspace", "D:/vault", "D:\\vault"]) expect(isLocalMarkdownCwd(cwd)).toBe(true);
		for (const cwd of ["", "docs", "~", "file:///D:/vault", "//host/docs", "\\\\host\\docs"]) {
			expect(isLocalMarkdownCwd(cwd)).toBe(false);
		}
	});
	it("准确区分绝对本地目标与相对或远程路径", () => {
		for (const abs of [
			"D:/vault/doc.md",
			"C:\\tools\\readme.md",
			"/etc/hosts",
			"~",
			"~/notes/a.md",
			"~\\notes\\a.md",
			"file:///D:/vault/doc.md",
		]) {
			expect(isAbsoluteMarkdownFileTarget(abs)).toBe(true);
		}
		for (const rel of ["docs/a.md", "./a.md", "../b.md", "//example.com", "\\\\host\\share", "file://host/a"]) {
			expect(isAbsoluteMarkdownFileTarget(rel)).toBe(false);
		}
	});
});
