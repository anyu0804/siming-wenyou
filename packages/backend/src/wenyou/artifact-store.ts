import { type Dirent, existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type {
	BriefingIntelCheck,
	BriefingProgressItem,
	PolicyArtifact,
	SituationBriefing,
	WenyouCanonDocSummary,
} from "@percho/shared";
import { ParsedFileCache } from "./file-cache";
import {
	assertPathInsideWorkspace,
	isPrivateVaultPath,
	isRawChatPath,
	normalizeVaultPath,
	parseMarkdownWithFrontmatter,
} from "./vault-paths";

const MAX_MARKDOWN_FILE_BYTES = 2 * 1024 * 1024;

interface MarkdownDocument {
	readonly raw: string;
	readonly lines: readonly string[];
	readonly body: string;
	readonly data: Readonly<Record<string, unknown>>;
	readonly mtimeMs: number;
}

const markdown = new ParsedFileCache<MarkdownDocument>(1024, 64 * 1024 * 1024);
const json = new ParsedFileCache<unknown>(512, 32 * 1024 * 1024);

export function invalidateArtifact(path: string) {
	if (path.toLowerCase().endsWith(".md")) markdown.invalidate(path);
	else if (path.toLowerCase().endsWith(".json")) json.invalidate(path);
}

export function readArtifactJson(path: string): Promise<unknown> {
	return json.read(path, (raw) => JSON.parse(raw));
}

export function readMarkdown(path: string, checked = false): Promise<MarkdownDocument> {
	return markdown.read(
		path,
		(source, { mtimeMs }) => {
			const raw = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
			const { data, body } = parseMarkdownWithFrontmatter(raw);
			return { data, body, raw, lines: raw.split("\n"), mtimeMs };
		},
		checked ? { maxBytes: MAX_MARKDOWN_FILE_BYTES, realPath: true } : {},
	);
}

// Share six workers across simultaneous overview, search and lint scans. Results
// occupy the original directory positions even when reads finish out of order.
const concurrency = 6;
let active = 0;
const waiting: Array<() => void> = [];

async function mapArtifacts<I, T>(items: readonly I[], read: (item: I) => Promise<T | null>): Promise<T[]> {
	const results: (T | null)[] = Array(items.length);
	let next = 0;
	async function worker() {
		while (next < items.length) {
			const i = next++;
			if (active < concurrency) active++;
			else await new Promise<void>((resume) => waiting.push(resume));
			try {
				results[i] = await read(items[i]!);
			} catch {
				results[i] = null; // A damaged or unreadable file does not abort the scan.
			} finally {
				const resume = waiting.shift();
				if (resume) resume();
				else active--;
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker));
	return results.filter((item): item is T => item !== null);
}

export async function briefingFiles(cwd: string) {
	const dir = join(cwd, "02-局势简报与台账", "briefings");
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const briefings = await mapArtifacts(
		entries.filter((e) => e.isFile() && e.name.endsWith(".json")),
		async (entry): Promise<SituationBriefing | null> => {
			const raw = (await readArtifactJson(join(dir, entry.name))) as Partial<SituationBriefing> | null;
			if (typeof raw?.id !== "string" || typeof raw.headline !== "string") return null;
			return {
				id: raw.id,
				title: typeof raw.title === "string" ? raw.title : raw.id,
				turnLabel: typeof raw.turnLabel === "string" ? raw.turnLabel : "",
				createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
				headline: raw.headline,
				progressItems: Array.isArray(raw.progressItems) ? raw.progressItems : [],
				diplomacySummary: typeof raw.diplomacySummary === "string" ? raw.diplomacySummary : "",
				intelChecks: Array.isArray(raw.intelChecks) ? raw.intelChecks : [],
				strategicJudgment: typeof raw.strategicJudgment === "string" ? raw.strategicJudgment : "",
				coveredSourceIds: Array.isArray(raw.coveredSourceIds) ? raw.coveredSourceIds : [],
				markdownPath: typeof raw.markdownPath === "string" ? raw.markdownPath : "",
				jsonPath:
					typeof raw.jsonPath === "string" ? raw.jsonPath : `02-局势简报与台账/briefings/${entry.name}`,

				...(Array.isArray(raw.coveredRanges) ? { coveredRanges: raw.coveredRanges } : {}),
			};
		},
	);
	return briefings.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

const SKIPPED_DIRS = new Set(["private", ".wenyou", ".git", "node_modules"]);

async function walkMarkdownFiles(root: string, relDir: string): Promise<string[]> {
	const dir = join(root, relDir);
	if (!existsSync(dir)) return [];
	try {
		const dirStat = await lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
	} catch {
		return [];
	}
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink()) continue;
		const rel = `${relDir}/${entry.name}`;
		if (entry.isDirectory()) {
			if (SKIPPED_DIRS.has(entry.name.toLowerCase())) continue;
			out.push(...(await walkMarkdownFiles(root, rel)));
		} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
			if (isPrivateVaultPath(rel) || isRawChatPath(rel)) continue;
			out.push(rel);
		}
	}
	return out;
}

