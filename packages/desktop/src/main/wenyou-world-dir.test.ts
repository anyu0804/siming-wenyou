import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorldDirectory, ensureDemoCampaign, sanitizeWorldFolderName } from "./wenyou-world-dir";

const createdRoots: string[] = [];

afterEach(async () => {
	while (createdRoots.length > 0) {
		const dir = createdRoots.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("wenyou-world-dir", () => {
	it("从随包示例开局，避开同名用户目录，重开保留修改且不带入主持私档", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-demo-"));
		createdRoots.push(root);
		const source = join(__dirname, "../../../../fixtures/demo-campaign");
		const existing = join(root, "沧澜纪元·河朔风云（示例）");
		await mkdir(existing);
		const copy = await ensureDemoCampaign(source, root);
		expect(copy).not.toBe(existing);
		expect(existsSync(join(existing, "manifest.json"))).toBe(false);
		expect(existsSync(join(copy, "private"))).toBe(false);
		expect(existsSync(join(copy, ".wenyou/evidence.jsonl"))).toBe(true);
		expect(
			existsSync(join(copy, "02-局势简报与台账/briefings/briefing-001-景平六年春临河渡对峙首报.json")),
		).toBe(true);
		expect(existsSync(join(copy, "05-沙盘与图集/景平六年春-河朔态势图.svg"))).toBe(true);
		await writeFile(join(copy, "world-state.json"), '{"currentEra":"景平七年"}');
		expect(await ensureDemoCampaign(source, root)).toBe(copy);
		expect(await readFile(join(copy, "world-state.json"), "utf8")).toContain("景平七年");
	});

	it("并发首次打开同一示例时共享一个已完成的副本", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-demo-concurrent-"));
		createdRoots.push(root);
		const source = join(__dirname, "../../../../fixtures/demo-campaign");
		const copies = await Promise.all(
			Array.from({ length: 8 }, () => ensureDemoCampaign(source, root)),
		);
		expect(new Set(copies).size).toBe(1);
		expect(await readdir(root)).toEqual([basename(copies[0]!)]);
		expect(await readFile(join(copies[0]!, ".wenyou/demo-origin"), "utf8")).toBe("canglan-era");
		await writeFile(join(copies[0]!, "world-state.json"), '{"currentEra":"景平七年"}');
		expect(await ensureDemoCampaign(source, root)).toBe(copies[0]);
		expect(await readFile(join(copies[0]!, "world-state.json"), "utf8")).toContain("景平七年");
	});

	it("sanitizeWorldFolderName 保留中文、过滤路径穿越字符并规避 Windows 保留设备名", () => {
		expect(sanitizeWorldFolderName("文明不朽 · 第一局")).toBe("文明不朽-·-第一局");
		expect(sanitizeWorldFolderName("../etc/passwd")).toBe("etc-passwd");
		expect(sanitizeWorldFolderName("  ...  ")).toBe("wenyou-world");
		expect(sanitizeWorldFolderName("CON")).toBe("CON-world");
		expect(sanitizeWorldFolderName("nul")).toBe("nul-world");
		expect(sanitizeWorldFolderName("CON.txt")).toBe("CON-world.txt");
		expect(sanitizeWorldFolderName(`${"甲".repeat(63)}.后缀`)).toBe("甲".repeat(63));
	});

	it("并发创建同名世界时，每次都分配独立目录", async () => {
		const parentDir = await mkdtemp(join(tmpdir(), "wenyou-world-race-"));
		createdRoots.push(parentDir);
		const worlds = await Promise.all(
			Array.from({ length: 12 }, () => createWorldDirectory({ parentDir, worldTitle: "同名世界" })),
		);
		expect(new Set(worlds.map(({ cwd }) => cwd)).size).toBe(worlds.length);
	});

	it("createWorldDirectory 在指定父目录下新建空白目录，同名时自动递增后缀且绝不覆盖已有文件", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-world-dir-test-"));
		createdRoots.push(root);

		const first = await createWorldDirectory({ worldTitle: "示例推演", parentDir: root });
		expect(first.worldTitle).toBe("示例推演");
		expect(basename(first.cwd)).toBe("示例推演");
		expect(existsSync(first.cwd)).toBe(true);

		// 在首个目录写入标记文件，确认二次同名创建绝不覆写它
		await writeFile(join(first.cwd, "keep.txt"), "existing", "utf8");

		const second = await createWorldDirectory({ worldTitle: "示例推演", parentDir: root });
		expect(basename(second.cwd)).toBe("示例推演-2");
		expect(existsSync(second.cwd)).toBe(true);
		expect(existsSync(join(first.cwd, "keep.txt"))).toBe(true);

		const third = await createWorldDirectory({ worldTitle: "示例推演", parentDir: root });
		expect(basename(third.cwd)).toBe("示例推演-3");
	});

	it("世界名留空时自动生成带时间戳的默认世界名", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-world-dir-empty-"));
		createdRoots.push(root);

		const fixed = new Date(2026, 10, 26, 14, 5);
		const res = await createWorldDirectory({ parentDir: root, now: fixed });
		expect(res.worldTitle).toBe("新世界-20261126-1405");
		expect(basename(res.cwd)).toBe("新世界-20261126-1405");
		expect(existsSync(res.cwd)).toBe(true);
	});

	it("拒绝相对路径或不存在的父目录", async () => {
		await expect(createWorldDirectory({ parentDir: "relative/path" })).rejects.toThrow("绝对路径");
		await expect(
			createWorldDirectory({ parentDir: join(tmpdir(), "non-existent-wenyou-parent-xyz-999") }),
		).rejects.toThrow("不存在");
	});
});
