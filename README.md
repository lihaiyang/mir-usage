# mir-usage

MIR 的 **Token 用量与成本** 插件：只读聚合 MIR 自己的 ACP 用量账本，给出今日 / 近 7 天 / 近 30 天的调用次数、输入输出 token、缓存命中率、思考 token，以及按模型分组的表格和最近 10 次调用时间线。

- 左栏「Usage」（📊）轻量纯文字面板（无图表库）
- MCP 工具 `usage_summary { range: 'today' | '7d' | '30d' }`
- 可选成本估算（默认关，需自己填模型单价）

## 数据从哪来（已核实，不是猜的）

优先级从高到低，**全部只读**：

| 顺序 | 文件 | 结构 | 说明 |
| --- | --- | --- | --- |
| 1 | `<userData>/acp-usage-ledger.json` | `{ v: 1, records: UsageTurnRecord[], legacyBackfilledAt }` | 逐轮记录，字段最全：`at / date / sessionId / agentId / agentName / modelId / turns / inputTokens / outputTokens / totalTokens / durationMs / usageSource / cacheReadTokens? / cacheWriteTokens? / thinkingTokens? / toolCount? / toolDurationMs? / turnIndex? / stopReason? / role? / origin? / taskId? / cwd? / cost`（`cost` 目前恒为 `null`） |
| 2 | `<userData>/acp-token-stats.json` | `{ records: [{ date, agentId, agentName, modelId, sessionId, sessionTitle, turns, inputTokens, outputTokens, durationMs, updatedAt }] }` | 旧的「日期 × 会话 × 模型」聚合，**无缓存/思考字段** |
| 3 | `<userData>/mir-state.json` 的 `acp-token-stats` 键 | `{ records: [...] }` 或数组 | 仅作兼容兜底（当前 MIR 版本该键不存在） |

> 三者只取其一：ledger 里已包含对 `acp-token-stats.json` 的 legacy 回填（`usageSource: 'legacy'`），同时读会重复计数。所以「有 ledger 就只看 ledger」。

`<userData>` 是 MIR 的 `app.getPath('userData')`（dev 版是 `mir-dev`、正式版是 `mir`），插件不写死任何路径，来源依次为：

1. 环境变量 `MIR_USAGE_USER_DATA`（调试用）
2. 主进程写在 `<pluginDataDir>/usage-source.json` 里的 `userData`
3. 由 `<pluginDataDir>` 反推：`<userData>/plugin-data/<pluginId>` → 上两级
4. `~/.mir/plugins-data/mir-usage/usage-source.json` 兜底

## 统计口径

- `inputTokens` = 未缓存输入 + 缓存读 + 缓存写（与 MIR 主仓库 `usageLedger.ts` 同口径）
- `未缓存输入 = inputTokens - cacheReadTokens - cacheWriteTokens`（负数截断为 0）
- **缓存命中率** = `cacheReadTokens / inputTokens`（`inputTokens` 为 0 时记 0）
- **调用次数** = 记录的 `turns` 之和（逐轮记录恒为 1；`legacy` 记录是历史轮次数）
- 时间窗口按记录的本地 `date` 字段划分：`today` = 今天，`7d` = 含今天在内往前 7 天，`30d` = 往前 30 天
- 记录缺 `date` 时用 `at`（或 `updatedAt`）反推；两者都没有的记录被丢弃（无法归入窗口）

## 成本估算（默认关）

账本里的 `cost` 字段上游恒为 `null`，所以**默认只报 token**。想算钱：

1. 打开面板底部「成本估算：关 → 开启」，或直接编辑 `<pluginDataDir>/prices.json`：

```json
{
  "enabled": true,
  "currency": "USD",
  "models": {
    "provider/model-id": {
      "inputPer1M": 0.5,
      "outputPer1M": 1.5,
      "cacheReadPer1M": 0.05,
      "cacheWritePer1M": 0.6
    }
  }
}
```

2. 单价单位 = 每 1M token 的金额。计价口径：`未缓存输入 × inputPer1M + 缓存读 × cacheReadPer1M + 缓存写 × cacheWritePer1M + 输出 × outputPer1M`。
3. 没配单价的模型会列进 `missing`，面板上显示 `—`，摘要里也会标出来。**估算值一律显式标注「估算」。**

## 面板

左栏「Usage」入口（icon 📊）：

- 顶部：数据源文件名 + 记录条数 + 「刷新」（**不轮询**，打开读一次，手动刷新才重读）
- 三段区间纯文字数字：今日 / 近 7 天 / 近 30 天
- 按模型表格：模型名、调用次数、输入、输出、合计、缓存命中率（跟随区间切换：今日 / 7 天 / 30 天）
- 最近 10 次调用时间线：时间 / 模型 / token / 入出拆分 / 耗时 / Agent

## MCP 工具

```
usage_summary { "range": "today" | "7d" | "30d" }   // 默认 7d
```

返回纯文本摘要（三段区间 + 按模型 + 最近 10 次调用 + 按天），已启用估算时追加估算金额。

## 目录结构

```
plugin.json          MIR 插件清单（main / mainMain / engines / mcpServers / skills / rules）
scripts/build.mjs    vite(渲染进程) + esbuild(主进程 + MCP) 构建
src/shared/
  usage-model.js     纯聚合逻辑（无 fs / 无 electron，单测覆盖）
  usage-source.js    只读读取三类数据源（带 mtime+size 解析缓存）
  paths.js           数据目录 / userData 候选目录推导
  pricing.js         模型单价配置与估算（默认关）
  report.js          汇总入口（主进程 IPC 与 MCP 共用）
src/main/index.js    只读 IPC：usage:panel / usage:summary / usage:set-pricing-enabled
src/mcp/server.js    MCP Server（usage_summary）
src/renderer/        面板（Vue 组件 + 纯文字样式）
test/usage.test.mjs  node:test 单测（聚合 / 命中率 / 容错 / 空数据 / 数据源优先级 / 端到端）
```

## 开发

```bash
npm install
npm run check   # node --check 全量源码
npm test        # node:test 单测
npm run build   # 产出 main.js / main-main.js / mcp-server.js / mir.css
```

构建产物已在 `.gitignore` 中忽略，由 MIR 安装插件时执行 `npm run build`（或发布时附带产物）。

## 安全边界

- **只读**：绝不写 `mir-state.json` / `acp-usage-ledger.json` / `acp-token-stats.json`（单测与端到端烟测都做过源文件哈希校验）。
- 只写自己的插件数据目录：`usage-source.json`（userData 定位）与 `prices.json`（单价配置）。
- 不轮询：面板打开读一次 + 手动刷新；解析结果按 `(path, mtime, size)` 复用。
- 不外传账本明细（`cwd` / `sessionId` / 会话标题都不进摘要）。

## License

MIT
