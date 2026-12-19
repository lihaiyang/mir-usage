/**
 * mir-usage 纯聚合逻辑（无 fs / 无 electron 依赖，可直接单元测试）。
 *
 * 数据口径（与 MIR 主仓库 src/shared/usage.ts 保持一致）：
 * - `inputTokens`  = 未缓存输入 + 缓存读 + 缓存写（见 usageLedger.ts「input 侧」注释）
 * - `outputTokens` = 模型输出
 * - `cacheReadTokens` / `cacheWriteTokens` / `thinkingTokens` 可选
 * - 缓存命中率 = cacheReadTokens / inputTokens（inputTokens 为 0 时记 0）
 * - 调用次数 = 记录的 turns 之和（ledger 逐轮记录恒为 1；legacy 聚合记录为历史轮次数）
 */

export const RANGE_IDS = ['today', '7d', '30d'];
export const RANGE_DAYS = { today: 1, '7d': 7, '30d': 30 };
export const DEFAULT_RANGE = '7d';
export const RECENT_LIMIT = 10;
export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 参与求和的数值字段 */
export const ADDITIVE_FIELDS = [
  'turns',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'thinkingTokens',
  'uncachedInputTokens',
  'totalTokens',
  'durationMs'
];

export function nonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 校验 `YYYY-MM-DD` 是否是真实存在的日历日 */
export function isDateKey(value) {
  if (typeof value !== 'string' || !DATE_KEY_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** 本地时区的 `YYYY-MM-DD`（与 MIR 落盘的 date 口径一致：本地日） */
export function localDateKey(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function normalizeRange(range) {
  return RANGE_IDS.includes(range) ? range : DEFAULT_RANGE;
}

export function normalizeCost(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { amount: raw, currency: 'USD' } : null;
  }
  if (typeof raw === 'object') {
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount)) return null;
    const currency =
      typeof raw.currency === 'string' && raw.currency.trim() ? raw.currency.trim().toUpperCase() : 'USD';
    return { amount, currency };
  }
  return null;
}

/**
 * 把来源各异的原始记录规范化为统一结构。
 * 字段缺失 / 类型异常一律按 0 兜底；连日期都推不出来的记录返回 null（无法归入任何时间窗口）。
 */
export function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const atRaw = Number(raw.at ?? raw.updatedAt ?? raw.ts ?? raw.time);
  const at = Number.isFinite(atRaw) && atRaw > 0 ? Math.floor(atRaw) : 0;

  let date = isDateKey(raw.date) ? raw.date : '';
  if (!date && at) date = localDateKey(at);
  if (!date) return null;

  const inputTokens = nonNegInt(raw.inputTokens ?? raw.input ?? raw.promptTokens);
  const outputTokens = nonNegInt(raw.outputTokens ?? raw.output ?? raw.completionTokens);
  const cacheReadTokens = nonNegInt(
    raw.cacheReadTokens ?? raw.cacheReadInputTokens ?? raw.cachedTokens ?? raw.cacheRead
  );
  const cacheWriteTokens = nonNegInt(
    raw.cacheWriteTokens ?? raw.cacheCreationInputTokens ?? raw.cacheWrite
  );
  const thinkingTokens = nonNegInt(raw.thinkingTokens ?? raw.reasoningTokens);

  const turnsRaw = raw.turns === undefined || raw.turns === null ? 1 : nonNegInt(raw.turns);

  return {
    at,
    date,
    modelId: String(raw.modelId ?? raw.model ?? '').trim() || 'unknown',
    agentId: typeof raw.agentId === 'string' ? raw.agentId : '',
    agentName: typeof raw.agentName === 'string' ? raw.agentName : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    role: typeof raw.role === 'string' ? raw.role : '',
    usageSource: typeof raw.usageSource === 'string' ? raw.usageSource : '',
    turns: turnsRaw,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    thinkingTokens,
    totalTokens: inputTokens + outputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
    durationMs: nonNegInt(raw.durationMs ?? raw.duration),
    cost: normalizeCost(raw.cost)
  };
}

export function normalizeRecords(records) {
  const out = [];
  if (!Array.isArray(records)) return out;
  for (const raw of records) {
    const rec = normalizeRecord(raw);
    if (rec) out.push(rec);
  }
  return out;
}

export function cacheHitRate(inputTokens, cacheReadTokens) {
  const input = nonNegInt(inputTokens);
  if (!input) return 0;
  const hit = Math.min(nonNegInt(cacheReadTokens), input);
  return hit / input;
}

function roundMicro(x) {
  return Math.round(x * 1e6) / 1e6;
}

function emptyBucket() {
  const bucket = {};
  for (const f of ADDITIVE_FIELDS) bucket[f] = 0;
  bucket.cost = {};
  return bucket;
}

