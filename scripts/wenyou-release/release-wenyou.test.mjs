import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
	buildReleasePlan,
	compareSemver,
	computeNextVersion,
	parseReleaseArgs,
	runWenyouRelease,
	syncRepoVersions,
	updateDocVersionText,
	updateElectronBuilderConfigText,
	updateJsonVersionText,
} from "./release-wenyou.mjs";

async function writeText(filePath, content) {
	await mkdir(dirname(filePath), { recursive: true });
	await writeFile(filePath, content, "utf8");
}

async function createSyntheticRepo(version = "0.3.0") {
	const root = await mkdtemp(join(tmpdir(), "siming-release-script-"));
	await writeText(join(root, "package.json"), `{\n\t"name": "percho",\n\t"version": "${version}"\n}\n`);
	await writeText(
		join(root, "packages/shared/package.json"),
		`{\n\t"name": "@percho/shared",\n\t"version": "${version}"\n}\n`,
	);
	await writeText(
		join(root, "packages/backend/package.json"),
		`{\n\t"name": "@percho/backend",\n\t"version": "${version}"\n}\n`,
	);
	await writeText(
		join(root, "packages/desktop/package.json"),
		`{\n\t"name": "@percho/desktop",\n\t"version": "${version}"\n}\n`,
	);
	await writeText(
		join(root, "package-lock.json"),
		`${JSON.stringify(
			{
				name: "percho",
				version,
				lockfileVersion: 3,
				packages: {
					"": { name: "percho", version },
					"packages/shared": { name: "@percho/shared", version },
					"packages/backend": { name: "@percho/backend", version },
					"packages/desktop": { name: "@percho/desktop", version },
					"node_modules/other": { version: "0.3.0" },
				},
			},
			null,
			"\t",
		)}\n`,
	);
	await writeText(
		join(root, "packages/desktop/electron-builder.wenyou.yml"),
		[
			"appId: io.github.anyu.wenyou-pro",
			"productName: Siming",
			"extraMetadata:",
			`  version: ${version}`,
			"directories:",
			`  output: ../../dist/siming-${version}-win-x64/raw`,
			"",
		].join("\n"),
	);
	await writeText(
		join(root, "README.md"),
		`<img src="https://img.shields.io/badge/version-v${version}-C83E37?style=flat-square" alt="Version v${version}">\n`,
	);
	await writeText(
		join(root, "README.zh.md"),
		`<img src="https://img.shields.io/badge/version-v${version}-C83E37?style=flat-square" alt="Version v${version}">\n`,
	);
	await writeText(join(root, "DIRECTORY_INDEX.md"), `> 目标版本：**\`v${version}\`**｜公开仓库\n`);
	await writeText(
		join(root, ".github/ISSUE_TEMPLATE/bug_report.yml"),
		`      description: e.g. ${version} — shown in 司命 (Siming) or the release you downloaded\n`,
	);
	return root;
}

describe("release-wenyou version math and CLI parser", () => {
	test("computes patch/minor/major increments and compares SemVer accurately", () => {
		assert.equal(computeNextVersion("0.3.0", "patch"), "0.3.1");
		assert.equal(computeNextVersion("0.3.9", "minor"), "0.4.0");
		assert.equal(computeNextVersion("0.3.9", "major"), "1.0.0");
		assert.equal(compareSemver("0.3.1", "0.3.0") > 0, true);
		assert.equal(compareSemver("0.3.0", "0.3.0"), 0);
		assert.equal(compareSemver("0.2.9", "0.3.0") < 0, true);
		assert.throws(() => computeNextVersion("invalid", "patch"));
		assert.throws(() => computeNextVersion("0.3.0", "beta"));
	});

	test("parses CLI flags and enforces mutual exclusion between --version and --bump", () => {
		const def = parseReleaseArgs([]);
		assert.equal(def.bump, "patch");
		assert.equal(def.push, true);
		assert.equal(def.tag, true);
		assert.equal(def.packageLocal, true);

		const bumpOnly = parseReleaseArgs(["--bump", "minor", "--bump-only"]);
		assert.equal(bumpOnly.bump, "minor");
		assert.equal(bumpOnly.push, false);
		assert.equal(bumpOnly.packageLocal, false);
		assert.equal(bumpOnly.syncShortcut, false);

		const custom = parseReleaseArgs([
			"--version=0.3.1",
			"--no-tag",
			"--no-shortcut",
			"--message",
			"feat: custom release",
		]);
		assert.equal(custom.version, "0.3.1");
		assert.equal(custom.tag, false);
		assert.equal(custom.push, true);
		assert.equal(custom.syncShortcut, false);
		assert.equal(custom.message, "feat: custom release");

		assert.throws(() => parseReleaseArgs(["--version", "0.3.1", "--bump", "patch"]));
		assert.throws(() => parseReleaseArgs(["--unknown-flag"]));
	});
});

