import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	WENYOU_ACTIVE_SANDBOX_FILE,
	WENYOU_ACTIVE_SANDBOX_PATH,
	WENYOU_EMPTY_SANDBOX_CONTENT,
	type WenyouCanvasEvent,
} from "@percho/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildOddRHexNeighbors,
	computeCardinalSector,
	decodeCellLayerRle,
	diffMapSnapshots,
	encodeCellLayerRle,
	inspectMapSnapshot,
	listMapSnapshots,
	readMapSnapshotRaw,
	saveMapSnapshot,
	splitFmgMapLines,
} from "../src/wenyou/map-state";
import { WenyouService } from "../src/wenyou/service";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeProjectV4Json(opts: {
	statesByCell: number[];
	burgs: Array<Record<string, unknown>>;
	garrisons: Array<Record<string, unknown>>;
	deployments?: Array<Record<string, unknown>>;
	tacticalItems?: Array<Record<string, unknown>>;
	fieldBattles?: Array<Record<string, unknown>>;
	cellNeighbors?: number[][];
}): string {
	return JSON.stringify(
		{
			format: "wenyou-project",
			version: 4,
			activeMapId: "hebei-1000x800",
			theaters: [
				{
					version: 4,
					map: {
						source: "1.154|fmg|2026-11-26|9876|1000|800|hebei",
						name: "河朔战区",
						mapId: "hebei-1000x800",
						heights: opts.statesByCell.map((s) => (s === 0 ? 10 : 30)),
						statesByCell: opts.statesByCell,
						provincesByCell: opts.statesByCell.map(() => 0),
						religionsByCell: opts.statesByCell.map(() => 0),
						...(opts.cellNeighbors ? { cellNeighbors: opts.cellNeighbors } : {}),
						states: [
							{ i: 0, name: "Neutrals" },
							{ i: 1, name: "北周", color: "#3366cc", neighbors: [2], capital: 1 },
							{ i: 2, name: "南楚", color: "#cc3344", neighbors: [1, 3], capital: 2 },
							{ i: 3, name: "西凉", color: "#cc9933", neighbors: [2], capital: 3 },
						],
						burgs: [{}, ...opts.burgs],
						provinces: [{ i: 1, state: 1 }],
					},
					garrisons: opts.garrisons,
					battle: {
						version: 1,
						deployments: opts.deployments ?? [],
					},
					fieldBattles: opts.fieldBattles ?? [],
					tacticalItems: opts.tacticalItems ?? [],
				},
			],
		},
		null,
		2,
	);
}

function makeFmgMapText(): string {
	const lines = new Array<string>(32).fill("");
	lines[0] = "1.108.0|FMG|2026|4242|1200|900|east-sea";
	lines[5] = "<svg>HUGE_SVG_SHOULD_NEVER_BE_RETURNED</svg>";
	lines[14] = JSON.stringify([
		{ i: 0, name: "Neutrals" },
		{ i: 1, name: "东吴", color: "#22aa88", neighbors: [2], capital: 1 },
		{ i: 2, name: "北魏", color: "#6644aa", neighbors: [1], capital: 2 },
	]);
	lines[15] = JSON.stringify([
		{},
		{ i: 1, name: "建康港", x: 1050, y: 720, cell: 1, state: 1, capital: 1, port: 2, population: 24.5 },
		{ i: 2, name: "洛阳", x: 580, y: 200, cell: 3, state: 2, capital: 1, port: 0, population: 31.0 },
	]);
	lines[20] = "12,28,32,40,35";
	lines[25] = "0,1,1,2,2";
	return lines.join("\r\n");
}

