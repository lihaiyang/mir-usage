/**
 * 汇总入口：把「找数据源 → 聚合 → 单价估算 → 纯文本」串起来，
 * 供主进程 IPC（面板）与 MCP Server 共用，避免两处口径漂移。
 */
import { join } from 'node:path';
import { PRICING_FILE, resolveDataDir, resolveUserDataDirs } from './paths.js';
import { loadUsageSnapshot } from './usage-source.js';
import { RANGE_IDS, buildSummary, buildSummaryText, normalizeRange } from './usage-model.js';
import { estimateBucket, estimateModels, readPricing } from './pricing.js';

/**
 * @param {object} options
 * @param {string} [options.dataDir] 插件数据目录（主进程由 ctx.paths.userData 推导，MCP 由环境变量）
 * @param {string} [options.home]
 * @param {object} [options.env]
 * @param {number} [options.now]
 * @param {string} [options.focusRange]
 */
export function collectUsage(options = {}) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir({ env, home: options.home, userData: options.userData });
  const userDataDirs = resolveUserDataDirs({ dataDir, home: options.home, env });
  const snapshot = loadUsageSnapshot({ userDataDirs });
  const summary = buildSummary(snapshot.records, { now: options.now });

  const pricingFile = dataDir ? join(dataDir, PRICING_FILE) : '';
  const pricing = pricingFile ? readPricing(pricingFile) : { enabled: false, currency: 'USD', models: {} };

  const estimates = {};
  const modelEstimates = {};
  for (const id of RANGE_IDS) {
    const rows = summary.ranges[id].byModel;
    estimates[id] = estimateModels(rows, pricing);
    const map = {};
    if (estimates[id]) {
      for (const row of rows) {
        const price = pricing.models[row.modelId];
        if (price) map[row.modelId] = estimateBucket(row, price);
      }
    }
    modelEstimates[id] = map;
  }

  const focusRange = normalizeRange(options.focusRange);
  const text = buildSummaryText(summary, {
    sourceName: snapshot.sourceFile,
    focusRange,
    estimates
  });

  return {
    found: snapshot.found,
    source: {
      kind: snapshot.sourceKind,
      file: snapshot.sourceFile,
      dir: snapshot.sourceDir,
      records: snapshot.recordCount,
      mtimeMs: snapshot.mtimeMs,
      sizeBytes: snapshot.sizeBytes,
      warnings: snapshot.warnings,
      tried: snapshot.tried
    },
    pricing: {
      enabled: pricing.enabled === true,
      currency: pricing.currency,
      pricedModels: Object.keys(pricing.models).length,
      file: pricingFile
    },
    estimates,
    modelEstimates,
    focusRange,
    summary,
    text
  };
}