function addInto(bucket, rec) {
  for (const f of ADDITIVE_FIELDS) bucket[f] += rec[f] || 0;
  if (rec.cost) {
    const cur = bucket.cost[rec.cost.currency] || 0;
    bucket.cost[rec.cost.currency] = roundMicro(cur + rec.cost.amount);
  }
}

function finalizeBucket(bucket) {
  return {
    ...bucket,
    cacheHitRate: cacheHitRate(bucket.inputTokens, bucket.cacheReadTokens)
  };
}

/** 聚合一组记录的总量 */
export function aggregate(records) {
  const bucket = emptyBucket();
  for (const rec of records || []) addInto(bucket, rec);
  return finalizeBucket(bucket);
}

/** 按天聚合，返回按日期升序的数组 */
export function aggregateByDay(records) {
  const map = new Map();
  for (const rec of records || []) {
    let bucket = map.get(rec.date);
    if (!bucket) {
      bucket = emptyBucket();
      map.set(rec.date, bucket);
    }
    addInto(bucket, rec);
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, bucket]) => ({ date, ...finalizeBucket(bucket) }));
}

/** 按模型聚合，返回按 totalTokens 降序的数组 */
export function aggregateByModel(records) {
  const map = new Map();
  for (const rec of records || []) {
    let entry = map.get(rec.modelId);
    if (!entry) {
      entry = { bucket: emptyBucket(), firstAt: rec.at || 0, lastAt: rec.at || 0 };
      map.set(rec.modelId, entry);
    }
    addInto(entry.bucket, rec);
    if (rec.at) {
      if (!entry.firstAt || rec.at < entry.firstAt) entry.firstAt = rec.at;
      if (rec.at > entry.lastAt) entry.lastAt = rec.at;
    }
  }
  return [...map.entries()]
    .map(([modelId, entry]) => ({
      modelId,
      ...finalizeBucket(entry.bucket),
      firstAt: entry.firstAt,
      lastAt: entry.lastAt
    }))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      if (b.turns !== a.turns) return b.turns - a.turns;
      return a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0;
    });
}

function shiftDays(now, deltaDays) {
  const d = new Date(Number(now));
  if (Number.isNaN(d.getTime())) return Number(now);
  d.setHours(12, 0, 0, 0); // 固定在正午，避开夏令时边界
  d.setDate(d.getDate() + deltaDays);
  return d.getTime();
}

/** 时间窗口（含今天在内往前 days 天） */
export function rangeWindow(range, now = Date.now()) {
  const id = normalizeRange(range);
  const days = RANGE_DAYS[id];
  return {
    range: id,
    days,
    fromDate: localDateKey(shiftDays(now, -(days - 1))),
    toDate: localDateKey(now)
  };
}

export function filterByWindow(records, win) {
  return (records || []).filter((rec) => rec.date >= win.fromDate && rec.date <= win.toDate);
}

/**
 * 汇总整份快照：三段窗口（today / 7d / 30d）+ 最近 N 次调用时间线。
 * 入参可以是原始记录（会自动 normalize）或已规范化记录。
 */
export function buildSummary(records, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const recentLimit = nonNegInt(options.recentLimit) || RECENT_LIMIT;
  const normalized = normalizeRecords(records);

  const ranges = {};
  for (const id of RANGE_IDS) {
    const win = rangeWindow(id, now);
    const inWindow = filterByWindow(normalized, win);
    ranges[id] = {
      ...win,
      totals: aggregate(inWindow),
      byDay: aggregateByDay(inWindow),
      byModel: aggregateByModel(inWindow)
    };
  }

  const recent = [...normalized]
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, recentLimit)
    .map((rec) => ({
      at: rec.at,
      date: rec.date,
      modelId: rec.modelId,
      agentId: rec.agentId,
      agentName: rec.agentName,
      turns: rec.turns,
      inputTokens: rec.inputTokens,
      outputTokens: rec.outputTokens,
      cacheReadTokens: rec.cacheReadTokens,
      thinkingTokens: rec.thinkingTokens,
      totalTokens: rec.totalTokens,
      durationMs: rec.durationMs
    }));

  return {
    generatedAt: now,
    recordCount: normalized.length,
    ranges,
    recent
  };
}

/* ----------------------------- 文本格式化 ----------------------------- */

export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1e6) return `${(v / 1000).toFixed(1)}k`;
  if (v < 1e9) return `${(v / 1e6).toFixed(2)}M`;
  return `${(v / 1e9).toFixed(2)}B`;
}

export function formatPercent(ratio) {
  const v = Number(ratio);
  if (!Number.isFinite(v) || v <= 0) return '0%';
  return `${(v * 100).toFixed(1)}%`;
}

