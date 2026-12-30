import { type ArgumentRules, type InputRule, validateArguments } from "../request-validation";

export type ChannelScope = "environment" | "desktop";

/** 通道定义：channel 字面量 + args/ret（args/ret 仅类型占位，运行时不存在） */
export interface ChannelDef<
	C extends string = string,
	A = void,
	R = unknown,
	S extends ChannelScope = ChannelScope,
> {
	channel: C;
	scope: S;
	operation: "read" | "mutation";
	validate: (value: unknown) => void;
	args: A;
	ret: R;
}

/** 已知 channel 字面量的 args/ret 构造器（第二段显式泛型） */
export type ChannelCtor<C extends string, S extends ChannelScope = "environment"> = <A, R>(
	...rules: S extends "desktop"
		? [fields?: ArgumentRules<A>]
		: A extends void
			? []
			: [fields: ArgumentRules<A>]
) => ChannelDef<C, A, R, S>;

export function ch<const C extends string, const S extends ChannelScope = "environment">(
	channel: C,
	scope: S = "environment" as S,
	operation: "read" | "mutation" = "mutation",
): ChannelCtor<C, S> {
	const ctor = (fields?: Record<string, InputRule<unknown>>) => ({
		channel,
		scope,
		operation,
		validate: (value: unknown) => validateArguments(fields, value),
	});
	return ctor as unknown as ChannelCtor<C, S>;
}

/** 泛型容器最小约束（args/ret 任意；channel 字面量保留） */
export type AnyChannelDef = ChannelDef<string, any, any>;
