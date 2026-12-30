#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNpmCommand, sanitizeTextForLog, validateVersion } from "./build-installer.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(MODULE_PATH), "../..");

const SEMVER_NUMERIC_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const VALID_BUMPS = new Set(["patch", "minor", "major"]);

export const CORE_VERSION_FILES = Object.freeze([
	"package.json",
	"packages/shared/package.json",
	"packages/backend/package.json",
	"packages/desktop/package.json",
	"package-lock.json",
	"packages/desktop/electron-builder.wenyou.yml",
]);

export const DOC_VERSION_FILES = Object.freeze([
	"README.md",
	"README.zh.md",
	"DIRECTORY_INDEX.md",
	".github/ISSUE_TEMPLATE/bug_report.yml",
]);

export function computeNextVersion(currentVersion, bump) {
	const match = SEMVER_NUMERIC_RE.exec(String(currentVersion ?? "").trim());
	if (!match) {
		throw new Error(`Invalid current version "${String(currentVersion)}": expected X.Y.Z`);
	}
	if (!VALID_BUMPS.has(bump)) {
		throw new Error(`Invalid --bump value "${String(bump)}": expected patch, minor, or major`);
	}
	const major = Number.parseInt(match[1], 10);
	const minor = Number.parseInt(match[2], 10);
	const patch = Number.parseInt(match[3], 10);
	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

export function compareSemver(a, b) {
	const ma = SEMVER_NUMERIC_RE.exec(String(a ?? "").trim());
	const mb = SEMVER_NUMERIC_RE.exec(String(b ?? "").trim());
	if (!ma || !mb) {
		throw new Error(`Cannot compare non-numeric versions "${a}" and "${b}"`);
	}
	for (let i = 1; i <= 3; i += 1) {
		const diff = Number.parseInt(ma[i], 10) - Number.parseInt(mb[i], 10);
		if (diff !== 0) return diff;
	}
	return 0;
}

export function parseReleaseArgs(argv) {
	const parsed = {
		version: null,
		bump: null,
		allowSameVersion: false,
		bumpOnly: false,
		dryRun: false,
		push: true,
		tag: true,
		packageLocal: true,
		syncShortcut: process.platform === "win32",
		shortcutExplicit: false,
		skipTests: false,
		skipGates: false,
		fullTests: false,
		remote: "origin",
		platform: null,
		arch: null,
		message: null,
		repoRoot: DEFAULT_REPO_ROOT,
		help: false,
	};

	const readFlagValue = (flag, nextValue) => {
		if (nextValue === undefined || nextValue === "" || nextValue.startsWith("-")) {
			throw new Error(`Missing value for ${flag}`);
		}
		return nextValue;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
		} else if (arg === "--version" || arg === "-v") {
			parsed.version = validateVersion(readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--version=")) {
			parsed.version = validateVersion(arg.slice("--version=".length));
		} else if (arg === "--bump") {
			const val = readFlagValue(arg, argv[++i]).toLowerCase();
			if (!VALID_BUMPS.has(val)) {
				throw new Error(`Invalid --bump value "${val}": expected patch, minor, or major`);
			}
			parsed.bump = val;
		} else if (arg.startsWith("--bump=")) {
			const val = arg.slice("--bump=".length).toLowerCase();
			if (!VALID_BUMPS.has(val)) {
				throw new Error(`Invalid --bump value "${val}": expected patch, minor, or major`);
			}
			parsed.bump = val;
		} else if (arg === "--allow-same-version") {
			parsed.allowSameVersion = true;
		} else if (arg === "--bump-only") {
			parsed.bumpOnly = true;
		} else if (arg === "--dry-run") {
			parsed.dryRun = true;
		} else if (arg === "--no-push") {
			parsed.push = false;
			parsed.tag = false;
		} else if (arg === "--no-tag") {
			parsed.tag = false;
		} else if (arg === "--no-package") {
			parsed.packageLocal = false;
		} else if (arg === "--sync-shortcut") {
			parsed.syncShortcut = true;
			parsed.shortcutExplicit = true;
		} else if (arg === "--no-shortcut") {
			parsed.syncShortcut = false;
			parsed.shortcutExplicit = true;
		} else if (arg === "--skip-tests") {
			parsed.skipTests = true;
		} else if (arg === "--full-tests") {
			parsed.fullTests = true;
		} else if (arg === "--skip-gates") {
			parsed.skipGates = true;
		} else if (arg === "--remote") {
			parsed.remote = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--remote=")) {
			parsed.remote = arg.slice("--remote=".length);
		} else if (arg === "--platform") {
			parsed.platform = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--platform=")) {
			parsed.platform = arg.slice("--platform=".length);
		} else if (arg === "--arch") {
			parsed.arch = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--arch=")) {
			parsed.arch = arg.slice("--arch=".length);
		} else if (arg === "--message" || arg === "-m") {
			parsed.message = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--message=")) {
			parsed.message = arg.slice("--message=".length);
		} else if (arg === "--repo-root") {
			parsed.repoRoot = resolve(readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--repo-root=")) {
			parsed.repoRoot = resolve(arg.slice("--repo-root=".length));
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (parsed.version && parsed.bump) {
		throw new Error("Cannot combine --version and --bump; specify only one");
	}
	if (!parsed.version && !parsed.bump) {
		parsed.bump = "patch";
	}
	if (parsed.bumpOnly) {
		parsed.push = false;
		parsed.tag = false;
		parsed.packageLocal = false;
		parsed.syncShortcut = false;
	}
	if (!parsed.packageLocal && !parsed.shortcutExplicit) {
		parsed.syncShortcut = false;
	}
	return parsed;
}

export function printHelp() {
	console.log(`Usage: node scripts/wenyou-release/release-wenyou.mjs [options]

Automated Siming (司命) release pipeline:
  1) Sync version across workspace manifests, package-lock.json, electron-builder.wenyou.yml & docs
  2) Run safety/quality gates (check:paths, repo:guard, typecheck, release & workspace tests)
  3) Build & verify local installer/portable package (fail-closed BEFORE any Git push)
  4) Commit, push branch, and push wenyou-v<version> tag to trigger cross-platform GitHub Release
  5) Sync Windows desktop shortcut (司命.lnk) to the newly built Siming.exe
  (After GitHub Release finishes publishing macOS + Windows assets, run: npm run website:sync)

Options:
  --bump <patch|minor|major>   Auto-increment version from packages/desktop/package.json (default: patch)
  -v, --version <X.Y.Z>        Explicit target version (mutually exclusive with --bump)
  --allow-same-version         Allow re-running with the current version without incrementing
  --bump-only                  Only update version files; skip gates, packaging, commit, push & shortcut
  --dry-run                    Print planned file edits and commands without modifying files or running actions
  --no-package                 Skip local installer build & verification
  --no-push                    Skip git commit, tag, and push (still runs gates & local package/verify)
  --no-tag                     Push branch commit without creating/pushing wenyou-v<version> tag
  --sync-shortcut / --no-shortcut  Control Windows desktop shortcut sync (default: on when packaging on win32)
  --full-tests                 Run full npm run test suite in addition to wenyou-release tests
  --skip-tests                 Skip test suites during gate step (still runs check:paths, repo:guard, typecheck)
  --skip-gates                 Skip pre-release gates (emergency use only)
  --platform <win|mac|linux>   Forward platform override to build-installer.mjs / verify-package.mjs
  --arch <x64|arm64|all>       Forward arch override to build-installer.mjs / verify-package.mjs
  --remote <name>              Git remote name (default: origin)
  -m, --message <text>         Custom git commit message (default: chore(release): release Siming v<version>)
  -h, --help                   Show this help`);
}

function detectEol(text) {
	return text.includes("\r\n") ? "\r\n" : "\n";
}

function detectJsonIndent(text) {
	const match = text.match(/^[ \t]+(?=")/m);
	return match ? match[0] : "\t";
}

async function atomicWriteText(filePath, content) {
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	try {
		await writeFile(tmpPath, content, "utf8");
		await rename(tmpPath, filePath);
	} catch (error) {
		await rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

export function updateJsonVersionText(rawText, targetVersion, isLockfile = false) {
	const eol = detectEol(rawText);
	const indent = detectJsonIndent(rawText);
	const parsed = JSON.parse(rawText);
	parsed.version = targetVersion;
	if (isLockfile && parsed.packages && typeof parsed.packages === "object") {
		for (const pkgKey of ["", "packages/shared", "packages/backend", "packages/desktop"]) {
			if (parsed.packages[pkgKey] && typeof parsed.packages[pkgKey] === "object") {
				parsed.packages[pkgKey].version = targetVersion;
			}
		}
	}
	const serialized = `${JSON.stringify(parsed, null, indent)}\n`;
	return eol === "\r\n" ? serialized.replace(/\n/g, "\r\n") : serialized;
}

export function updateElectronBuilderConfigText(rawText, targetVersion) {
	let next = rawText;
	const versionRe = /^(\s*version:\s*)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(\s*)$/m;
	if (!versionRe.test(next)) {
		throw new Error("electron-builder.wenyou.yml is missing extraMetadata.version line");
	}
	next = next.replace(versionRe, `$1${targetVersion}$2`);

	const outputRe =
		/^(\s*output:\s*\.\.\/\.\.\/dist\/siming-)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(-win-x64\/raw\s*)$/m;
	if (!outputRe.test(next)) {
		throw new Error(
			"electron-builder.wenyou.yml is missing directories.output dist/siming-<ver>-win-x64/raw line",
		);
	}
	next = next.replace(outputRe, `$1${targetVersion}$2`);
	return next;
}

export function updateDocVersionText(relPath, rawText, targetVersion) {
	if (relPath === "README.md" || relPath === "README.zh.md") {
		return rawText
			.replace(/badge\/version-v\d+\.\d+\.\d+-C83E37/g, `badge/version-v${targetVersion}-C83E37`)
			.replace(/alt="Version v\d+\.\d+\.\d+"/g, `alt="Version v${targetVersion}"`);
	}
	if (relPath === "DIRECTORY_INDEX.md") {
		return rawText.replace(/(>\s*目标版本：\*\*`v)\d+\.\d+\.\d+(`\*\*)/, `$1${targetVersion}$2`);
	}
	if (relPath === ".github/ISSUE_TEMPLATE/bug_report.yml") {
		return rawText.replace(
			/(description:\s*e\.g\.\s*)\d+\.\d+\.\d+(\s*—\s*shown in 司命 \(Siming\))/,
			`$1${targetVersion}$2`,
		);
	}
	return rawText;
}

export async function readCurrentVersion(repoRoot = DEFAULT_REPO_ROOT) {
	const desktopPkgPath = join(repoRoot, "packages", "desktop", "package.json");
	const raw = JSON.parse(await readFile(desktopPkgPath, "utf8"));
	return validateVersion(raw.version);
}

/**
 * Atomically synchronize version across all workspace manifests, package-lock.json,
 * electron-builder.wenyou.yml, and versioned repository docs.
 */
export async function syncRepoVersions(repoRoot, targetVersion, options = {}) {
	validateVersion(targetVersion);
	const dryRun = options.dryRun === true;
	const updatedFiles = [];

	for (const relPath of CORE_VERSION_FILES) {
		const absPath = join(repoRoot, relPath);
		if (!existsSync(absPath)) {
			throw new Error(`Required version file missing: ${relPath}`);
		}
		const before = await readFile(absPath, "utf8");
		let after;
		if (relPath.endsWith(".json")) {
			after = updateJsonVersionText(before, targetVersion, relPath === "package-lock.json");
		} else {
			after = updateElectronBuilderConfigText(before, targetVersion);
		}
		if (after !== before) {
			if (!dryRun) {
				await atomicWriteText(absPath, after);
			}
			updatedFiles.push(relPath);
		}
	}

	for (const relPath of DOC_VERSION_FILES) {
		const absPath = join(repoRoot, relPath);
		if (!existsSync(absPath)) continue;
		const before = await readFile(absPath, "utf8");
		const after = updateDocVersionText(relPath, before, targetVersion);
		if (after !== before) {
			if (!dryRun) {
				await atomicWriteText(absPath, after);
			}
			updatedFiles.push(relPath);
		}
	}

	return { targetVersion, dryRun, updatedFiles };
}

function defaultRunCommand(command, args, options = {}) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
			shell: options.shell === true,
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		if (options.capture) {
			child.stdout?.on("data", (chunk) => {
				stdout += chunk.toString("utf8");
			});
			child.stderr?.on("data", (chunk) => {
				stderr += chunk.toString("utf8");
			});
		}
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolvePromise({ code: 0, stdout, stderr });
				return;
			}
			const detail = sanitizeTextForLog((stderr || stdout).trim().slice(0, 600));
			reject(
				new Error(
					`Command failed (exit ${code ?? "null"}): ${command} ${args.join(" ")}${detail ? `\n${detail}` : ""}`,
				),
			);
		});
	});
}

export function buildReleasePlan(options, currentVersion, targetVersion) {
	const npmStep = (id, npmArgs) => ({ id, ...resolveNpmCommand(npmArgs) });
	const nodeBin = process.execPath;
	const tagName = `wenyou-v${targetVersion}`;
	const commitMessage = options.message?.trim() || `chore(release): release Siming v${targetVersion}`;
	const steps = [];

	if (options.push) {
		steps.push({
			id: "git:preflight",
			command: "git",
			args: ["rev-parse", "--abbrev-ref", "HEAD"],
			capture: true,
		});
		if (options.tag) {
			steps.push({ id: "git:check-tag", command: "git", args: ["tag", "-l", tagName], capture: true });
		}
	}

	if (!options.skipGates && !options.bumpOnly) {
		steps.push(npmStep("gate:paths", ["run", "check:paths"]));
		steps.push(npmStep("gate:repo", ["run", "repo:guard"]));
		steps.push(npmStep("gate:typecheck", ["run", "typecheck"]));
		if (!options.skipTests) {
			steps.push({
				id: "gate:release-tests",
				command: nodeBin,
				args: [
					"--test",
					"scripts/wenyou-release/build-installer.test.mjs",
					"scripts/wenyou-release/verify-package.test.mjs",
					"scripts/wenyou-release/scan-repo-paths.test.mjs",
					"scripts/wenyou-release/configure-github-repo.test.mjs",
					"scripts/wenyou-release/generate-wenyou-icons.test.mjs",
					"scripts/wenyou-release/stage-release-assets.test.mjs",
					"scripts/wenyou-release/sync-shortcut.test.mjs",
					"scripts/wenyou-release/sync-website.test.mjs",
					"scripts/wenyou-release/release-wenyou.test.mjs",
				],
			});
			if (options.fullTests) {
				steps.push(npmStep("gate:full-tests", ["run", "test"]));
			}
		}
	}

	if (options.packageLocal) {
		const buildArgs = ["scripts/wenyou-release/build-installer.mjs", "--version", targetVersion];
		const verifyArgs = [
			"scripts/wenyou-release/verify-package.mjs",
			"--version",
			targetVersion,
			"--extract-check",
		];
		if (options.platform) {
			buildArgs.push("--platform", options.platform);
			verifyArgs.push("--platform", options.platform);
		}
		if (options.arch) {
			buildArgs.push("--arch", options.arch);
			verifyArgs.push("--arch", options.arch);
		}
		steps.push({ id: "package:build", command: nodeBin, args: buildArgs });
		steps.push({ id: "package:verify", command: nodeBin, args: verifyArgs });
	}

	if (options.push) {
		steps.push({ id: "git:stage", command: "git", args: ["add", "-A"] });
		steps.push({ id: "git:commit", command: "git", args: ["commit", "-m", commitMessage] });
		steps.push({ id: "git:push-branch", command: "git", args: ["push", options.remote, "<branch>"] });
		if (options.tag) {
			steps.push({
				id: "git:tag",
				command: "git",
				args: ["tag", "-a", tagName, "-m", `Siming v${targetVersion}`],
			});
			steps.push({ id: "git:push-tag", command: "git", args: ["push", options.remote, tagName] });
		}
	}

	if (options.syncShortcut) {
		steps.push({
			id: "windows:sync-shortcut",
			command: nodeBin,
			args: ["scripts/wenyou-release/sync-shortcut.mjs", "--version", targetVersion],
		});
	}

	return {
		currentVersion,
		targetVersion,
		tagName,
		commitMessage,
		steps,
	};
}

export async function runWenyouRelease(options, deps = {}) {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const runCommand = deps.runCommand ?? defaultRunCommand;
	const currentVersion = await readCurrentVersion(repoRoot);
	const targetVersion = options.version ?? computeNextVersion(currentVersion, options.bump ?? "patch");

	if (!options.allowSameVersion && compareSemver(targetVersion, currentVersion) <= 0) {
		throw new Error(
			`Target version ${targetVersion} must be greater than current version ${currentVersion} (pass --allow-same-version to override)`,
		);
	}

	const plan = buildReleasePlan(options, currentVersion, targetVersion);

	if (options.dryRun) {
		const syncResult = await syncRepoVersions(repoRoot, targetVersion, { dryRun: true });
		return {
			ok: true,
			dryRun: true,
			currentVersion,
			targetVersion,
			tagName: plan.tagName,
			commitMessage: plan.commitMessage,
			updatedFiles: syncResult.updatedFiles,
			plannedSteps: plan.steps.map((s) => ({
				id: s.id,
				command: sanitizeTextForLog(`${s.command} ${s.args.join(" ")}`),
			})),
		};
	}

	const executedSteps = [];
	let activeBranch = null;

	// Fail fast on detached HEAD or existing tag before modifying files or running heavy builds.
	for (const step of plan.steps) {
		if (step.id === "git:preflight") {
			const res = await runCommand(step.command, step.args, { cwd: repoRoot, capture: true });
			const branch = res.stdout.trim();
			if (!branch || branch === "HEAD") {
				throw new Error("Refusing to release from detached HEAD; checkout a branch (e.g. main) first");
			}
			activeBranch = branch;
			executedSteps.push(step.id);
		} else if (step.id === "git:check-tag") {
			const res = await runCommand(step.command, step.args, { cwd: repoRoot, capture: true });
			if (res.stdout.trim() === plan.tagName) {
				throw new Error(`Git tag "${plan.tagName}" already exists locally; aborting to prevent overwrite`);
			}
			executedSteps.push(step.id);
		}
	}

	const syncResult = await syncRepoVersions(repoRoot, targetVersion, { dryRun: false });

	for (const step of plan.steps) {
		if (step.id === "git:preflight" || step.id === "git:check-tag") {
			continue;
		}
		if (step.id === "git:commit") {
			const statusRes = await runCommand("git", ["status", "--porcelain"], { cwd: repoRoot, capture: true });
			if (!statusRes.stdout.trim()) {
				executedSteps.push("git:commit(skipped-clean)");
				continue;
			}
		}
		const resolvedArgs = step.args.map((a) => (a === "<branch>" ? (activeBranch ?? "main") : a));
		await runCommand(step.command, resolvedArgs, {
			cwd: repoRoot,
			shell: step.shell === true,
			capture: step.capture === true,
		});
		executedSteps.push(step.id);
	}

	return {
		ok: true,
		dryRun: false,
		currentVersion,
		targetVersion,
		tagName: options.tag && options.push ? plan.tagName : null,
		branch: activeBranch,
		updatedFiles: syncResult.updatedFiles,
		executedSteps,
	};
}

async function main() {
	const options = parseReleaseArgs(process.argv.slice(2));
	if (options.help) {
		printHelp();
		return;
	}
	const result = await runWenyouRelease(options);
	console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
	main().catch((error) => {
		console.error(sanitizeTextForLog(error instanceof Error ? error.message : String(error)));
		process.exitCode = 1;
	});
}
