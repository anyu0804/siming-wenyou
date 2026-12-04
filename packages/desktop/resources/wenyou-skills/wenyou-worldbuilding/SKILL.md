---
name: wenyou-worldbuilding
description: 战略推演与架空历史的世界观生成、设定集修订、多历法校准、硬数值状态维护与回合确定性结算指引。当用户要求新建/改写世界观设定、更新国家与领袖硬数值、维护公开时钟、执行财政/兵力/健康/影响力结算，或对设定集做一致性体检时使用。
---

# 世界观生成、状态单一真相源与一致性质检指引

纯靠大模型在十几份 Markdown 设定集里反复手抄数字和心算，必然出现跨文件数值漂移、历法换算出错、已删除概念残留与正负号算错。生成或修订世界观时，按以下三步把「定性叙事」和「硬状态/算账/体检」解耦：

## 1. 先立单一真相源（`world-state.json`）
- 动笔生成或大改设定集之前，先调用 `wenyou_world_state({ action: "upsert", ... })` 把核心硬状态落盘至工作区根目录 `world-state.json`：
  - `calendar`：当前回合 `currentTurn`、当前纪年 `currentEra`、基准年 `baseYear`，以及多历法换算表 `eraSystems`（例如公元 `offsetToBase: 0`、民国 `offsetToBase: 1911`，或任意架空年号偏移）。
  - `clocks`：公开时钟（`visibility: "public"`）与暗线时钟（`visibility: "secret"`），明确 `current` 与 `max`。
  - `entities`：按稳定 ID 登记国家（`faction`）、领袖/人物（`character`）、组织（`organization`）等实体；硬数值统一放入 `metrics`（标明 `value`、`label`、`unit` 及可选 `min`/`max` 上下界），人物若需跨回合自动核对年龄则填 `birthYear`。
  - `constraints`：若世界观存在「已取消国家/已废除概念/历史分歧禁词」（如架空线取消了某大国），将其写入 `forbiddenTerms`（写清 `term`、`reason`，必要时配 `allowPattern` 放行元设定说明）。
  - `formulas`：可复用结算公式（如年度财政净结余、战损公式等）。
- `01-设定与国力实册/*.md` 专注制度、地缘、派系关系与叙事描写；引用硬数值时严格以 `world-state.json` 为准，不在多份文档里反复手抄易变数值。

## 2. 数值与公式结算一律交工具计算（严禁心算）
- 任何财政增减、兵力损耗、健康（HP）/影响力变化、时钟推进或按公式结算，**严禁靠文本心算**；直接调用 `wenyou_world_state({ action: "settle", operations: [...] })`：
  - 支持 `add` / `sub` / `set` / `mul` / `formula`（安全四则运算与 `min/max/clamp/round/floor/ceil/abs`，支持引用同实体指标、跨实体 `id.metric` 与临时 `vars`）。
  - 复杂回合结算可先传 `dryRun: true` 试算核对，确认无误再去掉 `dryRun` 正式落盘。
  - 正式结算会自动应用 `[min, max]` 上下界裁剪、更新 `world-state.json`，并把精确的 `before → after（delta）` 明细写入 `02-局势简报与台账/rolling-ledger.json`；大模型只需据此写定性裁决与局势简报。

## 3. 生成或改稿收尾必跑 World Lint
- 每当完成世界观初稿、大幅改稿、历法调整或回合结算后，调用 `wenyou_lint_world()` 跑一遍 0-Token 一致性体检：
  - 自动核查：禁用概念残留、中/阿数字多历法换算矛盾、`manifest.json` / `world-state.json` / 设定 frontmatter 纪年同步、人物出生年与年龄、指标与时钟上下界、跨 Markdown 文件硬数值漂移及已消亡实体在任残留。
  - 逐条按 `文件:行号` 修正后再向用户交付；若 `wenyou_world_state` 或 `wenyou_publish_briefing` 返回末尾附带 `[世界观体检提醒]`，主动跟进排查。
