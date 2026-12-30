import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { isDocument, readDocument } from "../documents/read";
import { invalidateArtifact, readMarkdown } from "./artifact-store";
import { createQqDocumentRedactor } from "./artifact-write";
import { evidenceSnapshot } from "./evidence-store";
import {
	assertRealTargetInsideWorkspace,
	isPrivateVaultPath,
	isRawChatPath,
	normalizeVaultPath,
	resolveRealPathInsideWorkspace,
} from "./vault-paths";

export async function createCanonDocument(cwd: string, relPath: string, content: string): Promise<string> {
	const allowed = /^(?:01-设定与国力实册|04-编年史与条约)\/.+\.md$/i;
	const normalized = normalizeVaultPath(relPath);
	if (!allowed.test(normalized) || isPrivateVaultPath(normalized))
		throw new Error("请选择设定或编年史目录中的 Markdown 文件。");
	const redact = createQqDocumentRedactor(
		/[0-9]{5}/.test(content + normalized) ? (await evidenceSnapshot(cwd)).records : [],
	);
	const output = redact(normalized).replaceAll("〔QQ号已隐藏〕", "匿名");
	const target = await assertRealTargetInsideWorkspace(cwd, output);
	if (!allowed.test(target.realRelPath) || isPrivateVaultPath(target.realRelPath))
		throw new Error("档案路径越界。");
	await mkdir(dirname(target.absPath), { recursive: true });
	await writeFile(target.absPath, redact(content), { encoding: "utf8", flag: "wx" });
	invalidateArtifact(target.absPath);

	return target.realRelPath;
}

export async function readCanonDoc(
	cwd: string,
	relPath: string,
): Promise<{ relPath: string; content: string }> {
	const normalized = normalizeVaultPath(relPath);
	if (!normalized || normalized.split("/").includes("..")) {
		throw new Error(`非法文档路径：${relPath}`);
	}
	if (isRawChatPath(normalized)) {
		throw new Error("当前接口禁止读取 00-群聊收集/ 原始群聊目录");
	}
	if (isPrivateVaultPath(normalized)) {
		throw new Error("当前接口禁止读取 private/ 或 .wenyou/ 目录");
	}
	const realTarget = await resolveRealPathInsideWorkspace(cwd, normalized);
	const realRoot = await realpath(resolve(cwd));
	const realRel = normalizeVaultPath(relative(realRoot, realTarget));
	if (isRawChatPath(realRel)) {
		throw new Error("符号链接目标落入 00-群聊收集/，已拒绝读取");
	}
	if (isPrivateVaultPath(realRel)) {
		throw new Error("符号链接目标落入受限目录，已拒绝读取");
	}
	const targetStat = await stat(realTarget);
	if (!targetStat.isFile()) {
		throw new Error(`目标不是常规文件：${normalized}`);
	}
	if (isDocument(realTarget)) return { relPath: normalized, content: await readDocument(realTarget) };
	const { body } = await readMarkdown(realTarget);
	return {
		relPath: normalized,
		content: body,
	};
}
