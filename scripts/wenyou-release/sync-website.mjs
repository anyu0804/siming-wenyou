#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeTextForLog, validateVersion } from "./build-installer.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
export const DEFAULT_REPO_ROOT = resolve(dirname(MODULE_PATH), "../..");
export const DEFAULT_SITE_DIR_NAME = "anyu0804.cv";
export const SYNC_SCRIPT_NAME = "sync-release.ps1";
export const DEFAULT_GITHUB_REPO = "anyu0804/siming-wenyou";

function normalizeVersionInput(rawValue) {
	const cleaned = String(rawValue ?? "")
		.trim()
		.replace(/^wenyou-/i, "")
		.replace(/^v/i, "");
	return validateVersion(cleaned);
}

function parseNonNegativeInt(flag, rawValue) {
	const text = String(rawValue ?? "").trim();
	if (!/^\d+$/.test(text)) {
		throw new Error(`Invalid ${flag} value "${text}": expected a non-negative integer`);
	}
	return Number.parseInt(text, 10);
}

export function parseWebsiteSyncArgs(argv) {
	const parsed = {
		version: null,
		latest: false,
		siteDir: null,
		repo: DEFAULT_GITHUB_REPO,
		dryRun: false,
		noDeploy: false,
		noCommit: false,
		allowDowngrade: false,
		skipLiveVerify: false,
		waitSeconds: 0,
		pollIntervalSeconds: 20,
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
			parsed.version = normalizeVersionInput(readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--version=")) {
			parsed.version = normalizeVersionInput(arg.slice("--version=".length));
		} else if (arg === "--latest") {
			parsed.latest = true;
		} else if (arg === "--site-dir") {
			parsed.siteDir = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--site-dir=")) {
			parsed.siteDir = arg.slice("--site-dir=".length);
		} else if (arg === "--repo") {
			parsed.repo = readFlagValue(arg, argv[++i]);
		} else if (arg.startsWith("--repo=")) {
			parsed.repo = arg.slice("--repo=".length);
		} else if (arg === "--dry-run") {
			parsed.dryRun = true;
		} else if (arg === "--no-deploy") {
			parsed.noDeploy = true;
		} else if (arg === "--no-commit") {
			parsed.noCommit = true;
		} else if (arg === "--allow-downgrade") {
			parsed.allowDowngrade = true;
		} else if (arg === "--skip-live-verify") {
			parsed.skipLiveVerify = true;
		} else if (arg === "--wait") {
			parsed.waitSeconds = parseNonNegativeInt(arg, readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--wait=")) {
			parsed.waitSeconds = parseNonNegativeInt("--wait", arg.slice("--wait=".length));
		} else if (arg === "--poll") {
			parsed.pollIntervalSeconds = parseNonNegativeInt(arg, readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--poll=")) {
			parsed.pollIntervalSeconds = parseNonNegativeInt("--poll", arg.slice("--poll=".length));
		} else if (arg === "--repo-root") {
			parsed.repoRoot = resolve(readFlagValue(arg, argv[++i]));
		} else if (arg.startsWith("--repo-root=")) {
			parsed.repoRoot = resolve(arg.slice("--repo-root=".length));
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (parsed.version && parsed.latest) {
		throw new Error("Cannot combine --version and --latest; specify only one");
	}
	if (parsed.pollIntervalSeconds < 5) {
		throw new Error("Invalid --poll value: minimum interval is 5 seconds");
	}
	return parsed;
}

export function printHelp() {
	console.log(`Usage: node scripts/wenyou-release/sync-website.mjs [options]

Synchronize Siming (司命) GitHub Release metadata into the standalone static website
(anyu0804.cv) by invoking its local sync-release.ps1 script after GitHub Release is published.

Site directory resolution order:
  1) --site-dir <path>
  2) SIMING_WEBSITE_DIR or SIMING_CV_DIR environment variable
  3) Sibling directory ../anyu0804.cv relative to this repository

Options:
  -v, --version <X.Y.Z>  Sync a specific release tag (default: version in packages/desktop/package.json)
  --latest               Sync GitHub releases/latest instead of reading packages/desktop/package.json
  --site-dir <path>      Path to the standalone website directory containing sync-release.ps1
  --repo <owner/name>    GitHub repository (default: ${DEFAULT_GITHUB_REPO})
  --dry-run              Verify Release assets and preview changes without editing or deploying
  --no-deploy            Update local website files and run check.ps1 without deploying
  --no-commit            Skip git commit in the website repository
  --allow-downgrade      Allow syncing an older release version than currently embedded
  --skip-live-verify     Skip live HTTP check on https://anyu0804.cv/ after deployment
  --wait <seconds>       Poll GitHub Releases up to N seconds until all 8 assets are published
  --poll <seconds>       Polling interval when --wait is set (default: 20, min: 5)
  -h, --help             Show this help`);
}

export function resolveWebsiteDir({ repoRoot = DEFAULT_REPO_ROOT, siteDir = null, env = process.env } = {}) {
	const candidate =
		siteDir?.trim() || env?.SIMING_WEBSITE_DIR?.trim() || env?.SIMING_CV_DIR?.trim() || "";
	if (candidate) {
		return resolve(repoRoot, candidate);
	}
	return resolve(repoRoot, "..", DEFAULT_SITE_DIR_NAME);
}

export async function readDesktopPackageVersion(repoRoot = DEFAULT_REPO_ROOT) {
	const pkgPath = join(repoRoot, "packages", "desktop", "package.json");
	const raw = JSON.parse(await readFile(pkgPath, "utf8"));
	return validateVersion(raw.version);
}

export function buildSyncPowerShellArgs(scriptPath, options, targetVersion) {
	const args = [
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		scriptPath,
		"-Repo",
		options.repo || DEFAULT_GITHUB_REPO,
	];
	if (targetVersion) {
		args.push("-Version", targetVersion);
	}
	if (options.dryRun) args.push("-DryRun");
	if (options.noDeploy) args.push("-NoDeploy");
	if (options.noCommit) args.push("-NoCommit");
	if (options.allowDowngrade) args.push("-AllowDowngrade");
	if (options.skipLiveVerify) args.push("-SkipLiveVerify");
	if (options.waitSeconds > 0) {
		args.push("-WaitSeconds", String(options.waitSeconds));
		args.push("-PollIntervalSeconds", String(options.pollIntervalSeconds));
	}
	return args;
}

function defaultRunPowerShell(args, { cwd, env, platform = process.platform }) {
	const candidates = platform === "win32" ? ["pwsh", "powershell"] : ["pwsh"];

	const tryIndex = (index) =>
		new Promise((resolvePromise, reject) => {
			const exe = candidates[index];
			const child = spawn(exe, args, {
				cwd,
				env,
				stdio: "inherit",
				windowsHide: true,
			});
			child.on("error", (error) => {
				if (error?.code === "ENOENT" && index < candidates.length - 1) {
					resolvePromise(tryIndex(index + 1));
					return;
				}
				reject(error);
			});
			child.on("close", (code) => {
				if (code === 0) {
					resolvePromise({ code: 0, shell: exe });
					return;
				}
				reject(new Error(`Website sync script failed with exit code ${code ?? "null"} (${exe})`));
			});
		});

	return tryIndex(0);
}

export async function runWebsiteSync(options, deps = {}) {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	const env = deps.env ?? process.env;
	const siteDir = resolveWebsiteDir({ repoRoot, siteDir: options.siteDir, env });
	const scriptPath = join(siteDir, SYNC_SCRIPT_NAME);

	if (!existsSync(scriptPath)) {
		throw new Error(
			`Website sync script not found at ${sanitizeTextForLog(scriptPath)}. Pass --site-dir <path> or set SIMING_WEBSITE_DIR to the standalone anyu0804.cv directory.`,
		);
	}

	const targetVersion = options.latest
		? null
		: (options.version ?? (await readDesktopPackageVersion(repoRoot)));
	const psArgs = buildSyncPowerShellArgs(scriptPath, options, targetVersion);
	const runPowerShell = deps.runPowerShell ?? defaultRunPowerShell;

	const result = await runPowerShell(psArgs, {
		cwd: siteDir,
		env,
		platform: deps.platform ?? process.platform,
	});

	return {
		ok: true,
		siteDir: sanitizeTextForLog(siteDir),
		scriptPath: sanitizeTextForLog(scriptPath),
		targetVersion: targetVersion ?? "latest",
		dryRun: Boolean(options.dryRun),
		shell: result?.shell ?? "pwsh",
	};
}

async function main() {
	const options = parseWebsiteSyncArgs(process.argv.slice(2));
	if (options.help) {
		printHelp();
		return;
	}
	await runWebsiteSync(options);
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
	main().catch((error) => {
		console.error(sanitizeTextForLog(error instanceof Error ? error.message : String(error)));
		process.exitCode = 1;
	});
}
