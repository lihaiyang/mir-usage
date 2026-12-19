/**
 * mir-usage 主进程入口。
 *
 * 只做三件事：
 * 1. 把「当前 MIR 的 userData 在哪」写进插件数据目录的 usage-source.json（供 MCP Server 兜底定位）；
 * 2. 注册只读 IPC（usage:panel / usage:summary），面板打开时读一次，不轮询；
 * 3. 允许用户在插件数据目录里开启/关闭模型单价估算（prices.json，默认关）。
 *
 * 硬约束：**绝不写 MIR 的任何状态文件**（mir-state.json / acp-usage-ledger.json / acp-token-stats.json 全程只读）。
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { collectUsage } from '../shared/report.js';
import { PLUGIN_ID, PRICING_FILE, SOURCE_CONFIG_FILE, resolveDataDir } from '../shared/paths.js';
import { PRICING_TEMPLATE, normalizePricing } from '../shared/pricing.js';
import { clearSourceCache } from '../shared/usage-source.js';
import { normalizeRange } from '../shared/usage-model.js';

let active = null;

function wrap(fn) {
  return async (...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}

function writeSourceConfig({ dataDir, home, userData, logger }) {
  if (!userData) return;
  const payload = `${JSON.stringify({ userData, updatedAt: Date.now() }, null, 2)}\n`;
  const targets = [];
  if (dataDir) targets.push(join(dataDir, SOURCE_CONFIG_FILE));
  if (home && existsSync(join(home, '.mir'))) {
    targets.push(join(home, '.mir', 'plugins-data', PLUGIN_ID, SOURCE_CONFIG_FILE));
  }
  for (const target of targets) {
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, payload, 'utf8');
    } catch (err) {
      logger?.warn?.(`[mir-usage] 写入 ${SOURCE_CONFIG_FILE} 失败: ${err?.message || err}`);
    }
  }
}

function ensurePricingTemplate(file) {
  if (!file || existsSync(file)) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(PRICING_TEMPLATE, null, 2)}\n`, 'utf8');
  } catch {
    // 模板写不出来不影响只读功能
  }
}

function setPricingEnabled(file, enabled) {
  if (!file) throw new Error('插件数据目录不可用');
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : { ...PRICING_TEMPLATE };
  base.enabled = enabled === true;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(base, null, 2)}\n`, 'utf8');
  return normalizePricing(base);
}

export async function activate(ctx) {
  const home = ctx?.paths?.home || homedir();
  const userData = ctx?.paths?.userData || '';
  const dataDir = resolveDataDir({ env: process.env, home, userData });

  writeSourceConfig({ dataDir, home, userData, logger: ctx?.logger });
  ensurePricingTemplate(dataDir ? join(dataDir, PRICING_FILE) : '');

  active = { ctx, dataDir, userData, home };

  const base = () => ({ dataDir, home, userData });

  ctx.ipc.registerHandler(
    'usage:panel',
    wrap(async (params = {}) => {
      if (params?.refresh) clearSourceCache();
      return collectUsage({ ...base(), focusRange: normalizeRange(params?.range) });
    })
  );

  ctx.ipc.registerHandler(
    'usage:summary',
    wrap(async (params = {}) => {
      const range = normalizeRange(params?.range);
      const payload = collectUsage({ ...base(), focusRange: range });
      const block = payload.summary.ranges[range];
      return {
        range,
        text: payload.text,
        found: payload.found,
        sourceFile: payload.source.file,
        totals: block.totals,
        byModel: block.byModel,
        recent: payload.summary.recent,
        estimate: payload.estimates[range]
      };
    })
  );

  ctx.ipc.registerHandler(
    'usage:set-pricing-enabled',
    wrap(async (enabled) =>
      setPricingEnabled(dataDir ? join(dataDir, PRICING_FILE) : '', enabled === true)
    )
  );

  ctx.logger?.info?.(
    `mir-usage 主进程已激活（数据目录: ${dataDir || '未解析'}${userData ? '' : '，userData 缺失'}）`
  );
}

export async function deactivate() {
  active = null;
  clearSourceCache();
}
