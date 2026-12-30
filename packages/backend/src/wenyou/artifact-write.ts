import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EvidenceMessageRecord } from "@percho/shared";
import { invalidateArtifact } from "./artifact-store";

/** 出处编号保留；只清理已知账号与明确标成 QQ 的号码，避免误删人口等史实数字。 */
export function createQqDocumentRedactor(records: readonly EvidenceMessageRecord[]) {
	const numericIds = new Set(records.map((record) => record.senderId).filter(Boolean));
	const sources = new Set(records.map((record) => record.sourceId));
	const label =
		/((?:QQ\s*(?:ID|UIN|号(?:码)?|账号|帐号|群号)?|群号码?|腾讯QQ)\s*[：:=]?\s*[（(]?[\t ]*)([1-9][0-9]{4,14})(?![0-9])/gi;
	return (text: string): string =>
		text.replace(/\[([^\]\r\n]+)\]|[^[]+|\[/g, (part, source: string | undefined) => {
			if (source && sources.has(source)) return part;
			return part
				.replace(label, "$1〔已隐藏〕")
				.replace(/(?<![0-9])[1-9][0-9]{4,14}(?![0-9])/g, (number) =>
					numericIds.has(number) ? "〔QQ号已隐藏〕" : number,
				);
		});
}

export function slugSafe(raw: string): string {
	return (
		raw
			.trim()
			.replace(/[\\/:*?"<>|]+/g, "-")
			.replace(/\s+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 64) || "untitled"
	);
}

export async function atomicWriteArtifact(filePath: string, content: string | Buffer): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	try {
		await writeFile(tmp, content);
		await rename(tmp, filePath);
		invalidateArtifact(filePath);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw err;
	}
}
