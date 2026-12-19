# MIR Usage Plugin Rules

本插件为 MIR 提供「Token 用量与成本」的只读视图（面板 + MCP 工具 `usage_summary`）。使用时请遵守：

1. **只读红线**：`<userData>/acp-usage-ledger.json`、`<userData>/acp-token-stats.json`、`<userData>/mir-state.json` 一律只读，任何情况下都不得写入、清空、改名或删除。插件自身只写自己的数据目录（`<pluginDataDir>/usage-source.json`、`prices.json`）。
2. **数据口径**：
   - `inputTokens` = 未缓存输入 + 缓存读 + 缓存写（与 MIR 主仓库 `usageLedger.ts` 同口径），因此 `未缓存输入 = inputTokens - cacheReadTokens - cacheWriteTokens`；
   - 缓存命中率 = `cacheReadTokens / inputTokens`；
   - 「调用次数」= 记录的 `turns` 之和（逐轮记录恒为 1，`usageSource: 'legacy'` 的历史聚合记录是历史轮次数）；
   - `cost` 字段上游目前恒为 `null`，默认只报 token，不做任何价格臆测。
3. **成本估算默认关闭**：只有在 `<pluginDataDir>/prices.json` 里 `enabled: true` 且填了对应模型单价时才给出估算，估算值必须显式标注「估算」并说明未配置单价的模型。
4. **不要轮询**：面板打开时读一次 + 手动刷新；回答用户用量问题时用 `usage_summary` 一次取回，不要循环调用。
5. **隐私**：不得把账本里的 `cwd`、`sessionId`、会话标题等明细原样转述给外部；对外只报聚合数字与模型 id。
