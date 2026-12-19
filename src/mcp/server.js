/**
 * mir-usage MCP Server（只读）。
 *
 * 数据定位：环境变量 MIR_USAGE_DATA_DIR（= ${pluginDataDir}）→ 插件数据目录 →
 * 读 usage-source.json / 反推 userData → 找到 MIR 的用量账本。
 * 本进程只读文件，不写任何东西。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { homedir } from 'node:os';
import { collectUsage } from '../shared/report.js';
import { resolveDataDir } from '../shared/paths.js';
import { RANGE_IDS } from '../shared/usage-model.js';

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function errorResult(err) {
  return { isError: true, content: [{ type: 'text', text: `读取用量数据失败: ${err?.message || String(err)}` }] };
}

export function createUsageMcpServer({ dataDir = '', home = homedir(), env = process.env } = {}) {
  const server = new McpServer({ name: 'mir-usage', version: '0.1.0' });
  const pluginDataDir = dataDir || resolveDataDir({ env, home });

  server.tool(
    'usage_summary',
    '只读汇总 MIR 的 token 用量（数据来自 <userData>/acp-usage-ledger.json，缺失时回退 acp-token-stats.json）。返回纯文本：今日/近 7 天/近 30 天的调用次数、输入/输出/缓存命中/未缓存输入/思考 token、按模型分组表格、最近 10 次调用时间线；若用户在 prices.json 里开启并配置了模型单价，还会附上成本估算。',
    {
      range: z
        .enum(RANGE_IDS)
        .default('7d')
        .describe('统计范围：today=今日 / 7d=近 7 天 / 30d=近 30 天（默认 7d）')
    },
    async ({ range }) => {
      try {
        const payload = collectUsage({ dataDir: pluginDataDir, home, env, focusRange: range });
        if (!payload.found) {
          return textResult(
            [
              '未找到 MIR 用量数据源。',
              `候选数据目录: ${payload.source.dir || '（无）'}`,
              `已尝试的文件: ${payload.source.tried.join(', ') || '（无）'}`,
              payload.source.warnings.length ? `提示: ${payload.source.warnings.join('；')}` : '',
              '请确认 MIR 已产生过 ACP 用量，并让 mir-usage 插件主进程至少激活过一次（用于写入 usage-source.json）。'
            ]
              .filter(Boolean)
              .join('\n')
          );
        }
        return textResult(payload.text);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

const isEntryPoint = (() => {
  try {
    return process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  const server = createUsageMcpServer();
  await server.connect(new StdioServerTransport());
}