describe("release-wenyou deterministic file updaters", () => {
	test("updates lockfile workspace entries without mutating third-party dependency versions", () => {
		const raw = `${JSON.stringify(
			{
				name: "percho",
				version: "0.3.0",
				packages: {
					"": { version: "0.3.0" },
					"packages/shared": { version: "0.3.0" },
					"packages/backend": { version: "0.3.0" },
					"packages/desktop": { version: "0.3.0" },
					"node_modules/third-party": { version: "0.3.0" },
				},
			},
			null,
			"\t",
		)}\n`;
		const updated = JSON.parse(updateJsonVersionText(raw, "0.3.1", true));
		assert.equal(updated.version, "0.3.1");
		assert.equal(updated.packages[""].version, "0.3.1");
		assert.equal(updated.packages["packages/shared"].version, "0.3.1");
		assert.equal(updated.packages["packages/backend"].version, "0.3.1");
		assert.equal(updated.packages["packages/desktop"].version, "0.3.1");
		assert.equal(updated.packages["node_modules/third-party"].version, "0.3.0");
	});

	test("updates electron-builder.wenyou.yml and docs cleanly", () => {
		const yml =
			"extraMetadata:\n  version: 0.3.0\ndirectories:\n  output: ../../dist/siming-0.3.0-win-x64/raw\n";
		const nextYml = updateElectronBuilderConfigText(yml, "0.3.1");
		assert.match(nextYml, /version: 0\.3\.1/);
		assert.match(nextYml, /dist\/siming-0\.3\.1-win-x64\/raw/);

		assert.equal(
			updateDocVersionText(
				"README.zh.md",
				'<img src="https://img.shields.io/badge/version-v0.3.0-C83E37?style=flat-square" alt="Version v0.3.0">',
				"0.3.1",
			),
			'<img src="https://img.shields.io/badge/version-v0.3.1-C83E37?style=flat-square" alt="Version v0.3.1">',
		);
	});
});

describe("release-wenyou orchestration and safety guards", () => {
	test("syncRepoVersions updates all 10 files atomically and dryRun leaves disk untouched", async () => {
		const root = await createSyntheticRepo("0.3.0");
		try {
			const dry = await syncRepoVersions(root, "0.3.1", { dryRun: true });
			assert.equal(dry.updatedFiles.length, 10);
			assert.equal(JSON.parse(await readFile(join(root, "package.json"), "utf8")).version, "0.3.0");

			const applied = await syncRepoVersions(root, "0.3.1");
			assert.equal(applied.updatedFiles.length, 10);
			assert.equal(JSON.parse(await readFile(join(root, "package.json"), "utf8")).version, "0.3.1");
			assert.equal(
				JSON.parse(await readFile(join(root, "packages/desktop/package.json"), "utf8")).version,
				"0.3.1",
			);
			const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
			assert.equal(lock.packages["packages/backend"].version, "0.3.1");
			assert.equal(lock.packages["node_modules/other"].version, "0.3.0");
			const yml = await readFile(join(root, "packages/desktop/electron-builder.wenyou.yml"), "utf8");
			assert.ok(yml.includes("dist/siming-0.3.1-win-x64/raw"));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("executes local package & verify BEFORE git push/tag, and blocks existing tags or version downgrade", async () => {
		const root = await createSyntheticRepo("0.3.0");
		try {
			await assert.rejects(
				() => runWenyouRelease(parseReleaseArgs(["--repo-root", root, "--version", "0.3.0"])),
				/must be greater than current version/,
			);

			const calls = [];
			const res = await runWenyouRelease(
				parseReleaseArgs(["--repo-root", root, "--bump", "patch", "--sync-shortcut"]),
				{
					runCommand: async (command, args) => {
						calls.push(`${command} ${args.join(" ")}`);
						if (command === "git" && args[0] === "rev-parse")
							return { code: 0, stdout: "main\n", stderr: "" };
						if (command === "git" && args[0] === "tag" && args[1] === "-l") {
							return { code: 0, stdout: "", stderr: "" };
						}
						if (command === "git" && args[0] === "status") {
							return { code: 0, stdout: " M package.json\n", stderr: "" };
						}
						return { code: 0, stdout: "", stderr: "" };
					},
				},
			);

			assert.equal(res.ok, true);
			assert.equal(res.targetVersion, "0.3.1");
			assert.equal(res.tagName, "wenyou-v0.3.1");
			const buildIdx = calls.findIndex((c) => c.includes("build-installer.mjs --version 0.3.1"));
			const verifyIdx = calls.findIndex((c) =>
				c.includes("verify-package.mjs --version 0.3.1 --extract-check"),
			);
			const pushIdx = calls.indexOf("git push origin main");
			const tagPushIdx = calls.indexOf("git push origin wenyou-v0.3.1");
			const shortcutIdx = calls.findIndex((c) => c.includes("sync-shortcut.mjs --version 0.3.1"));
			assert.ok(buildIdx >= 0 && verifyIdx > buildIdx, "verify must run after build");
			assert.ok(pushIdx > verifyIdx, "git push must only happen AFTER local package & verify pass");
			assert.ok(tagPushIdx > pushIdx, "tag push must follow branch push");
			assert.ok(shortcutIdx > tagPushIdx, "shortcut sync runs cleanly at end");

			// Existing tag blocks push cleanly
			await assert.rejects(
				() =>
					runWenyouRelease(
						parseReleaseArgs([
							"--repo-root",
							root,
							"--version",
							"0.3.1",
							"--allow-same-version",
							"--no-package",
							"--skip-gates",
						]),
						{
							runCommand: async (command, args) => {
								if (command === "git" && args[0] === "rev-parse")
									return { code: 0, stdout: "main\n", stderr: "" };
								if (command === "git" && args[0] === "tag" && args[1] === "-l") {
									return { code: 0, stdout: "wenyou-v0.3.1\n", stderr: "" };
								}
								return { code: 0, stdout: "", stderr: "" };
							},
						},
					),
				/already exists locally/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("buildReleasePlan respects --no-package and --no-tag flags", () => {
		const opts = parseReleaseArgs(["--bump", "patch", "--no-package", "--no-tag", "--skip-tests"]);
		const plan = buildReleasePlan(opts, "0.3.0", "0.3.1");
		const ids = plan.steps.map((s) => s.id);
		assert.ok(ids.includes("gate:paths"));
		assert.ok(ids.includes("git:push-branch"));
		assert.equal(ids.includes("package:build"), false);
		assert.equal(ids.includes("git:push-tag"), false);
	});
});
