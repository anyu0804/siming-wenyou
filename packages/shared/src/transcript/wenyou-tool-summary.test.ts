import { describe, expect, it } from "vitest";
import type { AgentSessionEvent, SessionMessage } from "../session";
import { messagesToUIMessages } from "./mapping";
import { reduceEvent } from "./reducer";
import { emptyTranscript } from "./types";
import { extractWenyouToolSummary } from "./wenyou-tool-summary";

describe("extractWenyouToolSummary", () => {
	it("结算未执行时，实时流和历史回放均保留业务失败标记", () => {
		const name = "wenyou_world_state";
		const details = { wenyouAction: "world_state", action: "settle", ok: false };
		const expected = { action: "world_state", subAction: "settle", ok: false };
		const tool = { id: "tc", name, args: "{}", output: "" };
		const state = reduceEvent(emptyTranscript(), { type: "agent_start" });
		state.streaming!.tools.push({ ...tool, key: "tc", state: "running" });
		const live = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: tool.id,
			toolName: name,
			isError: false,
			result: { content: [], details },
		});
		expect(live.streaming?.tools[0]).toMatchObject({ state: "done", wenyou: expected });
		const [history] = messagesToUIMessages([
			{
				role: "assistant",
				text: "",
				thinking: "",
				images: [],
				tools: [{ ...tool, isError: false, wenyou: extractWenyouToolSummary(name, details) }],
				timestamp: 1,
			},
		]);
		expect(history).toMatchObject({ kind: "assistant", tools: [{ wenyou: expected }] });
	});

	it("完整保留长标识符与跳转路径，搜索返回条数和总命中数独立", () => {
		const id = "a".repeat(89);
		const path = `目录/${id}/${id}.md`;
		const policy = { artifactId: id, markdownPath: path, docxPath: `${path}.docx` };
		expect(extractWenyouToolSummary("wenyou_write_policy_docx", policy)).toMatchObject(policy);
		expect(
			extractWenyouToolSummary("wenyou_publish_briefing", { briefingId: id, markdownPath: path }),
		).toMatchObject({ briefingId: id, markdownPath: path });
		expect(extractWenyouToolSummary("wenyou_write_canon_markdown", { path })).toMatchObject({ path });
		expect(extractWenyouToolSummary("wenyou_inspect_map", { relPath: path })).toMatchObject({
			relPath: path,
		});
		expect(extractWenyouToolSummary("wenyou_pull_qq", { digestId: id })).toMatchObject({ digestId: id });
		expect(extractWenyouToolSummary("wenyou_lookup_source", { sourceId: id })).toMatchObject({
			sourceId: id,
		});
		const search = { count: 5, totalMatched: 47 };
		expect(extractWenyouToolSummary("wenyou_lookup_source", search)).toMatchObject(search);
	});

	it.each([
		["init_campaign", "worldTitle", 80],
		["write_policy_docx", "title", 100],
		["publish_briefing", "turnLabel", 48],
		["world_state", "currentEra", 48],
	] as const)("%s 的 %s 在码点边界保留完整扩展汉字", (action, key, limit) => {
		const prefix = `${"甲".repeat(limit - 1)}𠮷`;
		const extract = (text: string) => extractWenyouToolSummary(`wenyou_${action}`, { [key]: text });
		expect(extract(prefix)).toMatchObject({ [key]: prefix });
		expect(extract(`${prefix}乙`)).toMatchObject({ [key]: `${prefix}…` });
	});

	it("非文游工具或无效 details 返回 undefined", () => {
		expect(extractWenyouToolSummary("read", { wenyouAction: "pull_qq" })).toBeUndefined();
		expect(extractWenyouToolSummary("wenyou_pull_qq", null)).toBeUndefined();
		expect(extractWenyouToolSummary("wenyou_pull_qq", "plain")).toBeUndefined();
		expect(extractWenyouToolSummary("wenyou_unknown_tool", { foo: 1 })).toBeUndefined();
	});

	it("完整白名单提取全部 11 类文游工具结构化展示摘要，且不泄露敏感大字段", () => {
		expect(
			extractWenyouToolSummary("wenyou_init_campaign", {
				wenyouAction: "init_campaign",
				worldTitle: "  文明不朽  ",
				cwd: "/secret/path",
			}),
		).toEqual({ action: "init_campaign", worldTitle: "文明不朽" });

		expect(
			extractWenyouToolSummary("wenyou_pull_qq", {
				wenyouAction: "pull_qq_digest",
				mode: "digest",
				digestId: "dig-01",
				newlyIngested: 18,
				unreportedCount: 6,
				keptUnitCount: 5,
				noiseFilteredCount: 13,
				messages: [{ text: "RAW_SECRET" }],
			}),
		).toEqual({
			action: "pull_qq",
			mode: "digest",
			digestId: "dig-01",
			newlyIngested: 18,
			unreportedCount: 6,
			keptUnitCount: 5,
			noiseFilteredCount: 13,
		});

		expect(
			extractWenyouToolSummary("wenyou_lookup_source", {
				wenyouAction: "lookup_source",
				sourceId: "src-02",
				found: true,
				matchedCount: 4,
				totalGroupMessages: 120,
			}),
		).toEqual({
			action: "lookup_source",
			sourceId: "src-02",
			found: true,
			count: 4,
			totalGroupMessages: 120,
		});

		expect(
			extractWenyouToolSummary("wenyou_read_memory", {
				wenyouAction: "read_memory",
				detail: "brief",
				briefingCount: 3,
				ledgerCount: 12,
				canonDocCount: 7,
			}),
		).toEqual({
			action: "read_memory",
			detail: "brief",
			briefingCount: 3,
			ledgerCount: 12,
			canonDocCount: 7,
		});

		expect(
			extractWenyouToolSummary("wenyou_publish_briefing", {
				wenyouAction: "publish_briefing",
				briefingId: "briefing-012",
				title: "关中冬防局势书",
				turnLabel: "第 12 回合",
				markdownPath: "briefings/012.md",
				remainingUnreportedCount: 0,
				lintSummary: { errorCount: 0, warningCount: 2 },
			}),
		).toEqual({
			action: "publish_briefing",
			briefingId: "briefing-012",
			title: "关中冬防局势书",
			turnLabel: "第 12 回合",
			markdownPath: "briefings/012.md",
			remainingUnreportedCount: 0,
			lintErrors: 0,
			lintWarnings: 2,
		});

		expect(
			extractWenyouToolSummary("wenyou_write_canon_markdown", {
				wenyouAction: "write_canon_markdown",
				path: "canon/北周府兵制.md",
			}),
		).toEqual({ action: "write_canon_markdown", path: "canon/北周府兵制.md" });

		expect(
			extractWenyouToolSummary("wenyou_write_policy_docx", {
				wenyouAction: "write_policy_docx",
				artifactId: "policy-009",
				title: "春修水利条陈",
				turnLabel: "第 12 回合",
				markdownPath: "policies/009.md",
				docxPath: "policies/009.docx",
			}),
		).toEqual({
			action: "write_policy_docx",
			artifactId: "policy-009",
			title: "春修水利条陈",
			turnLabel: "第 12 回合",
			markdownPath: "policies/009.md",
			docxPath: "policies/009.docx",
		});

		expect(
			extractWenyouToolSummary("wenyou_write_policy_docx", {
				wenyouAction: "write_policy_docx_failed",
				title: "失败草稿",
			}),
		).toEqual({ action: "write_policy_docx", title: "失败草稿", failed: true });

		expect(
			extractWenyouToolSummary("wenyou_open_maps", {
				wenyouAction: "open_maps",
				mode: "compare",
				mapCount: 2,
				snapshotCount: 5,
			}),
		).toEqual({ action: "open_maps", mode: "compare", mapCount: 2, snapshotCount: 5 });

		expect(
			extractWenyouToolSummary("wenyou_inspect_map", {
				wenyouAction: "inspect_map",
				action: "summary",
				relPath: "maps/guanzhong.map",
				stateCount: 6,
				burgCount: 42,
				unitCount: 14,
			}),
		).toEqual({
			action: "inspect_map",
			subAction: "summary",
			relPath: "maps/guanzhong.map",
			stateCount: 6,
			burgCount: 42,
			unitCount: 14,
		});

		expect(
			extractWenyouToolSummary("wenyou_world_state", {
				wenyouAction: "world_state",
				action: "settle",
				currentTurn: 12,
				currentEra: "大统十二年",
				entityCount: 18,
				clockCount: 4,
				dryRun: false,
				changeCount: 7,
				lintSummary: { errorCount: 0, warningCount: 0 },
			}),
		).toEqual({
			action: "world_state",
			subAction: "settle",
			currentTurn: 12,
			currentEra: "大统十二年",
			entityCount: 18,
			clockCount: 4,
			dryRun: false,
			changeCount: 7,
			lintErrors: 0,
			lintWarnings: 0,
		});

		expect(
			extractWenyouToolSummary("wenyou_lint_world", {
				wenyouAction: "lint_world",
				ok: true,
				errorCount: 0,
				warningCount: 0,
				infoCount: 3,
				scannedFiles: 28,
				hasWorldState: true,
			}),
		).toEqual({
			action: "lint_world",
			ok: true,
			errorCount: 0,
			warningCount: 0,
			infoCount: 3,
			scannedFiles: 28,
			hasWorldState: true,
		});
	});

	it("实时 reducer 在 tool_execution_end 提取 wenyou 摘要并回填 output，历史 mapping 同步透传", () => {
		let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_start",
			message: { role: "assistant", content: [] },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { content: [{ type: "toolCall", name: "wenyou_publish_briefing" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc-1", name: "wenyou_publish_briefing", arguments: { title: "关中局势书" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "wenyou_publish_briefing",
			args: { title: "关中局势书" },
		} as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName: "wenyou_publish_briefing",
			isError: false,
			result: {
				content: [{ type: "text", text: "已发布关中局势书" }],
				details: {
					wenyouAction: "publish_briefing",
					briefingId: "b-1",
					title: "关中局势书",
					turnLabel: "第 8 回合",
					remainingUnreportedCount: 0,
				},
			},
		} as AgentSessionEvent);

		const liveTool = state.streaming?.tools[0];
		expect(liveTool?.output).toBe("已发布关中局势书");
		expect(liveTool?.wenyou).toEqual({
			action: "publish_briefing",
			briefingId: "b-1",
			title: "关中局势书",
			turnLabel: "第 8 回合",
			remainingUnreportedCount: 0,
		});

		const histMsg: SessionMessage = {
			role: "assistant",
			text: "已发布",
			thinking: "",
			images: [],
			tools: [
				{
					id: "tc-1",
					name: "wenyou_publish_briefing",
					args: "{}",
					output: "已发布关中局势书",
					isError: false,
					wenyou: liveTool?.wenyou,
				},
			],
			timestamp: 1000,
		};
		const [uiMsg] = messagesToUIMessages([histMsg]);
		expect(uiMsg?.kind).toBe("assistant");
		if (uiMsg?.kind === "assistant") {
			expect(uiMsg.tools[0]?.wenyou).toEqual(liveTool?.wenyou);
		}
	});
});
