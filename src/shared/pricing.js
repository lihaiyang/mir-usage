/**
 * 可选的模型单价估算（默认关闭）。
 *
 * 数据源 `<userData>/acp-usage-ledger.json` 里 `cost` 字段目前上游恒为 null，
 * 所以默认只报 token；用户可以在 `<pluginDataDir>/prices.json` 里自己填模型单价，
 * 把 `enabled` 改成 true 后，面板与 MCP 摘要会额外给出估算金额。
 *
 * 计价口径（与 usage-model 的 token 口径对齐）：
 *   未缓存输入 × inputPer1M + 缓存读 × cacheReadPer1M + 缓存写 × cacheWritePer1M + 输出 × outputPer1M
 * 单价单位统一为「每 1M token 的金额」，货币由 `currency` 决定（默认 USD）。
 */
import { readFileSync } from 'node:fs';

export const PRICING_VERSION = 1;

export const PRICING_TEMPLATE = {
  _comment:
    '把 enabled 改成 true 即可开启成本估算；models 的键是模型 id（MCP 摘要 / 面板里显示的模型名），单价 = 每 1M token 的金额。',
  enabled: false,
  currency: 'USD',
  models: {
    'provider/model-id': {
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0
    }
  }
};

function priceNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function normalizePricing(raw) {
  const out = { enabled: false, currency: 'USD', models: {} };
  if (!raw || typeof raw !== 'object') return out;
  out.enabled = raw.enabled === true;
  if (typeof raw.currency === 'string' && raw.currency.trim()) {
    out.currency = raw.currency.trim().toUpperCase();
  }
  const models = raw.models && typeof raw.models === 'object' ? raw.models : {};
  for (const [modelId, price] of Object.entries(models)) {
    const id = String(modelId || '').trim();
    if (!id || !price || typeof price !== 'object') continue;
    const entry = {
      inputPer1M: priceNumber(price.inputPer1M),
      outputPer1M: priceNumber(price.outputPer1M),
      cacheReadPer1M: priceNumber(price.cacheReadPer1M),
      cacheWritePer1M: priceNumber(price.cacheWritePer1M)
    };
    if (entry.inputPer1M + entry.outputPer1M + entry.cacheReadPer1M + entry.cacheWritePer1M <= 0) continue;
    out.models[id] = entry;
  }
  return out;
}

/** 只读解析 prices.json；文件不存在或损坏时返回默认（关闭）配置 */
export function readPricing(file) {
  try {
    const text = readFileSync(file, 'utf8');
    return normalizePricing(JSON.parse(text));
  } catch {
    return normalizePricing(null);
  }
}

/** 单个模型桶的估算金额 */
export function estimateBucket(bucket, price) {
  if (!bucket || !price) return 0;
  const amount =
    (Number(bucket.uncachedInputTokens) || 0) / 1e6 * price.inputPer1M +
    (Number(bucket.cacheReadTokens) || 0) / 1e6 * price.cacheReadPer1M +
    (Number(bucket.cacheWriteTokens) || 0) / 1e6 * price.cacheWritePer1M +
    (Number(bucket.outputTokens) || 0) / 1e6 * price.outputPer1M;
  return Math.round(amount * 1e6) / 1e6;
}

/**
 * 对一组「按模型聚合」的行做估算。
 * @returns {{amount:number,currency:string,missing:string[]}|null} 未开启估算时返回 null
 */
export function estimateModels(byModel, pricing) {
  if (!pricing || !pricing.enabled) return null;
  const currency = pricing.currency || 'USD';
  let amount = 0;
  const missing = [];
  for (const row of byModel || []) {
    const price = pricing.models[row.modelId];
    if (!price) {
      if ((Number(row.totalTokens) || 0) > 0) missing.push(row.modelId);
      continue;
    }
    amount += estimateBucket(row, price);
  }
  return { amount: Math.round(amount * 1e6) / 1e6, currency, missing };
}
