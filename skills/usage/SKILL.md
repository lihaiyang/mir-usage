---
name: usage
description: 只读汇总 MIR 的 token 用量与成本：调用 usage_summary 一次取回今日/近 7 天/近 30 天的调用次数、输入输出 token、缓存命中率、按模型分组与最近 10 次调用时间线；当用户问「今天用了多少 token」「哪个模型最贵」「缓存命中率怎么样」时使用。
---

# Usage（MIR Token 用量与成本）

## 什么时候用

- 用户问「今天 / 这周 / 这个月用了多少 token」「哪个模型消耗最多」「缓存命中率高不高」「大概花了多少钱」。
- 需要给用量做汇报、排查某个模型是否异常烧 token。

## 怎么用

调用 MCP 工具：

```
usage_summary { "range": "today" | "7d" | "30d" }
```

返回值是**纯文本**摘要，包含：

1. 三段窗口（今日 / 近 7 天 / 近 30 天）：调用次数、输入、输出、合计、缓存命中率（含命中 token 数）、未缓存输入、思考 token（有则显示）；
2. 按模型分组表（模型 id、调用次数、输入/输出/合计、缓存命中率）—— 跟随 `range`；
3. 最近 10 次调用时间线（时间 / 模型 / token / 耗时 / Agent）；
4. 按天（近 30 天内最近 10 天）；
5. 若用户开启了成本估算，额外给出「估算」金额（会在未配置单价的模型上标 `missing`）。

直接把这行摘要原文交给用户即可；**不要自己重算数字，也不要缓存后重复调用**。

## 常见追问

- 「能不能算钱？」→ 说明默认关闭：需要在 `<pluginDataDir>/prices.json` 里把 `enabled` 改成 `true` 并填入模型单价（单位 = 每 1M token 的金额），然后重新调用 `usage_summary`。上游账本的 `cost` 字段目前恒为 `null`，所以不开估算时只报 token。
- 「数据从哪来？」→ `<userData>/acp-usage-ledger.json`（首选，逐轮记录，含 cacheRead/cacheWrite/thinking），缺失时回退 `<userData>/acp-token-stats.json`（旧的日期×会话×模型聚合，无缓存字段），再兜底 `<userData>/mir-state.json` 里的 `acp-token-stats` 键。全程只读。
- 「为什么调用次数和会话数对不上？」→ 调用次数 = `turns` 之和，一个会话可以有很多轮。

## 面板

MIR 左栏「Usage」（📊）入口：三段区间纯文字数字 + 按模型表格 + 最近 10 次调用时间线，右上角「刷新」手动重读（不轮询）。
