/**
 * 用量数据源读取（**只读**，绝不写入 MIR 的任何状态文件）。
 *
 * 真实落盘结构（已在本机 MIR 0.3.15x 的 userData 目录核实）：
 *
 * 1. `<userData>/acp-usage-ledger.json` —— 首选，最细粒度（每轮一条）：
 *    { v: 1, records: UsageTurnRecord[], legacyBackfilledAt }
 *    字段：v / id / at / date / sessionId / agentId / agentName / modelId /
 *          turns / inputTokens / outputTokens / totalTokens / durationMs /
 *          usageSource('response'|'usage_update'|'none'|'legacy') /
 *          cacheReadTokens? / cacheWriteTokens? / thinkingTokens? /
 *          toolCount? / toolDurationMs? / turnIndex? / stopReason? /
 *          role? / origin? / taskId? / cwd? / cost(恒为 null)
 *
 * 2. `<userData>/acp-token-stats.json` —— 旧的「日期 × 会话 × 模型」聚合：
 *    { records: [{ date, agentId, agentName, modelId, sessionId, sessionTitle,
 *                  turns, inputTokens, outputTokens, durationMs, updatedAt }] }
 *    （无缓存/思考字段；ledger 已内含它的 legacy 回填，所以二者只取其一，避免重复计数）
 *
 * 3. `<userData>/mir-state.json` 的 `acp-token-stats` 键 —— 兜底（旧版 MIR 可能放在这里；
 *    当前版本该键不存在，仅作兼容）。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 单文件大小上限：超过就跳过（防止误读超大文件） */
export const MAX_SOURCE_BYTES = 32 * 1024 * 1024;

export const SOURCE_KINDS = [
  { kind: 'ledger', file: 'acp-usage-ledger.json' },
  { kind: 'tokenStats', file: 'acp-token-stats.json' },
  { kind: 'mirState', file: 'mir-state.json' }
];

/** 从已解析的 JSON 里取出记录数组（纯函数，便于测试） */
export function extractRecords(kind, parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  if (kind === 'mirState') {
    const holder = parsed['acp-token-stats'] ?? parsed.acpTokenStats;
    if (Array.isArray(holder)) return holder;
    if (holder && typeof holder === 'object' && Array.isArray(holder.records)) return holder.records;
    return [];
  }
  if (Array.isArray(parsed.records)) return parsed.records;
  if (Array.isArray(parsed)) return parsed;
  return [];
}

/** 解析缓存：按 (path, mtimeMs, size) 复用，避免面板重复打开时反复解析几百 KB 文件 */
const parseCache = new Map();
const CACHE_LIMIT = 8;

export function clearSourceCache() {
  parseCache.clear();
}

function parseFileCached(path, stat) {
  const cached = parseCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.size) {
    return { parsed: cached.parsed, reused: true };
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (parseCache.size >= CACHE_LIMIT) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  parseCache.set(path, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, parsed });
  return { parsed, reused: false };
}

/**
 * 在候选 userData 目录里找第一份「有记录」的用量数据源。
 * @param {{userDataDirs?: string[]}} options
 */
export function loadUsageSnapshot({ userDataDirs = [] } = {}) {
  const tried = [];
  const warnings = [];

  for (const dir of userDataDirs) {
    if (!dir) continue;
    for (const { kind, file } of SOURCE_KINDS) {
      const path = join(dir, file);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      tried.push(file);
      if (stat.size > MAX_SOURCE_BYTES) {
        warnings.push(`${file} 体积超限，已跳过`);
        continue;
      }
      let parsed;
      try {
        parsed = parseFileCached(path, stat).parsed;
      } catch {
        warnings.push(`${file} 解析失败（可能正在写入），已跳过`);
        continue;
      }
      const records = extractRecords(kind, parsed);
      if (!records.length) {
        warnings.push(`${file} 里没有用量记录`);
        continue;
      }
      return {
        found: true,
        sourceKind: kind,
        sourceFile: file,
        sourceDir: dir,
        records,
        recordCount: records.length,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        warnings,
        tried
      };
    }
  }

  return {
    found: false,
    sourceKind: '',
    sourceFile: '',
    sourceDir: '',
    records: [],
    recordCount: 0,
    mtimeMs: 0,
    sizeBytes: 0,
    warnings,
    tried
  };
}
