import { expect, it } from "vitest";
import { computeWorldSettlement, normalizeWorldStateDocument } from "../src/wenyou/world-state";

it("批量结算按步骤读取最新值、裁剪结果和新增指标，临时变量仅覆盖当前公式", () => {
	const state = normalizeWorldStateDocument({
		calendar: { currentTurn: 3, baseYear: 10 },
		entities: {
			"a-b": { metrics: { hp: { value: 7, max: 10 } } },
			peer: { metrics: { hp: { value: 2 } } },
		},
		clocks: [{ id: "war-line", title: "战线", current: 1, max: 4 }],
	});
	const home = { targetId: "a-b", metric: "hp" };
	const peer = { targetId: "peer", metric: "hp" };
	const clock = { targetKind: "clock", targetId: "war-line", op: "formula" } as const;
	const result = computeWorldSettlement({
		state,
		advanceTurn: 1,
		operations: [
			{ ...home, op: "add", amount: 1 },
			{
				...peer,
				op: "formula",
				expression: "a_b.hp + current + self + turn + baseYear",
				vars: { current: 5, turn: 0, baseYear: 0 },
			},
			{ ...peer, op: "sub", amount: 3 },
			{ ...home, op: "formula", expression: "peer.hp" },
			{ ...clock, expression: "a_b.hp - current" },
			{
				...peer,
				metric: "fresh",
				op: "formula",
				expression: "hp + clock.war_line + a_b.hp + current + turn",
			},
			{ ...clock, expression: "peer.fresh - 28" },
			{ ...peer, op: "formula", expression: "fresh + current + clock.war_line + baseYear" },
		],
	});
	expect(result.changes.map((change) => change.after)).toEqual([8, 15, 12, 10, 4, 29, 1, 52]);
	expect(result.changes.filter((change) => change.clamped).map((change) => change.targetId)).toEqual([
		"a-b",
		"war-line",
	]);
	expect(result.ledgerEntry.numericChanges).toEqual(result.changes);
	expect(result.nextState.calendar.currentTurn).toBe(4);
	expect(state.entities.peer?.metrics).toEqual({ hp: { value: 2 } });
	expect(state.clocks[0]?.current).toBe(1);
});

it("同名变量按原始遍历顺序覆盖，更新较早实体不会抢占后者或时钟的别名", () => {
	const state = normalizeWorldStateDocument({
		entities: {
			"port-a": { metrics: { hp: { value: 1 } } },
			port_a: { metrics: { hp: { value: 8 } } },
			clock: { metrics: { tide: { value: 3 } } },
			home: { metrics: { turn: { value: 10 } } },
		},
		clocks: [{ id: "tide", title: "潮汐", current: 5, max: 10 }],
	});
	const check = {
		targetId: "home",
		metric: "sum",
		op: "formula",
		expression: "port_a.hp + clock.tide + turn",
	} as const;
	const { changes } = computeWorldSettlement({
		state,
		operations: [
			check,
			{ targetId: "port-a", metric: "hp", op: "set", amount: 42 },
			{ targetId: "clock", metric: "tide", op: "add", amount: 10 },
			check,
			{ targetId: "port_a", metric: "hp", op: "sub", amount: 4 },
			check,
		],
	});
	expect(changes.map((change) => change.after)).toEqual([23, 42, 13, 23, 4, 19]);
});