export function formatDuration(ms) {
  const v = Number(ms) || 0;
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  return `${Math.floor(v / 60_000)}m${Math.round((v % 60_000) / 1000)}s`;
}

/** 成本 map（{ USD: 1.23 }）转文本，空则返回 '' */
export function formatCostMap(cost) {
  if (!cost || typeof cost !== 'object') return '';
  const parts = Object.entries(cost)
    .filter(([, amount]) => Number(amount) > 0)
    .map(([currency, amount]) => `${currency} ${Number(amount).toFixed(4)}`);
  return parts.join(' + ');
}

function stamp(ts) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime()) || !ts) return '--';
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const RANGE_LABELS = { today: '今日', '7d': '近 7 天', '30d': '近 30 天' };

/**
 * 生成纯文本摘要（MCP 工具与面板「复制/文本视图」共用）。
 * @param {object} summary buildSummary 的返回值
 * @param {object} [options] { sourceName, estimates: { [range]: {amount,currency} } }
 */
export function buildSummaryText(summary, options = {}) {
  const lines = [];
  const sourceName = options.sourceName || '';
  const headBits = [`记录 ${summary.recordCount} 条`];
  if (sourceName) headBits.unshift(`数据源 ${sourceName}`);
  lines.push(`MIR Token 用量 · ${headBits.join(' · ')} · 生成于 ${stamp(summary.generatedAt)}`);
  lines.push('');

  for (const id of RANGE_IDS) {
    const block = summary.ranges[id];
    const t = block.totals;
    const span = block.fromDate === block.toDate ? block.fromDate : `${block.fromDate}~${block.toDate}`;
    const parts = [
      `${t.turns} 次调用`,
      `输入 ${formatTokens(t.inputTokens)}`,
      `输出 ${formatTokens(t.outputTokens)}`,
      `合计 ${formatTokens(t.totalTokens)}`,
      `缓存命中 ${formatPercent(t.cacheHitRate)}（${formatTokens(t.cacheReadTokens)}）`,
      `未缓存输入 ${formatTokens(t.uncachedInputTokens)}`
    ];
    if (t.thinkingTokens > 0) parts.push(`思考 ${formatTokens(t.thinkingTokens)}`);
    if (t.cacheWriteTokens > 0) parts.push(`缓存写 ${formatTokens(t.cacheWriteTokens)}`);
    const costText = formatCostMap(t.cost);
    if (costText) parts.push(`成本 ${costText}`);
    const est = options.estimates?.[id];
    if (est && Number(est.amount) > 0) parts.push(`估算 ${est.currency} ${Number(est.amount).toFixed(4)}`);
    lines.push(`【${RANGE_LABELS[id]} ${span}】`);
    lines.push(`  ${parts.join(' · ')}`);
  }

  const focus = normalizeRange(options.focusRange || '7d');
  const models = summary.ranges[focus].byModel;
  lines.push('');
  lines.push(`按模型（${RANGE_LABELS[focus]}，${models.length} 个）`);
  if (!models.length) {
    lines.push('  （无记录）');
  } else {
    for (const m of models) {
      const row = [
        `${m.turns} 次`,
        `输入 ${formatTokens(m.inputTokens)}`,
        `输出 ${formatTokens(m.outputTokens)}`,
        `合计 ${formatTokens(m.totalTokens)}`,
        `缓存命中 ${formatPercent(m.cacheHitRate)}`
      ];
      if (m.thinkingTokens > 0) row.push(`思考 ${formatTokens(m.thinkingTokens)}`);
      const costText = formatCostMap(m.cost);
      if (costText) row.push(`成本 ${costText}`);
      lines.push(`  ${m.modelId}  ${row.join(' · ')}`);
    }
  }

  lines.push('');
  lines.push(`最近 ${summary.recent.length} 次调用`);
  if (!summary.recent.length) {
    lines.push('  （无记录）');
  } else {
    for (const rec of summary.recent) {
      lines.push(
        `  ${stamp(rec.at)}  ${rec.modelId}  ${formatTokens(rec.totalTokens)} tok` +
          `（入 ${formatTokens(rec.inputTokens)} / 出 ${formatTokens(rec.outputTokens)}）` +
          `  ${formatDuration(rec.durationMs)}${rec.agentName ? `  ${rec.agentName}` : ''}`
      );
    }
  }

  const days = summary.ranges['30d'].byDay;
  if (days.length) {
    lines.push('');
    lines.push('按天（近 30 天，最多 10 天）');
    for (const day of days.slice(-10)) {
      lines.push(
        `  ${day.date}  ${day.turns} 次  ${formatTokens(day.totalTokens)} tok  缓存命中 ${formatPercent(day.cacheHitRate)}`
      );
    }
  }

  return lines.join('\n');
}