describe("map-state 纯算法与多格式解析/跨回合差分/安全边界", () => {
	it("RLE 编解码无损往返并拦截游程溢出与非法长度", () => {
		const cells = [0, 1, 1, 1, 2, 2, 0, 3, 3, 3, 3];
		const packed = encodeCellLayerRle(cells, 65535);
		expect(packed).toEqual({
			encoding: "rle-v1",
			cellCount: cells.length,
			runs: [0, 1, 1, 3, 2, 2, 0, 1, 3, 4],
		});
		expect(decodeCellLayerRle(packed, 65535)).toEqual(cells);
		expect(() => decodeCellLayerRle({ encoding: "rle-v1", cellCount: 3, runs: [1, 2, 2, 2] })).toThrow("超出 cellCount");
		expect(() => decodeCellLayerRle({ encoding: "rle-v1", cellCount: 3, runs: [1, 2, 2] })).toThrow("偶数");
	});

	it("九宫格方位换算覆盖全九区", () => {
		expect(computeCardinalSector(100, 100, 900, 900)).toBe("西北");
		expect(computeCardinalSector(450, 100, 900, 900)).toBe("正北");
		expect(computeCardinalSector(800, 100, 900, 900)).toBe("东北");
		expect(computeCardinalSector(100, 450, 900, 900)).toBe("正西");
		expect(computeCardinalSector(450, 450, 900, 900)).toBe("中枢");
		expect(computeCardinalSector(800, 450, 900, 900)).toBe("正东");
		expect(computeCardinalSector(100, 800, 900, 900)).toBe("西南");
		expect(computeCardinalSector(450, 800, 900, 900)).toBe("正南");
		expect(computeCardinalSector(800, 800, 900, 900)).toBe("东南");
	});

	it("扫描并解析 wenyou-project v4 与 FMG .map，静默跳过非地图/已移除 wenyou-map-delta JSON 且不污染 listMaps 图片列表", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-state-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });
		await mkdir(join(root, "maps"), { recursive: true });

		// 干扰文件：普通 JSON + 损坏 JSON + 已废弃 wenyou-map-delta + 图片
		await writeFile(join(root, "05-沙盘与图集", "notes.json"), JSON.stringify({ note: "not a map" }), "utf8");
		await writeFile(join(root, "05-沙盘与图集", "broken.json"), "{invalid-json", "utf8");
		await writeFile(
			join(root, "05-沙盘与图集", "legacy-delta.json"),
			JSON.stringify({ format: "wenyou-map-delta", version: 2, theaters: [{ baseMapId: "hebei", overlay: {} }] }),
			"utf8",
		);
		await writeFile(join(root, "05-沙盘与图集", "景平五年秋-河朔图.svg"), "<svg/>", "utf8");

		// 合法快照：两期 wenyou-project v4 + 1 份 FMG .map
		await writeFile(
			join(root, "05-沙盘与图集", "景平五年秋-河朔.json"),
			makeProjectV4Json({
				statesByCell: [0, 1, 1, 1, 2, 2, 3],
				burgs: [
					{ i: 1, name: "清源城", x: 500, y: 120, cell: 1, state: 1, capital: 1, port: 0, population: 15 },
					{ i: 2, name: "临河渡", x: 520, y: 400, cell: 2, state: 1, capital: 0, port: 1, population: 6 },
					{ i: 3, name: "江陵港", x: 850, y: 700, cell: 4, state: 2, capital: 1, port: 2, population: 22 },
					{ i: 4, name: "凉州", x: 120, y: 200, cell: 6, state: 3, capital: 1, port: 0, population: 9 },
				],
				garrisons: [
					{
						id: "u-north-1",
						unitName: { value: "河阳镇主力" },
						side: { value: "北周" },
						branch: { value: "步兵" },
						echelon: { value: "军" },
						status: { value: "驻防" },
						personnel: 12000,
					},
					{
						id: "u-south-1",
						unitName: { value: "南楚水师" },
						side: { value: "南楚" },
						branch: { value: "水师" },
						personnel: 8000,
					},
				],
				deployments: [
					{ unitId: "u-north-1", placement: { anchor: [515, 395] } },
					{ unitId: "u-south-1", placement: { anchor: [840, 690] } },
				],
				tacticalItems: [
					{ id: "fl-1", type: "frontline", points: [[400, 420], [620, 420]] },
					{ id: "ar-1", type: "arrow", points: [[840, 690], [520, 400]] },
				],
				fieldBattles: [{ id: "fb-1", name: "临河渡之战" }],
			}),
			"utf8",
		);
		await writeFile(
			join(root, "05-沙盘与图集", "景平六年春-河朔.json"),
			makeProjectV4Json({
				statesByCell: [0, 1, 2, 2, 2, 2, 3],
				burgs: [
					{ i: 1, name: "清源城", x: 500, y: 120, cell: 1, state: 1, capital: 1, port: 0, population: 15 },
					{ i: 2, name: "临河渡", x: 520, y: 400, cell: 2, state: 2, capital: 0, port: 1, population: 6 },
					{ i: 3, name: "江陵港", x: 850, y: 700, cell: 4, state: 2, capital: 1, port: 2, population: 22 },
					{ i: 5, name: "新筑寨", x: 600, y: 500, cell: 3, state: 2, capital: 0, port: 0, population: 2 },
				],
				garrisons: [
					{ id: "u-north-1", unitName: { value: "河阳镇主力" }, side: { value: "北周" }, personnel: 9500 },
					{ id: "u-south-1", unitName: { value: "南楚水师" }, side: { value: "南楚" }, personnel: 11000 },
				],
				tacticalItems: [
					{ id: "fl-1", type: "frontline", points: [[400, 350], [620, 350]] },
					{ id: "fl-2", type: "frontline", points: [[200, 300], [350, 300]] },
				],
			}),
			"utf8",
		);
		await writeFile(join(root, "maps", "东海古图.map"), makeFmgMapText(), "utf8");

		const service = new WenyouService();
		const images = await service.listMaps(root);
		expect(images).toHaveLength(1);
		expect(images[0]!.ext).toBe(".svg");
		expect(images[0]!.assetUrl).toMatch(/^wenyou-asset:\/\/vault\?.*&v=\d+$/);

		const snapshots = await listMapSnapshots(root);
		expect(snapshots).toHaveLength(3);
		expect(snapshots.map((s) => s.format).sort()).toEqual(["fmg-map", "wenyou-project", "wenyou-project"]);
		expect(snapshots.some((s) => s.relPath.includes("legacy-delta"))).toBe(false);

		// 1) inspect wenyou-project v4
		const inspV4 = await inspectMapSnapshot(root, "05-沙盘与图集/景平五年秋-河朔.json");
		expect(inspV4.relPath).toBe("05-沙盘与图集/景平五年秋-河朔.json");
		expect(inspV4.width).toBe(1000);
		expect(inspV4.height).toBe(800);
		expect(inspV4.totalLandCells).toBe(6);
		expect(inspV4.frontlineCount).toBe(1);
		expect(inspV4.arrowCount).toBe(1);
		expect(inspV4.fieldBattleCount).toBe(1);

		const north = inspV4.states.find((s) => s.name === "北周")!;
		expect(north.cellCount).toBe(3);
		expect(north.burgCount).toBe(2);
		expect(north.capitalName).toBe("清源城");
		expect(north.totalPersonnel).toBe(12000);
		expect(north.neighborStateNames).toEqual(["南楚"]);

		const portBurg = inspV4.burgs.find((b) => b.name === "江陵港")!;
		expect(portBurg.isPort).toBe(true);
		expect(portBurg.isCapital).toBe(true);
		expect(portBurg.sector).toBe("东南");
		expect(portBurg.normX).toBe(0.85);
		expect(portBurg.normY).toBe(0.875);

		const northArmy = inspV4.units.find((u) => u.unitId === "u-north-1")!;
		expect(northArmy.nearestBurgName).toBe("临河渡");
		expect(northArmy.sector).toBe("中枢");

		// 2) inspect FMG .map（不泄出原始 SVG 大文本）
		const inspMap = await inspectMapSnapshot(root, "maps/东海古图.map");
		const target = process.platform === "win32" ? join(root, "maps", "东海古图.map") : "alias/东海古图.map";
		if (process.platform !== "win32") await symlink(join(root, "maps"), join(root, "alias"), "dir");
		expect((await inspectMapSnapshot(root, target)).relPath).toBe("maps/东海古图.map");
		expect((await readMapSnapshotRaw(root, target)).relPath).toBe("maps/东海古图.map");
		expect(inspMap.format).toBe("fmg-map");
		expect(inspMap.width).toBe(1200);
		expect(inspMap.height).toBe(900);
		expect(inspMap.totalLandCells).toBe(4);
		expect(JSON.stringify(inspMap)).not.toContain("HUGE_SVG_SHOULD_NEVER_BE_RETURNED");
		const wu = inspMap.states.find((s) => s.name === "东吴")!;
		expect(wu.cellCount).toBe(2);
		expect(wu.neighborStateNames).toEqual(["北魏"]);
		expect(inspMap.burgs.find((b) => b.name === "建康港")?.isPort).toBe(true);

		// 3) 跨回合差分（wenyou-project v4 → wenyou-project v4）
		const diff = await diffMapSnapshots(
			root,
			"05-沙盘与图集/景平五年秋-河朔.json",
			"05-沙盘与图集/景平六年春-河朔.json",
		);
		expect(diff.changedCellCount).toBe(2);
		const northDelta = diff.stateDeltas.find((d) => d.stateName === "北周")!;
		expect(northDelta).toMatchObject({
			beforeCells: 3,
			afterCells: 1,
			netCells: -2,
			gainedCells: 0,
			lostCells: 2,
			beforePersonnel: 12000,
			afterPersonnel: 9500,
			netPersonnel: -2500,
		});
		const southDelta = diff.stateDeltas.find((d) => d.stateName === "南楚")!;
		expect(southDelta).toMatchObject({
			beforeCells: 2,
			afterCells: 4,
			netCells: 2,
			gainedCells: 2,
			lostCells: 0,
			beforePersonnel: 8000,
			afterPersonnel: 11000,
			netPersonnel: 3000,
		});
		expect(diff.transferredBurgs).toHaveLength(1);
		expect(diff.transferredBurgs[0]).toMatchObject({
			burgName: "临河渡",
			isPort: true,
			fromStateName: "北周",
			toStateName: "南楚",
			sector: "中枢",
		});
		expect(diff.addedBurgs).toEqual(["新筑寨"]);
		expect(diff.removedBurgs).toEqual(["凉州"]);
		expect(diff.beforeTotalPersonnel).toBe(20000);
		expect(diff.afterTotalPersonnel).toBe(20500);
		expect(diff.netTotalPersonnel).toBe(500);
		expect(diff.frontlineDelta).toBe(1);
		expect(diff.summaryText).toContain("临河渡：北周→南楚");
	});

	it("saveMapSnapshot 拒绝非法 JSON 与路径穿越，合法快照原子落盘并发出 workspace_changed 事件", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-save-"));
		tempDirs.push(root);
		await mkdir(join(root, "private"), { recursive: true });
		await writeFile(join(root, "private", "secret.json"), JSON.stringify({ secret: true }), "utf8");

		const validJson = makeProjectV4Json({
			statesByCell: [1, 1, 2, 2],
			burgs: [{ i: 1, name: "清源城", x: 500, y: 200, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
			garrisons: [],
		});

		// 路径穿越与非法文件名拦截
		await expect(saveMapSnapshot(root, "../escape.json", validJson)).rejects.toThrow("非法快照文件名");
		await expect(saveMapSnapshot(root, "private/hack.json", validJson)).rejects.toThrow("非法快照文件名");
		await expect(saveMapSnapshot(root, "sub\\hack.json", validJson)).rejects.toThrow("非法快照文件名");

		// 非法 JSON / 普通非地图 JSON 拦截
		await expect(saveMapSnapshot(root, "bad.json", "{not-json")).rejects.toThrow("必须是合法的");
		await expect(saveMapSnapshot(root, "plain.json", JSON.stringify({ hello: "world" }))).rejects.toThrow("必须是合法的");

		// readMapSnapshotRaw 禁止读取 private/ 与路径穿越
		await expect(readMapSnapshotRaw(root, "private/secret.json")).rejects.toThrow("禁止访问");
		await expect(readMapSnapshotRaw(root, "../outside.json")).rejects.toThrow("非法地图快照路径");

		// 合法保存经 WenyouService 原子写盘并推送 workspace_changed
		const events: WenyouCanvasEvent[] = [];
		const service = new WenyouService((ev) => events.push(ev));
		const saved = await service.saveMapSnapshot(root, "景平七年春 沙盘快照", validJson);
		expect(saved.relPath).toBe("05-沙盘与图集/景平七年春-沙盘快照.json");
		expect(saved.format).toBe("wenyou-project");
		expect(saved.yearLabel).toBe("景平七年春");
		expect(existsSync(join(root, saved.relPath))).toBe(true);
		expect(events.some((e) => e.kind === "workspace_changed" && e.reason === "map_snapshot_saved")).toBe(true);

		const raw = await service.readMapSnapshotRaw(root, saved.relPath);
		expect(raw.fileName).toBe("景平七年春-沙盘快照.json");
		expect(raw.content).toBe(validJson);
		expect(await readFile(join(root, saved.relPath), "utf8")).toBe(validJson);
	});

	it("精确解析 wenyou-pixi-app v0.9.1 真实 BattleField 包装（known/unknown 兵力 count 与 placement 锚点）", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-v091-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		const realV4Json = makeProjectV4Json({
			statesByCell: [0, 1, 1, 2, 2],
			burgs: [
				{ i: 1, name: "清源城", x: 500, y: 150, cell: 1, state: 1, capital: 1, port: 0, population: 15 },
				{ i: 2, name: "江陵港", x: 850, y: 700, cell: 3, state: 2, capital: 1, port: 1, population: 22 },
			],
			garrisons: [
				{
					id: "u-known",
					unitName: { state: "known", value: "禁军前锋" },
					side: { state: "known", value: "北周" },
					branch: { state: "known", value: "骑兵" },
					status: { state: "known", value: "行军" },
					personnel: { count: { state: "known", value: 4200 } },
				},
				{
					id: "u-unknown",
					unitName: { state: "known", value: "敌情未明偏师" },
					side: { state: "known", value: "南楚" },
					branch: { state: "unknown" },
					status: { state: "unknown", value: "不应泄露的旧值" },
					personnel: { count: { state: "unknown", value: 9999 } },
				},
			],
			deployments: [
				{
					unitId: "u-known",
					placement: { state: "known", value: { anchor: [512, 162], shape: "rect" } },
				},
				{
					unitId: "u-unknown",
					placement: { state: "unknown", value: { anchor: [850, 700], shape: "rect" } },
				},
			],
		});

		await writeFile(join(root, "05-沙盘与图集", "v091-real.json"), realV4Json, "utf8");
		const insp = await inspectMapSnapshot(root, "05-沙盘与图集/v091-real.json");

		const knownUnit = insp.units.find((u) => u.unitId === "u-known")!;
		expect(knownUnit).toMatchObject({
			name: "禁军前锋",
			side: "北周",
			branch: "骑兵",
			status: "行军",
			personnel: 4200,
			x: 512,
			y: 162,
			sector: "正北",
			nearestBurgName: "清源城",
		});

		const unknownUnit = insp.units.find((u) => u.unitId === "u-unknown")!;
		expect(unknownUnit.personnel).toBe(0);
		expect(unknownUnit.branch).toBeUndefined();
		expect(unknownUnit.status).toBeUndefined();
		expect(unknownUnit.x).toBeUndefined();
		expect(unknownUnit.y).toBeUndefined();
		expect(unknownUnit.nearestBurgName).toBeUndefined();

		const north = insp.states.find((s) => s.name === "北周")!;
		const south = insp.states.find((s) => s.name === "南楚")!;
		expect(north.totalPersonnel).toBe(4200);
		expect(south.totalPersonnel).toBe(0);
	});

	it("解析 wenyouImageBase 图片底图：按 Pointy-top Odd-R 动态推导六邻接邻国并计算真实公里里程", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-imgbase-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		// hexRadius = 50 -> dx = 86.6025, dy = 75 -> width=300 => cols=4, height=200 => rows=3, 共 12 格
		const width = 300;
		const height = 200;
		const hexRadius = 50;
		const neighbors = buildOddRHexNeighbors(width, height, hexRadius);
		expect(neighbors).toHaveLength(12);
		// 验证对称性：若 j 在 neighbors[i] 中，则 i 必在 neighbors[j] 中
		for (let i = 0; i < neighbors.length; i += 1) {
			for (const nb of neighbors[i]!) {
				expect(neighbors[nb]).toContain(i);
			}
		}
		// 奇数行 row=1, col=1 (idx=5) 应与 row=0, col=1 (idx=1) 及 row=0, col=2 (idx=2) 相邻
		expect(neighbors[5]).toContain(1);
		expect(neighbors[5]).toContain(2);
		expect(neighbors[5]).not.toContain(0);

		// 涂色分布：state 1 占 (row=0,col=0)=0，state 2 占 (row=1,col=0)=4（与 0 相邻），state 3 占 (row=2,col=3)=11（与 1/2 均不接壤）
		const statesByCell = new Array<number>(12).fill(0);
		statesByCell[0] = 1;
		statesByCell[4] = 2;
		statesByCell[11] = 3;

		const imageSource = JSON.stringify({
			wenyouImageBase: 1,
			mapId: "img-guan-zhong-300x200-r50",
			name: "关中手绘图",
			width,
			height,
			hexRadius,
			imageUrl: "wenyou-asset://vault?cwd=demo&path=05-%E6%B2%99%E7%9B%98%E4%B8%8E%E5%9B%BE%E9%9B%86/guanzhong.png",
			imageRelPath: "05-沙盘与图集/guanzhong.png",
			mapWidthKm: 600, // kmPerPixel = 600 / 300 = 2 km/px
		});

		const imgProject = JSON.stringify({
			format: "wenyou-project",
			version: 4,
			activeMapId: "img-guan-zhong-300x200-r50",
			theaters: [
				{
					version: 4,
					map: {
						source: imageSource,
						name: "关中手绘图",
						mapId: "img-guan-zhong-300x200-r50",
						heights: new Array<number>(12).fill(25),
						statesByCell,
						provincesByCell: new Array<number>(12).fill(0),
						religionsByCell: new Array<number>(12).fill(0),
						// 注意：故意不存 states[].neighbors 也不存 cellNeighbors，检验后端动态六角推导
						states: [
							{ i: 0, name: "未划分" },
							{ i: 1, name: "秦军", color: "#ef4444" },
							{ i: 2, name: "晋军", color: "#3b82f6" },
							{ i: 3, name: "蜀军", color: "#22c55e" },
						],
						burgs: [
							{},
							{ i: 1, name: "长安", x: 50, y: 50, cell: 0, state: 1, capital: 1, port: 0, population: 30 },
							{ i: 2, name: "蒲坂", x: 150, y: 50, cell: 4, state: 2, capital: 1, port: 0, population: 20 },
							{ i: 3, name: "汉中", x: 50, y: 170, cell: 11, state: 3, capital: 1, port: 0, population: 15 },
						],
						provinces: [],
					},
					garrisons: [
						{
							id: "u-qin-1",
							unitName: { state: "known", value: "右扶风步卒" },
							side: { state: "known", value: "秦军" },
							personnel: { count: { state: "known", value: 6000 } },
						},
					],
					battle: {
						deployments: [
							{
								unitId: "u-qin-1",
								// 距长安 (50, 50) 恰好 3-4-5 三角形 25px -> 25 * 2 = 50.0 km
								placement: { state: "known", value: { anchor: [65, 70] } },
							},
						],
					},
					fieldBattles: [],
					tacticalItems: [],
				},
			],
		});

		await writeFile(join(root, "05-沙盘与图集", "active-sandbox.json"), imgProject, "utf8");
		const insp = await inspectMapSnapshot(root, "05-沙盘与图集/active-sandbox.json");

		expect(insp.baseKind).toBe("image");
		expect(insp.imageAssetPath).toBe("05-沙盘与图集/guanzhong.png");
		expect(insp.kmPerPixel).toBe(2);
		expect(insp.mapWidthKm).toBe(600);
		expect(insp.width).toBe(300);
		expect(insp.height).toBe(200);

		// 验证六角邻接推导出的精确邻国
		const qin = insp.states.find((s) => s.name === "秦军")!;
		const jin = insp.states.find((s) => s.name === "晋军")!;
		const shu = insp.states.find((s) => s.name === "蜀军")!;
		expect(qin.neighborStateNames).toEqual(["晋军"]);
		expect(jin.neighborStateNames).toEqual(["秦军"]);
		expect(shu.neighborStateNames).toEqual([]);

		// 验证部队距最近城池直线公里数
		const unit = insp.units.find((u) => u.unitId === "u-qin-1")!;
		expect(unit.nearestBurgName).toBe("长安");
		expect(unit.nearestBurgDistanceKm).toBe(50);

		// 验证关键城际直线距离表（长安↔蒲坂=100px*2=200km，长安↔汉中=120px*2=240km，蒲坂↔汉中=sqrt(100^2+120^2)*2=312.4km）
		expect(insp.keyDistancesKm).toEqual([
			{ from: "长安", to: "蒲坂", distanceKm: 200 },
			{ from: "长安", to: "汉中", distanceKm: 240 },
			{ from: "蒲坂", to: "汉中", distanceKm: 312.4 },
		]);
	});

	it("多行 SVG FMG .map 精准对齐 lines[18] 高程、inclusive 编制兵力不翻倍、安全上限与隔海邻国不回退", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-fixes-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		// 1. 多行 <svg> + lines[18] 为真实高程（3 格陆地）、lines[20] 为河流流量（故意全为 0）
		const fmgLines = new Array<string>(32).fill("");
		fmgLines[0] = "1.108.0|FMG|2026|9999|1000|800|multiline-svg";
		fmgLines[5] = "<svg viewBox=\"0 0 1000 800\">\n  <g id=\"ocean\">\n    <rect width=\"1000\" height=\"800\"/>\n  </g>\n</svg>";
		fmgLines[14] = JSON.stringify([
			{ i: 0, name: "Neutrals" },
			{ i: 1, name: "齐国", neighbors: [2], capital: 1 },
			{ i: 2, name: "楚国", neighbors: [1], capital: 2 },
		]);
		fmgLines[15] = JSON.stringify([
			{},
			{ i: 1, name: "临淄", x: 700, y: 200, cell: 1, state: 1, capital: 1, port: 1, population: 20 },
			{ i: 2, name: "郢都", x: 500, y: 650, cell: 3, state: 2, capital: 1, port: 0, population: 25 },
		]);
		fmgLines[18] = "10,30,35,40,15"; // 3 格 >= 20 的陆地
		fmgLines[20] = "0,0,0,0,0"; // 河流流量，绝不应被误当成 heights
		fmgLines[25] = "0,1,1,2,0";
		await writeFile(join(root, "05-沙盘与图集", "multiline.map"), fmgLines.join("\n"), "utf8");

		const fmgInsp = await inspectMapSnapshot(root, "05-沙盘与图集/multiline.map");
		expect(fmgInsp.totalLandCells).toBe(3);
		expect(fmgInsp.states.find((s) => s.name === "齐国")?.cellCount).toBe(2);
		expect(fmgInsp.burgs.find((b) => b.name === "临淄")?.isPort).toBe(true);

		// 2. inclusive 父编制存在子编制时，政权 totalPersonnel 与 diff 总兵力不得双倍叠加；
		//    同时存在 cellNeighbors 但两国隔海不接壤时，neighborStateNames 必须为空，不回退陈旧 st.neighbors
		const projA = makeProjectV4Json({
			statesByCell: [1, 0, 2],
			cellNeighbors: [[1], [0, 2], [1]], // 1 与 2 被 0 隔开，互不接壤
			burgs: [{ i: 1, name: "清源城", x: 500, y: 120, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
			garrisons: [
				{
					id: "corp-1",
					unitName: { state: "known", value: "北周第一军团" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 10000 }, scope: "inclusive" },
				},
				{
					id: "div-1",
					parentUnitId: "corp-1",
					unitName: { state: "known", value: "第一师" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 6000 }, scope: "exclusive" },
				},
				{
					id: "div-2",
					parentUnitId: "corp-1",
					unitName: { state: "known", value: "第二师" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 4000 }, scope: "exclusive" },
				},
			],
		});
		const projB = makeProjectV4Json({
			statesByCell: [1, 0, 2, 2], // 故意改变网格长度（4 vs 3）测试 diff 不错位比对 changedCellCount
			burgs: [{ i: 1, name: "清源城", x: 500, y: 120, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
			garrisons: [
				{
					id: "corp-1",
					unitName: { state: "known", value: "北周第一军团" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 9000 }, scope: "inclusive" },
				},
				{
					id: "div-1",
					parentUnitId: "corp-1",
					unitName: { state: "known", value: "第一师" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 5000 }, scope: "exclusive" },
				},
				{
					id: "div-2",
					parentUnitId: "corp-1",
					unitName: { state: "known", value: "第二师" },
					side: { state: "known", value: "北周" },
					personnel: { count: { state: "known", value: 4000 }, scope: "exclusive" },
				},
			],
		});
		await writeFile(join(root, "05-沙盘与图集", "t1-inclusive.json"), projA, "utf8");
		await writeFile(join(root, "05-沙盘与图集", "t2-inclusive.json"), projB, "utf8");

		const inspA = await inspectMapSnapshot(root, "05-沙盘与图集/t1-inclusive.json");
		const northA = inspA.states.find((s) => s.name === "北周")!;
		expect(northA.totalPersonnel).toBe(10000); // 6000 + 4000，绝不是 20000
		expect(northA.neighborStateNames).toEqual([]); // 不回退 st.neighbors: [2]

		const diffAB = await diffMapSnapshots(root, "05-沙盘与图集/t1-inclusive.json", "05-沙盘与图集/t2-inclusive.json");
		expect(diffAB.beforeTotalPersonnel).toBe(10000);
		expect(diffAB.afterTotalPersonnel).toBe(9000);
		expect(diffAB.netTotalPersonnel).toBe(-1000);
		expect(diffAB.changedCellCount).toBe(0); // 网格长度不一致时不按格错位比对

		// 3. 安全上限与 hexRadius 钳制
		expect(() => decodeCellLayerRle({ encoding: "rle-v1", cellCount: 3_000_000, runs: [1, 3_000_000] })).toThrow("超出安全上限");
		expect(() => buildOddRHexNeighbors(50_000, 50_000, 4)).toThrow("超出安全上限");
		expect(buildOddRHexNeighbors(40, 30, 1)).toEqual(buildOddRHexNeighbors(40, 30, 4));

		// 4. wenyou-map-delta 格式已彻底移除：saveMapSnapshot 与 inspectMapSnapshot 均拒绝
		const legacyDelta = JSON.stringify({
			format: "wenyou-map-delta",
			version: 2,
			activeMapId: "img-delta-300x200",
			theaters: [
				{
					baseMapId: "img-delta-300x200",
					mapName: "江东图片增量",
					overlay: {
						heights: encodeCellLayerRle(new Array<number>(12).fill(25), 100),
						statesByCell: encodeCellLayerRle([1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0], 65535),
						states: [
							{ i: 1, name: "吴" },
							{ i: 2, name: "越" },
						],
						burgs: [{ i: 1, name: "吴郡", x: 50, y: 50, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
						provinces: [],
					},
					garrisons: [],
					battle: { deployments: [] },
					fieldBattles: [],
					tacticalItems: [],
				},
			],
		});
		await expect(saveMapSnapshot(root, "img-delta.json", legacyDelta)).rejects.toThrow("必须是合法的 wenyou-project JSON");
		await writeFile(join(root, "05-沙盘与图集", "img-delta.json"), legacyDelta, "utf8");
		await expect(inspectMapSnapshot(root, "05-沙盘与图集/img-delta.json")).rejects.toThrow("文件不是有效的地图快照");
	});

	it("splitFmgMapLines 正确配对任意层级嵌套国徽 <svg> 与自闭合 <svg/>，不错行解析 FMG .map", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-nested-svg-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		const fmgLines = new Array<string>(32).fill("");
		fmgLines[0] = "1.108.0|FMG|2026|1234|1000|800|nested-coa";
		fmgLines[5] = [
			'<svg id="map" viewBox="0 0 1000 800">',
			'  <g id="emblems">',
			'    <svg id="coa1" viewBox="0 0 200 200">',
			'      <svg id="inner-crest"/>',
			'      <path d="M0 0 L10 10"/>',
			"    </svg>",
			'    <svg id="coa2" data-note="a > b">',
			'      <rect width="10" height="10"/>',
			"    </svg>",
			"  </g>",
			"</svg>",
		].join("\n");
		fmgLines[14] = JSON.stringify([
			{ i: 0, name: "Neutrals" },
			{ i: 1, name: "燕国", neighbors: [2], capital: 1 },
			{ i: 2, name: "赵国", neighbors: [1], capital: 2 },
		]);
		fmgLines[15] = JSON.stringify([
			{},
			{ i: 1, name: "蓟城", x: 600, y: 180, cell: 1, state: 1, capital: 1, port: 0, population: 19 },
			{ i: 2, name: "邯郸", x: 520, y: 360, cell: 2, state: 2, capital: 1, port: 0, population: 21 },
		]);
		fmgLines[18] = "10,30,35,40";
		fmgLines[25] = "0,1,2,2";
		const joined = fmgLines.join("\n");

		const split = splitFmgMapLines(joined);
		expect(split[14]).toBe(fmgLines[14]);
		expect(split[15]).toBe(fmgLines[15]);
		expect(split[18]).toBe("10,30,35,40");
		expect(split[25]).toBe("0,1,2,2");

		await writeFile(join(root, "05-沙盘与图集", "nested-coa.map"), joined, "utf8");
		const insp = await inspectMapSnapshot(root, "05-沙盘与图集/nested-coa.map");
		expect(insp.totalLandCells).toBe(3);
		expect(insp.states.find((s) => s.name === "燕国")?.cellCount).toBe(1);
		expect(insp.states.find((s) => s.name === "赵国")?.cellCount).toBe(2);
	});

	it("saveMapSnapshot 拒绝符号链接越界和非文件目标；并发历史快照不覆盖，自动存档可覆盖", async () => {
		const parent = await mkdtemp(join(tmpdir(), "wenyou-map-sec-"));
		tempDirs.push(parent);
		const root = join(parent, "vault");
		const outside = join(parent, "outside");
		await mkdir(root, { recursive: true });
		await mkdir(outside, { recursive: true });

		const validJson = makeProjectV4Json({
			statesByCell: [1, 2],
			burgs: [{ i: 1, name: "清源城", x: 500, y: 200, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
			garrisons: [],
		});

		// 1. 符号链接目录逃逸拦截（Windows 无管理员权限建 symlink 时改用 junction 测目录逃逸）
		const mapDir = join(root, "05-沙盘与图集");
		await symlink(outside, mapDir, process.platform === "win32" ? "junction" : "dir");
		await expect(saveMapSnapshot(root, "escape.json", validJson)).rejects.toThrow(/越界/);
		expect(existsSync(join(outside, "escape.json"))).toBe(false);
		await rm(mapDir, { recursive: true, force: true });

		// 2. 目标位置被目录占用时拒绝写入，不遗留 .tmp-* 临时文件
		await mkdir(join(mapDir, "occupied.json"), { recursive: true });
		await expect(saveMapSnapshot(root, "occupied.json", validJson)).rejects.toThrow();
		const leftover = (await readdir(mapDir)).filter((name) => name.includes(".tmp-"));
		expect(leftover).toEqual([]);

		// 3. 并发保存同名历史快照经互斥锁分配不同文件，两份原文均保留
		const service = new WenyouService();
		const v2 = makeProjectV4Json({
			statesByCell: [2, 2],
			burgs: [{ i: 1, name: "清源城", x: 500, y: 200, cell: 0, state: 2, capital: 1, port: 0, population: 10 }],
			garrisons: [],
		});
		const results = await Promise.all([
			service.saveMapSnapshot(root, "concurrent.json", validJson),
			service.saveMapSnapshot(root, "concurrent.json", v2),
		]);
		expect(results.map((item) => item.relPath)).toEqual([
			"05-沙盘与图集/concurrent.json",
			"05-沙盘与图集/concurrent-2.json",
		]);
		expect(await readMapSnapshotRaw(root, results[0]!.relPath)).toMatchObject({ content: validJson });
		expect(await readMapSnapshotRaw(root, results[1]!.relPath)).toMatchObject({ content: v2 });
		const third = await service.saveMapSnapshot(root, "concurrent.json", validJson);
		expect(third.relPath).toBe("05-沙盘与图集/concurrent-3.json");
		expect(await readMapSnapshotRaw(root, results[1]!.relPath)).toMatchObject({ content: v2 });
		expect((await readdir(mapDir)).filter((name) => name.includes(".tmp-"))).toEqual([]);

		// 当前自动存档仍可覆盖，不能每次编辑都产生一份新历史快照。
		await service.saveMapSnapshot(root, WENYOU_ACTIVE_SANDBOX_FILE, validJson);
		const auto = await service.saveMapSnapshot(root, WENYOU_ACTIVE_SANDBOX_FILE, v2);
		expect(auto.relPath).toBe(WENYOU_ACTIVE_SANDBOX_PATH);
		expect(await readMapSnapshotRaw(root, auto.relPath)).toMatchObject({ content: v2 });
	});

	it("v0.3.0 listMapSnapshots 扫描工作区根目录顶层 .map 但绝不扫描根目录 .json（防止误扫 manifest.json）", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-root-scan-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		const fmgLines = new Array<string>(32).fill("");
		fmgLines[0] = "1.108.0|FMG|2026|1234|1000|800|root-map";
		fmgLines[14] = JSON.stringify([
			{ i: 0, name: "Neutrals" },
			{ i: 1, name: "秦国", neighbors: [], capital: 1 },
		]);
		fmgLines[15] = JSON.stringify([
			{},
			{ i: 1, name: "咸阳", x: 500, y: 400, cell: 1, state: 1, capital: 1, port: 0, population: 25 },
		]);
		fmgLines[18] = "10,30,35";
		fmgLines[25] = "0,1,1";
		await writeFile(join(root, "00-world-root.map"), fmgLines.join("\n"), "utf8");
		await writeFile(join(root, "manifest.json"), JSON.stringify({ title: "demo" }), "utf8");
		await writeFile(
			join(root, "root-project.json"),
			makeProjectV4Json({
				statesByCell: [1, 1],
				burgs: [{ i: 1, name: "咸阳", x: 500, y: 400, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
				garrisons: [],
			}),
			"utf8",
		);
		await writeFile(
			join(root, "05-沙盘与图集", "z-sandbox.json"),
			makeProjectV4Json({
				statesByCell: [1, 1],
				burgs: [{ i: 1, name: "清源", x: 500, y: 400, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
				garrisons: [],
			}),
			"utf8",
		);

		const snapshots = await listMapSnapshots(root);
		expect(snapshots.map((s) => s.relPath)).toEqual(["05-沙盘与图集/z-sandbox.json", "00-world-root.map"]);
	});

	it("FMG v1.160+ 无 SVG .map：从 lines[16] biome 算准含无主陆地的陆地格（不被 lines[18] conf=0 污染），并解析 lines[1] 地图名与比例尺", async () => {
		const root = await mkdtemp(join(tmpdir(), "wenyou-map-fmg160-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });

		const makeV160 = (distance: { unit: string; scale: number }, opts?: { omitBiome?: boolean }) => {
			const lines = new Array<string>(57).fill("");
			lines[0] = "1.160.0|File can be loaded in azgaar.github.io/Fantasy-Map-Generator|2026-12-2|seed160|1000|800|1779999999999";
			lines[1] = JSON.stringify({
				lore: { name: "新纪大陆", calendar: { year: 1600 } },
				units: { distance },
			});
			lines[5] = ""; // 上游未来移除临时 SVG 后第 5 段为空
			lines[12] = JSON.stringify([0, { i: 1, type: "ocean", land: false, cells: 1 }, { i: 2, type: "island", land: true, cells: 4 }]);
			lines[14] = JSON.stringify([
				{ i: 0, name: "Neutrals" },
				{ i: 1, name: "齐国", neighbors: [2], capital: 1 },
				{ i: 2, name: "楚国", neighbors: [1], capital: 2 },
			]);
			lines[15] = JSON.stringify([
				{},
				{ i: 1, name: "临淄", x: 100, y: 100, cell: 1, state: 1, capital: 1, port: 1, population: 20 },
				{ i: 2, name: "郢都", x: 400, y: 500, cell: 3, state: 2, capital: 1, port: 0, population: 25 },
			]);
			// 5 格：0 为海洋，1/2/3 为有主陆地，4 为无主陆地（state=0 但 biome=6）
			lines[16] = opts?.omitBiome ? "" : "0,6,4,6,8";
			// lines[18] 是真实 FMG 的 pack.cells.conf（汇流值全 0），绝不可误当高程把陆地格算成 0
			lines[18] = "0,0,0,0,0";
			lines[25] = "0,1,1,2,0";
			lines[31] = ""; // v1.160 起 nameBases 迁入 lines[1]
			lines[56] = JSON.stringify([{ i: 1, type: "war", name: "河济会战" }]);
			return lines.join("\r\n");
		};

		// 1. km 比例尺（3-4-5 三角形：距离 500px * 2 km/px = 1000 km）
		await writeFile(join(root, "05-沙盘与图集", "v160-km.map"), makeV160({ unit: "km", scale: 2 }), "utf8");
		const kmInsp = await inspectMapSnapshot(root, "05-沙盘与图集/v160-km.map");
		expect(kmInsp.theaterName).toBe("新纪大陆");
		expect(kmInsp.totalLandCells).toBe(4); // 含第 4 格无主陆地，不被 lines[18]="0,0,0,0,0" 污染
		expect(kmInsp.kmPerPixel).toBe(2);
		expect(kmInsp.mapWidthKm).toBe(2000);
		expect(kmInsp.keyDistancesKm).toEqual([{ from: "郢都", to: "临淄", distanceKm: 1000 }]);

		// 2. mi 比例尺自动换算为 km（1 mi = 1.609344 km），且缺失 lines[16] 时回退 lines[12] features.cells
		await writeFile(
			join(root, "05-沙盘与图集", "v160-mi.map"),
			makeV160({ unit: "mi", scale: 2 }, { omitBiome: true }),
			"utf8",
		);
		const miInsp = await inspectMapSnapshot(root, "05-沙盘与图集/v160-mi.map");
		expect(miInsp.totalLandCells).toBe(4);
		expect(miInsp.kmPerPixel).toBeCloseTo(3.218688, 6);
		expect(miInsp.mapWidthKm).toBeCloseTo(3218.7, 1);

		// 3. 未知自定义单位不伪造 km 比例尺
		await writeFile(join(root, "05-沙盘与图集", "v160-custom.map"), makeV160({ unit: "里", scale: 5 }), "utf8");
		const customInsp = await inspectMapSnapshot(root, "05-沙盘与图集/v160-custom.map");
		expect(customInsp.kmPerPixel).toBeUndefined();
		expect(customInsp.mapWidthKm).toBeUndefined();
		expect(customInsp.keyDistancesKm).toBeUndefined();

		// 4. CRLF 存档中某段含裸 LF 时 splitFmgMapLines 不错位
		const lfInsideLines = new Array<string>(34).fill("");
		lfInsideLines[0] = "1.154.0|FMG|2026|s1|1000|800|m1";
		lfInsideLines[5] = "<svg id=\"map\">\r\n  <g/>\r\n</svg>";
		lfInsideLines[31] = "BaseA|4|10||0|a,b\n/BaseB|4|10||0|c,d";
		lfInsideLines[32] = JSON.stringify([{ i: 1, name: "黄河" }]);
		const split = splitFmgMapLines(lfInsideLines.join("\r\n"));
		expect(split[31]).toBe(lfInsideLines[31]);
		expect(split[32]).toBe(lfInsideLines[32]);
	});

	it("真实 FMG .map 夹具（fmg-legacy-default.map）直读精确提取地图名、比例尺与陆地格数", async () => {
		const fixturePath = join(__dirname, "../../pixi-sandbox/tests/fixtures/fmg-legacy-default.map");
		const raw = await readFile(fixturePath, "utf8");
		const records = splitFmgMapLines(raw);
		const expectedLandCells = (records[16] ?? "")
			.split(",")
			.map(Number)
			.reduce((sum, biome) => sum + (biome > 0 ? 1 : 0), 0);
		expect(expectedLandCells).toBeGreaterThan(1000);

		const root = await mkdtemp(join(tmpdir(), "wenyou-map-real-fixture-"));
		tempDirs.push(root);
		await mkdir(join(root, "05-沙盘与图集"), { recursive: true });
		await writeFile(join(root, "05-沙盘与图集", "real-fmg.map"), raw, "utf8");

		const insp = await inspectMapSnapshot(root, "05-沙盘与图集/real-fmg.map");
		expect(insp.theaterName).toBe("E群岛");
		expect(insp.width).toBe(1432);
		expect(insp.height).toBe(834);
		expect(insp.kmPerPixel).toBe(7.5);
		expect(insp.mapWidthKm).toBe(10740);
		expect(insp.totalLandCells).toBe(expectedLandCells);
		expect(insp.states.length).toBeGreaterThan(0);
		expect(insp.burgs.length).toBeGreaterThan(0);
		expect(insp.keyDistancesKm && insp.keyDistancesKm.length > 0).toBe(true);
	});
});

it("persists an intentional blank only as the active autosave and preserves historical snapshots", async () => {
	const root = await mkdtemp(join(tmpdir(), "wenyou-map-blank-"));
	tempDirs.push(root);
	const history = makeProjectV4Json({
		statesByCell: [1, 1],
		burgs: [{ i: 1, name: "History", x: 500, y: 200, cell: 0, state: 1, capital: 1, port: 0, population: 10 }],
		garrisons: [],
	});
	await saveMapSnapshot(root, "history.json", history);
	await saveMapSnapshot(root, WENYOU_ACTIVE_SANDBOX_FILE, history);
	await expect(saveMapSnapshot(root, "wrong.json", WENYOU_EMPTY_SANDBOX_CONTENT)).rejects.toThrow("合法");
	await expect(saveMapSnapshot(root, WENYOU_ACTIVE_SANDBOX_FILE, WENYOU_EMPTY_SANDBOX_CONTENT))
		.resolves.toMatchObject({ relPath: WENYOU_ACTIVE_SANDBOX_PATH, intentionallyEmpty: true, theaters: [] });
	expect(await listMapSnapshots(root)).toEqual(expect.arrayContaining([
		expect.objectContaining({ relPath: WENYOU_ACTIVE_SANDBOX_PATH, intentionallyEmpty: true }),
		expect.objectContaining({ name: "history", theaters: [expect.anything()] }),
	]));
	await expect(readMapSnapshotRaw(root, "05-沙盘与图集/history.json")).resolves.toMatchObject({ content: history });
	await expect(readMapSnapshotRaw(root, WENYOU_ACTIVE_SANDBOX_PATH)).rejects.toThrow("有效的地图快照");
	await saveMapSnapshot(root, WENYOU_ACTIVE_SANDBOX_FILE, history);
	expect((await listMapSnapshots(root)).find((s) => s.relPath === WENYOU_ACTIVE_SANDBOX_PATH)?.intentionallyEmpty)
		.toBeUndefined();
});