export async function safeMarkdownFiles(cwd: string, dir: string) {
	const root = await realpath(resolve(cwd)).catch(() => resolve(cwd));
	const files = await walkMarkdownFiles(cwd, dir);
	return mapArtifacts(files, async (rel) => {
		const target = await realpath(assertPathInsideWorkspace(cwd, rel));
		assertPathInsideWorkspace(root, target);
		const realRel = normalizeVaultPath(relative(root, target));
		if (isPrivateVaultPath(realRel) || isRawChatPath(realRel)) return null;
		const doc = await readMarkdown(target, true);
		return { ...doc, rel };
	});
}

export async function walkRelativeFiles(root: string, relPrefix = ""): Promise<string[]> {
	const dir = relPrefix ? join(root, relPrefix) : root;
	if (!existsSync(dir)) return [];
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			out.push(...(await walkRelativeFiles(root, rel)));
		} else if (entry.isFile()) {
			out.push(rel);
		}
	}
	return out;
}

export async function listBriefings(cwd: string): Promise<SituationBriefing[]> {
	const briefings: SituationBriefing[] = [];
	for (const parsed of await briefingFiles(cwd)) {
		try {
			const progressItems: BriefingProgressItem[] = Array.isArray(parsed.progressItems)
				? parsed.progressItems
						.filter((item): item is BriefingProgressItem => Boolean(item && typeof item === "object"))
						.map((item) => ({
							title: typeof item.title === "string" ? item.title : "",
							detail: typeof item.detail === "string" ? item.detail : "",
							status: item.status ?? "in_progress",
							sourceRefs: Array.isArray(item.sourceRefs)
								? item.sourceRefs.filter((r): r is string => typeof r === "string")
								: [],
						}))
				: [];
			const intelChecks: BriefingIntelCheck[] = Array.isArray(parsed.intelChecks)
				? parsed.intelChecks
						.filter((item): item is BriefingIntelCheck => Boolean(item && typeof item === "object"))
						.map((item) => ({
							claim: typeof item.claim === "string" ? item.claim : "",
							reliability: item.reliability ?? "unconfirmed_draft",
							verdict: typeof item.verdict === "string" ? item.verdict : "",
							sourceRefs: Array.isArray(item.sourceRefs)
								? item.sourceRefs.filter((r): r is string => typeof r === "string")
								: [],
						}))
				: [];
			briefings.push({
				...parsed,
				progressItems,
				intelChecks,
				coveredSourceIds: Array.isArray(parsed.coveredSourceIds)
					? parsed.coveredSourceIds.filter((r): r is string => typeof r === "string")
					: [],
				...(Array.isArray(parsed.coveredRanges)
					? {
							coveredRanges: parsed.coveredRanges
								.filter((r): r is NonNullable<SituationBriefing["coveredRanges"]>[number] =>
									Boolean(
										r &&
											typeof r === "object" &&
											typeof r.groupId === "string" &&
											typeof r.toSourceId === "string",
									),
								)
								.map((r) => ({
									groupId: r.groupId,
									fromSourceId: typeof r.fromSourceId === "string" ? r.fromSourceId : null,
									toSourceId: r.toSourceId,
									count: Number.isFinite(Number(r.count)) ? Number(r.count) : 0,
								})),
						}
					: {}),
			});
		} catch {
			// ignore malformed or unreadable briefing json
		}
	}
	return briefings;
}

