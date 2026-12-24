import type { WenyouCanvasTab } from "@percho/shared";

export interface QuickPromptCard {
	id: string;
	title: string;
	desc: string;
	tab: WenyouCanvasTab;
	prompt: string;
}

export const WENYOU_QUICK_CARDS: QuickPromptCard[] = [
	{
		id: "briefing",
		title: "看看群里最近发生了什么",
		desc: "汇总各群新动向，出一期局势书",
		tab: "briefing",
		prompt:
			"请先调用 wenyou_pull_qq 拉取 00-群聊收集/ 各群最新增量消息，结合 wenyou_read_memory 读取三层记忆与国力实册，整理并调用 wenyou_publish_briefing 发布本轮三段式局势书（【进度】【外交局势】【情报核查】与战略判断），关键论断均附 [sourceId] 便于我点击回查原文。",
	},
	{
		id: "policy",
		title: "写本轮国策",
		desc: "对照国力实册，起草军政与外交安排",
		tab: "policy-desk",
		prompt:
			"请调用 wenyou_read_memory 读取最新局势书与 01-设定与国力实册/ 的真实国力底账，为我起草本轮国策并通过 wenyou_write_policy_docx 生成思源宋体排版 Word (.docx) 文书。全文采用自然段叙事，聚焦核心军政与外交举措。",
	},
	{
		id: "intel",
		title: "查一句传言真不真",
		desc: "追到最早的原话，分清裁定和传闻",
		tab: "briefing",
		prompt:
			"请先全库检索相关群聊记录（单群最高可覆盖 20,000 条历史；追源时优先用 order='earliest' 查最早原话，再查近期传播，如当前群库记录较浅可先调 wenyou_pull_qq 设 historyLimit/backfill 补抓历史），并调用 wenyou_lookup_source 拉长上下文窗口（默认前后 30 条，争议传话可扩至前后 100～200 条或按首尾 sourceId 分段续查）核查传闻与转述是否曲解原意。请按时间线还原「最初原话 → 传话走样点」，明确区分：1）GM 裁定事实、2）单方外交宣传口径、3）小群未定案草案、4）玩家 OOC，并附可点击的 [sourceId] 证据链。",
	},
	{
		id: "maps",
		title: "对比两期地图",
		desc: "并看疆域、交通和前线兵力的变化",
		tab: "atlas-compare",
		prompt:
			"请扫描 05-沙盘与图集/ 中的战略态势图，调用 wenyou_open_maps 以左右双屏同步比对模式打开最近两期地图，并结合最新局势书与编年史为我研判两回合之间的疆域、交通要道与前线兵力态势变化。",
	},
];

/** 只收起本机内置指令的完整前缀，后续的玩家补充、引用原样展示。 */
export function visibleWenyouText(text: string): string {
	if (!text.startsWith("请")) return text;
	const card = WENYOU_QUICK_CARDS.find(
		(item) => text === item.prompt || text.startsWith(item.prompt + "\n\n"),
	);
	return card ? card.title + text.slice(card.prompt.length) : text;
}
