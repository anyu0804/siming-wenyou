import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PolicyArtifact } from "@percho/shared";
import { invalidateArtifact, nextPolicySerialNumber } from "./artifact-store";
import { atomicWriteArtifact, createQqDocumentRedactor, slugSafe } from "./artifact-write";
import { buildPolicyDocx } from "./docx-builder";
import { evidenceSnapshot } from "./evidence-store";
import type { WenyouService } from "./service";
import { assertRealTargetInsideWorkspace, parseMarkdownWithFrontmatter } from "./vault-paths";

const SERIAL_NO_RE = /^[A-Za-z0-9_-]{1,24}$/;

type PolicyInput = Parameters<WenyouService["writePolicyDocx"]>[0];

export async function preparePolicy(input: PolicyInput) {
	const prose = [input.title, input.content, input.actor, input.turnLabel, input.author].join(" ");
	const redact = createQqDocumentRedactor(
		/[0-9]{5}/.test(prose) ? (await evidenceSnapshot(input.cwd)).records : [],
	);
	const trimmedTitle = redact(input.title.trim());

	if (!trimmedTitle) return null;

	if (input.serialNo !== undefined && input.serialNo.trim() !== "") {
		const trimmedSerial = input.serialNo.trim();
		if (!SERIAL_NO_RE.test(trimmedSerial)) {
			throw new Error(
				`非法国策编号 serialNo：${input.serialNo}（仅允许 1-24 位字母、数字、下划线或短横线，禁止路径穿越字符）`,
			);
		}
	}

	return { trimmedTitle, redact };
}

export async function writePolicyLocked(
	input: PolicyInput,
	{ trimmedTitle, redact }: NonNullable<Awaited<ReturnType<typeof preparePolicy>>>,
): Promise<{ ok: true; artifact: PolicyArtifact } | { ok: false; error: string }> {
	const dir = join(input.cwd, "03-国策与文书");
	await mkdir(dir, { recursive: true });
	const nextNum = await nextPolicySerialNumber(dir);
	const serialNo = input.serialNo?.trim() || String(nextNum).padStart(3, "0");
	if (!SERIAL_NO_RE.test(serialNo)) {
		throw new Error(`非法国策编号 serialNo：${serialNo}`);
	}
	const stem = `${serialNo}-${slugSafe(trimmedTitle)}`;
	const mdRel = `03-国策与文书/${stem}.md`;
	const docxRel = `03-国策与文书/${stem}.docx`;
	const [mdChecked, docxChecked] = await Promise.all([
		assertRealTargetInsideWorkspace(input.cwd, mdRel),
		assertRealTargetInsideWorkspace(input.cwd, docxRel),
	]);
	if (
		!mdChecked.realRelPath.startsWith("03-国策与文书/") ||
		!docxChecked.realRelPath.startsWith("03-国策与文书/")
	) {
		throw new Error("国策输出路径越界或落入受限目录，已拒绝写入");
	}
	const createdAt = new Date().toISOString();
	const trimmedActor = input.actor ? redact(input.actor.trim()) : undefined;
	const trimmedTurnLabel = input.turnLabel ? redact(input.turnLabel.trim()) : undefined;

	const fmLines = [
		"---",
		`id: ${stem}`,
		`serialNo: "${serialNo}"`,
		`title: ${JSON.stringify(trimmedTitle)}`,
		...(trimmedActor ? [`actor: ${JSON.stringify(trimmedActor)}`] : []),
		...(trimmedTurnLabel ? [`turnLabel: ${JSON.stringify(trimmedTurnLabel)}`] : []),
		`createdAt: ${JSON.stringify(createdAt)}`,
		"---",
	];
	const cleanBody = redact(parseMarkdownWithFrontmatter(input.content).body.trim());
	const subtitleParts = [trimmedActor, trimmedTurnLabel].filter(Boolean);

	let docxBuf: Buffer;
	try {
		docxBuf = buildPolicyDocx({
			title: trimmedTitle,
			bodyMarkdown: cleanBody,
			subtitle: subtitleParts.length ? subtitleParts.join(" · ") : undefined,
			createdAt,
			author: input.author ? redact(input.author) : undefined,
		});
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}

	let prevMdBuf: Buffer | null = null;
	if (existsSync(mdChecked.absPath)) {
		try {
			prevMdBuf = await readFile(mdChecked.absPath);
		} catch {
			prevMdBuf = null;
		}
	}

	try {
		await atomicWriteArtifact(mdChecked.absPath, `${fmLines.join("\n")}\n\n${cleanBody}\n`);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}

	try {
		await atomicWriteArtifact(docxChecked.absPath, docxBuf);
	} catch (err) {
		if (prevMdBuf !== null) {
			await atomicWriteArtifact(mdChecked.absPath, prevMdBuf).catch(() => undefined);
		} else {
			await rm(mdChecked.absPath, { force: true }).catch(() => undefined);
			invalidateArtifact(mdChecked.absPath);
		}
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}

	const artifact: PolicyArtifact = {
		id: stem,
		serialNo,
		title: trimmedTitle,
		...(trimmedActor ? { actor: trimmedActor } : {}),
		...(trimmedTurnLabel ? { turnLabel: trimmedTurnLabel } : {}),
		createdAt,
		markdownPath: mdRel,
		docxPath: docxRel,
		excerpt: cleanBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 140),
		content: cleanBody,
	};

	return { ok: true, artifact };
}