export async function listPolicies(cwd: string): Promise<PolicyArtifact[]> {
	const dir = join(cwd, "03-国策与文书");
	if (!existsSync(dir)) return [];
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const policies: PolicyArtifact[] = [];
	const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".md"));
	const docs = await mapArtifacts(files, async (entry) => ({
		entry,
		doc: await readMarkdown(join(dir, entry.name)),
	}));
	for (const { entry, doc } of docs) {
		const relMd = `03-国策与文书/${entry.name}`;
		const stem = basename(entry.name, ".md");
		const docxCandidate = join(dir, `${stem}.docx`);
		const relDocx = existsSync(docxCandidate) ? `03-国策与文书/${stem}.docx` : undefined;
		const { data, body } = doc;
		const serialMatch = stem.match(/^(\d{2,4})[-_]/);
		const serialNo =
			typeof data.serialNo === "string"
				? data.serialNo
				: (serialMatch?.[1] ?? String(policies.length + 1).padStart(3, "0"));
		const headingMatch = body.match(/^#\s+(.+)$/m);
		const title =
			typeof data.title === "string"
				? data.title
				: headingMatch?.[1]?.trim() || stem.replace(/^\d{2,4}[-_]/, "");
		const excerpt = body.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 140);
		policies.push({
			id: typeof data.id === "string" ? data.id : stem,
			serialNo,
			title,
			...(typeof data.actor === "string" ? { actor: data.actor } : {}),
			...(typeof data.turnLabel === "string" ? { turnLabel: data.turnLabel } : {}),
			createdAt: typeof data.createdAt === "string" ? data.createdAt : new Date(doc.mtimeMs).toISOString(),
			markdownPath: relMd,
			...(relDocx ? { docxPath: relDocx } : {}),
			excerpt,
			content: body.trim(),
		});
	}
	return policies.sort(
		(a, b) => b.serialNo.localeCompare(a.serialNo) || b.createdAt.localeCompare(a.createdAt),
	);
}

export async function listCanonDocs(cwd: string): Promise<WenyouCanonDocSummary[]> {
	const roots: Array<{ dir: string; kind: "setting" | "chronicle" }> = [
		{ dir: "01-设定与国力实册", kind: "setting" },
		{ dir: "04-编年史与条约", kind: "chronicle" },
	];
	const docs: WenyouCanonDocSummary[] = [];
	for (const { dir, kind } of roots) {
		const files = await walkRelativeFiles(cwd, dir);
		const summaries = await mapArtifacts(
			files.filter((rel) => rel.endsWith(".md")),
			async (rel) => {
				const { data, body } = await readMarkdown(join(cwd, rel));
				const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
				const trimmedBody = body.trim();
				const excerpt = trimmedBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 80);
				return {
					relPath: rel,
					title: typeof data.title === "string" ? data.title : heading || basename(rel, ".md"),
					kind,
					...(typeof data.turn === "number" ? { turn: data.turn } : {}),
					...(typeof data.era === "string" ? { era: data.era } : {}),
					charCount: trimmedBody.length,
					...(excerpt ? { excerpt } : {}),
				};
			},
		);
		for (const doc of summaries) docs.push(doc);
	}
	return docs;
}

// File names still reserve their sequence number if the file itself is malformed.
async function nextNumber(
	dir: string,
	filePattern: RegExp,
	readNumber: (name: string) => Promise<string | undefined>,
) {
	if (!existsSync(dir)) return 1;
	const entries = await readdir(dir, { withFileTypes: true });
	const numbers = await mapArtifacts(
		entries.filter((e) => e.isFile()),
		async ({ name }) => {
			const fromName = Number.parseInt(filePattern.exec(name)?.[1] ?? "", 10);
			const recorded = await readNumber(name).catch(() => undefined);
			const fromBody = Number.parseInt(recorded ?? "", 10);
			return Math.max(Number.isFinite(fromName) ? fromName : 0, Number.isFinite(fromBody) ? fromBody : 0);
		},
	);
	return numbers.reduce((max, n) => Math.max(max, n), 0) + 1;
}

export function nextBriefingSeqNumber(dir: string) {
	return nextNumber(dir, /^briefing-(\d+)/, async (name) => {
		if (!name.endsWith(".json")) return;
		const parsed = (await readArtifactJson(join(dir, name))) as { id?: unknown };
		return typeof parsed?.id === "string" ? parsed.id.match(/^briefing-(\d+)$/)?.[1] : undefined;
	});
}

export function nextPolicySerialNumber(dir: string) {
	return nextNumber(dir, /^(\d{1,6})[-_][\s\S]*\.md$/, async (name) => {
		if (!name.endsWith(".md")) return;
		const { data } = await readMarkdown(join(dir, name));
		return typeof data.serialNo === "string" ? data.serialNo : undefined;
	});
}
