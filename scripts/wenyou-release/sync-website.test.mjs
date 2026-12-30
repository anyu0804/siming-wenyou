import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	buildSyncPowerShellArgs,
	parseWebsiteSyncArgs,
	resolveWebsiteDir,
	runWebsiteSync,
	SYNC_SCRIPT_NAME,
} from "./sync-website.mjs";

describe("sync-website CLI parser and site directory resolver", () => {
	test("parses flags, normalizes version formats, and enforces argument guards", () => {
		const def = parseWebsiteSyncArgs([]);
		assert.equal(def.version, null);
		assert.equal(def.latest, false);
		assert.equal(def.dryRun, false);
		assert.equal(def.waitSeconds, 0);
		assert.equal(def.pollIntervalSeconds, 20);

		const custom = parseWebsiteSyncArgs([
			"--version",
			"wenyou-v0.5.9",
			"--dry-run",
			"--no-deploy",
			"--no-commit",
			"--wait",
			"1800",
			"--poll=15",
		]);
		assert.equal(custom.version, "0.5.9");
		assert.equal(custom.dryRun, true);
		assert.equal(custom.noDeploy, true);
		assert.equal(custom.noCommit, true);
		assert.equal(custom.waitSeconds, 1800);
		assert.equal(custom.pollIntervalSeconds, 15);

		const prefixed = parseWebsiteSyncArgs(["-v", "v0.6.0"]);
		assert.equal(prefixed.version, "0.6.0");

		assert.throws(() => parseWebsiteSyncArgs(["--version", "0.5.9", "--latest"]));
		assert.throws(() => parseWebsiteSyncArgs(["--version", "not-semver"]));
		assert.throws(() => parseWebsiteSyncArgs(["--poll", "2"]));
		assert.throws(() => parseWebsiteSyncArgs(["--wait", "-10"]));
		assert.throws(() => parseWebsiteSyncArgs(["--unknown"]));
	});

	test("resolves site directory by priority: CLI flag > SIMING_WEBSITE_DIR > SIMING_CV_DIR > sibling", () => {
		const fakeRepo = resolve(tmpdir(), "siming-repo-root");
		assert.equal(
			resolveWebsiteDir({
				repoRoot: fakeRepo,
				siteDir: "./custom-site",
				env: { SIMING_WEBSITE_DIR: "./env-site", SIMING_CV_DIR: "./cv-site" },
			}),
			resolve(fakeRepo, "./custom-site"),
		);
		assert.equal(
			resolveWebsiteDir({
				repoRoot: fakeRepo,
				env: { SIMING_WEBSITE_DIR: "./env-site", SIMING_CV_DIR: "./cv-site" },
			}),
			resolve(fakeRepo, "./env-site"),
		);
		assert.equal(
			resolveWebsiteDir({
				repoRoot: fakeRepo,
				env: { SIMING_CV_DIR: "./cv-site" },
			}),
			resolve(fakeRepo, "./cv-site"),
		);
		assert.equal(
			resolveWebsiteDir({ repoRoot: fakeRepo, env: {} }),
			resolve(fakeRepo, "..", "anyu0804.cv"),
		);
	});

	test("maps options cleanly to PowerShell script arguments", () => {
		const args = buildSyncPowerShellArgs(
			"sync-release.ps1",
			parseWebsiteSyncArgs(["--dry-run", "--no-commit", "--wait", "600", "--poll", "10"]),
			"0.5.9",
		);
		assert.deepEqual(args, [
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			"sync-release.ps1",
			"-Repo",
			"anyu0804/siming-wenyou",
			"-Version",
			"0.5.9",
			"-DryRun",
			"-NoCommit",
			"-WaitSeconds",
			"600",
			"-PollIntervalSeconds",
			"10",
		]);
	});
});

describe("sync-website runner and fail-closed checks", () => {
	test("reads packages/desktop/package.json by default and supports --latest override", async () => {
		const sandbox = await mkdtemp(join(tmpdir(), "siming-website-sync-"));
		const repoRoot = join(sandbox, "repo");
		const siteDir = join(sandbox, "anyu0804.cv");
		try {
			await mkdir(join(repoRoot, "packages/desktop"), { recursive: true });
			await mkdir(siteDir, { recursive: true });
			await writeFile(
				join(repoRoot, "packages/desktop/package.json"),
				JSON.stringify({ name: "@percho/desktop", version: "0.5.9" }),
				"utf8",
			);
			await writeFile(join(siteDir, SYNC_SCRIPT_NAME), "# stub\n", "utf8");

			const calls = [];
			const mockRun = async (args, ctx) => {
				calls.push({ args, cwd: ctx.cwd });
				return { code: 0, shell: "pwsh" };
			};

			const resDefault = await runWebsiteSync(
				parseWebsiteSyncArgs(["--repo-root", repoRoot, "--dry-run"]),
				{ env: {}, runPowerShell: mockRun },
			);
			assert.equal(resDefault.ok, true);
			assert.equal(resDefault.targetVersion, "0.5.9");
			assert.equal(calls.length, 1);
			assert.equal(calls[0].cwd, siteDir);
			assert.ok(calls[0].args.includes("-Version"));
			assert.equal(calls[0].args[calls[0].args.indexOf("-Version") + 1], "0.5.9");
			assert.ok(calls[0].args.includes("-DryRun"));

			const resLatest = await runWebsiteSync(
				parseWebsiteSyncArgs(["--repo-root", repoRoot, "--latest"]),
				{ env: {}, runPowerShell: mockRun },
			);
			assert.equal(resLatest.targetVersion, "latest");
			assert.equal(calls[1].args.includes("-Version"), false);
		} finally {
			await rm(sandbox, { recursive: true, force: true });
		}
	});

	test("fails closed when sibling sync-release.ps1 does not exist", async () => {
		const sandbox = await mkdtemp(join(tmpdir(), "siming-website-missing-"));
		const repoRoot = join(sandbox, "repo");
		try {
			await mkdir(join(repoRoot, "packages/desktop"), { recursive: true });
			await writeFile(
				join(repoRoot, "packages/desktop/package.json"),
				JSON.stringify({ name: "@percho/desktop", version: "0.5.9" }),
				"utf8",
			);
			await assert.rejects(
				() =>
					runWebsiteSync(parseWebsiteSyncArgs(["--repo-root", repoRoot]), {
						env: {},
					}),
				/Website sync script not found/,
			);
		} finally {
			await rm(sandbox, { recursive: true, force: true });
		}
	});
});
