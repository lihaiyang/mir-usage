import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  aggregate,
  aggregateByDay,
  aggregateByModel,
  buildSummary,
  buildSummaryText,
  cacheHitRate,
  filterByWindow,
  formatPercent,
  formatTokens,
  isDateKey,
  localDateKey,
  normalizeCost,
  normalizeRange,
  normalizeRecord,
  rangeWindow
} from '../src/shared/usage-model.js';
import { extractRecords, loadUsageSnapshot, clearSourceCache } from '../src/shared/usage-source.js';
import { resolveDataDir, resolveUserDataDirs } from '../src/shared/paths.js';
import { estimateModels, normalizePricing } from '../src/shared/pricing.js';
import { collectUsage } from '../src/shared/report.js';

/* -------------------------------- fixtures -------------------------------- */

const T_DAY1 = new Date(2026, 11, 17, 9, 30, 0).getTime();
const T_DAY2 = new Date(2026, 11, 18, 9, 30, 0).getTime();
const T_DAY3 = new Date(2026, 11, 19, 9, 30, 0).getTime();
const T_OLD = new Date(2026, 9, 1, 9, 30, 0).getTime();
const NOW = new Date(2026, 11, 19, 10, 0, 0).getTime();

const FIXTURE = [
  {
    v: 1,
    at: T_DAY1,
    date: '2026-12-17',
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    modelId: 'vendor/model-a',
    turns: 1,
    inputTokens: 1000,
    outputTokens: 100,
    totalTokens: 1100,
    cacheReadTokens: 800,
    cacheWriteTokens: 100,
    thinkingTokens: 40,
    durationMs: 2000,
    usageSource: 'response',
    cost: null
  },
  {
    at: T_DAY1 + 3_600_000,
    date: '2026-12-17',
    modelId: 'vendor/model-a',
    turns: 1,
    inputTokens: 500,
    outputTokens: 50,
    usageSource: 'response'
  },
  {
    at: T_DAY2,
    date: '2026-12-18',
    modelId: 'vendor/model-b',
    turns: 2,
    inputTokens: 2000,
    outputTokens: 400,
    cacheReadTokens: 1900,
    usageSource: 'legacy'
  },
  {
    at: T_DAY3,
    date: '2026-12-19',
    modelId: 'vendor/model-b',
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    usageSource: 'none'
  },
  {
    at: T_OLD,
    date: '2026-10-01',
    modelId: 'vendor/model-c',
    turns: 3,
    inputTokens: 5000,
    outputTokens: 1000,
    usageSource: 'legacy'
  }
];

function normalized(records = FIXTURE) {
  return records.map((r) => normalizeRecord(r));
}

/* ------------------------------ 基础字段归一化 ------------------------------ */

test('normalizeRecord：标准 ledger 记录字段归一', () => {
  const rec = normalizeRecord(FIXTURE[0]);
  assert.equal(rec.date, '2026-12-17');
  assert.equal(rec.at, T_DAY1);
  assert.equal(rec.modelId, 'vendor/model-a');
  assert.equal(rec.turns, 1);
  assert.equal(rec.totalTokens, 1100);
  // input = 未缓存 + 缓存读 + 缓存写
  assert.equal(rec.uncachedInputTokens, 1000 - 800 - 100);
  assert.equal(rec.thinkingTokens, 40);
  assert.equal(rec.cost, null);
});

test('normalizeRecord：缺失字段容错（无 token / 无 turns / 异常类型）', () => {
  const bare = normalizeRecord({ date: '2026-12-19' });
  assert.equal(bare.turns, 1);
  assert.equal(bare.inputTokens, 0);
  assert.equal(bare.outputTokens, 0);
  assert.equal(bare.cacheReadTokens, 0);
  assert.equal(bare.thinkingTokens, 0);
  assert.equal(bare.modelId, 'unknown');
  assert.equal(bare.totalTokens, 0);

  const dirty = normalizeRecord({
    date: '2026-12-19',
    inputTokens: -5,
    outputTokens: 'abc',
    cacheReadTokens: 9999,
    cacheWriteTokens: null,
    turns: 0,
    durationMs: 'x'
  });
  assert.equal(dirty.inputTokens, 0);
  assert.equal(dirty.outputTokens, 0);
  assert.equal(dirty.uncachedInputTokens, 0, '未缓存输入不得为负');
  assert.equal(dirty.turns, 0, '显式 0 轮次保留');
  assert.equal(dirty.durationMs, 0);
});

test('normalizeRecord：source 缺 at 时用 updatedAt / date 反推日期', () => {
  const legacy = normalizeRecord({ date: '2026-12-18', updatedAt: T_DAY2, modelId: 'm', turns: 4 });
  assert.equal(legacy.at, T_DAY2);
  assert.equal(legacy.date, '2026-12-18');

  const onlyAt = normalizeRecord({ at: T_DAY3, modelId: 'm' });
  assert.equal(onlyAt.date, localDateKey(T_DAY3));
  assert.equal(onlyAt.date, '2026-12-19');
});

test('normalizeRecord：非法日期/无时间信息返回 null', () => {
  assert.equal(normalizeRecord({ date: '2026-13-99' }), null);
  assert.equal(normalizeRecord({ modelId: 'm', turns: 1 }), null);
  assert.equal(normalizeRecord(null), null);
  assert.equal(normalizeRecord('nope'), null);
  assert.equal(isDateKey('2026-02-30'), false);
  assert.equal(isDateKey('2026-12-19'), true);
});

test('normalizeCost：对象 / 数字 / 脏值', () => {
  assert.deepEqual(normalizeCost({ amount: 1.5, currency: 'usd' }), { amount: 1.5, currency: 'USD' });
  assert.deepEqual(normalizeCost(2), { amount: 2, currency: 'USD' });
  assert.equal(normalizeCost({ amount: 'x' }), null);
  assert.equal(normalizeCost(null), null);
});

/* -------------------------------- 缓存命中率 -------------------------------- */

test('cacheHitRate：正常 / 零输入 / 命中大于输入', () => {
  assert.equal(cacheHitRate(1000, 900), 0.9);
  assert.equal(cacheHitRate(0, 100), 0, '输入为 0 时命中率记 0');
  assert.equal(cacheHitRate(1000, 5000), 1, '命中数不超过输入');
  assert.equal(cacheHitRate(undefined, undefined), 0);
});

/* ------------------------------ 按天 / 按模型聚合 ------------------------------ */

test('aggregateByDay：按日期升序求和', () => {
  const days = aggregateByDay(normalized());
  assert.deepEqual(
    days.map((d) => d.date),
    ['2026-10-01', '2026-12-17', '2026-12-18', '2026-12-19']
  );

  const day17 = days.find((d) => d.date === '2026-12-17');
  assert.equal(day17.turns, 2);
  assert.equal(day17.inputTokens, 1500);
  assert.equal(day17.outputTokens, 150);
  assert.equal(day17.cacheReadTokens, 800);
  assert.equal(day17.cacheWriteTokens, 100);
  assert.equal(day17.thinkingTokens, 40);
  assert.equal(day17.totalTokens, 1650);
  assert.equal(day17.uncachedInputTokens, 600);
  assert.ok(Math.abs(day17.cacheHitRate - 800 / 1500) < 1e-9);

  const day19 = days.find((d) => d.date === '2026-12-19');
  assert.equal(day19.totalTokens, 0);
  assert.equal(day19.cacheHitRate, 0);
});

test('aggregateByModel：按 totalTokens 降序，命中率按模型算', () => {
  const models = aggregateByModel(normalized());
  assert.deepEqual(
    models.map((m) => m.modelId),
    ['vendor/model-c', 'vendor/model-b', 'vendor/model-a']
  );

  const a = models.find((m) => m.modelId === 'vendor/model-a');
  assert.equal(a.turns, 2);
  assert.equal(a.totalTokens, 1650);
  assert.equal(a.cacheReadTokens, 800);
  assert.equal(a.uncachedInputTokens, 600);
  assert.ok(Math.abs(a.cacheHitRate - 800 / 1500) < 1e-9);

  const b = models.find((m) => m.modelId === 'vendor/model-b');
  assert.equal(b.turns, 3, 'legacy 聚合记录的 turns=2 也累加');
  assert.ok(Math.abs(b.cacheHitRate - 1900 / 2000) < 1e-9);
  assert.equal(b.firstAt, T_DAY2);
  assert.equal(b.lastAt, T_DAY3);
});

test('aggregate：成本字段按货币汇总；无成本记录时为空对象', () => {
  const withCost = [
    normalizeRecord({ date: '2026-12-18', modelId: 'm', inputTokens: 10, outputTokens: 5, cost: { amount: 0.25, currency: 'USD' } }),
    normalizeRecord({ date: '2026-12-18', modelId: 'm', inputTokens: 10, outputTokens: 5, cost: { amount: 0.5, currency: 'USD' } })
  ];
  const total = aggregate(withCost);
  assert.deepEqual(total.cost, { USD: 0.75 });
  assert.equal(total.totalTokens, 30);

  const noCost = aggregate(normalized());
  assert.deepEqual(noCost.cost, {});
});

/* --------------------------------- 时间窗口 --------------------------------- */

test('rangeWindow：today / 7d / 30d 的日期边界', () => {
  assert.deepEqual(rangeWindow('today', NOW), {
    range: 'today',
    days: 1,
    fromDate: '2026-12-19',
    toDate: '2026-12-19'
  });
  assert.deepEqual(rangeWindow('7d', NOW), {
    range: '7d',
    days: 7,
    fromDate: '2026-12-13',
    toDate: '2026-12-19'
  });
  assert.deepEqual(rangeWindow('30d', NOW), {
    range: '30d',
    days: 30,
    fromDate: '2026-11-20',
    toDate: '2026-12-19'
  });
  assert.equal(rangeWindow('bogus', NOW).range, '7d', '未知区间回退到 7d');
  assert.equal(normalizeRange(undefined), '7d');
});

test('filterByWindow：窗口内记录被正确筛出', () => {
  const recs = normalized();
  const week = filterByWindow(recs, rangeWindow('7d', NOW));
  assert.equal(week.length, 4);
  assert.equal(week.reduce((s, r) => s + r.turns, 0), 5);
  assert.equal(week.reduce((s, r) => s + r.inputTokens, 0), 3500);
  assert.equal(week.reduce((s, r) => s + r.outputTokens, 0), 550);
  assert.equal(week.reduce((s, r) => s + r.cacheReadTokens, 0), 2700);

  const month = filterByWindow(recs, rangeWindow('30d', NOW));
  assert.equal(month.length, 4, '10-01 的记录不在近 30 天内');

  const today = filterByWindow(recs, rangeWindow('today', NOW));
  assert.equal(today.length, 1);
  assert.equal(today[0].modelId, 'vendor/model-b');
});

/* ---------------------------------- 空数据 ---------------------------------- */

test('buildSummary：空数据不炸，全部归零', () => {
  const summary = buildSummary([], { now: NOW });
  assert.equal(summary.recordCount, 0);
  assert.deepEqual(summary.recent, []);
  for (const id of ['today', '7d', '30d']) {
    const block = summary.ranges[id];
    assert.equal(block.totals.turns, 0);
    assert.equal(block.totals.totalTokens, 0);
    assert.equal(block.totals.cacheHitRate, 0);
    assert.deepEqual(block.totals.cost, {});
    assert.deepEqual(block.byDay, []);
    assert.deepEqual(block.byModel, []);
  }
  const text = buildSummaryText(summary, { sourceName: '' });
  assert.match(text, /MIR Token 用量/);
  assert.match(text, /（无记录）/);
});

test('buildSummary：非数组 / 全脏数据入参也不炸', () => {
  assert.equal(buildSummary(null, { now: NOW }).recordCount, 0);
  assert.equal(buildSummary([{ nope: true }, 3, 'x'], { now: NOW }).recordCount, 0);
});

/* ------------------------------ 时间线 & 文本摘要 ------------------------------ */

test('buildSummary：最近 10 次调用按时间倒序且截断', () => {
  const many = [];
  for (let i = 0; i < 15; i += 1) {
    many.push({
      at: T_DAY2 + i * 1000,
      date: '2026-12-18',
      modelId: `m-${i}`,
      turns: 1,
      inputTokens: 100 * (i + 1),
      outputTokens: 10
    });
  }
  const summary = buildSummary(many, { now: NOW });
  assert.equal(summary.recent.length, 10);
  assert.equal(summary.recent[0].modelId, 'm-14');
  assert.equal(summary.recent[9].modelId, 'm-5');
  assert.equal(summary.recent[0].totalTokens, 100 * 15 + 10);
});

test('buildSummaryText：包含三段区间、模型表与时间线', () => {
  const summary = buildSummary(FIXTURE, { now: NOW });
  const text = buildSummaryText(summary, { sourceName: 'acp-usage-ledger.json' });
  assert.match(text, /数据源 acp-usage-ledger\.json · 记录 5 条/);
  assert.match(text, /【今日 2026-12-19】/);
  assert.match(text, /【近 7 天 2026-12-13~2026-12-19】/);
  assert.match(text, /【近 30 天 2026-11-20~2026-12-19】/);
  assert.match(text, /5 次调用 · 输入 3\.5k · 输出 550 · 合计 4\.0k/);
  assert.match(text, /缓存命中 77\.1%/);
  assert.match(text, /未缓存输入 700/);
  assert.match(text, /思考 40/);
  assert.match(text, /vendor\/model-b {2}3 次 · 输入 2\.0k/);
  assert.match(text, /最近 5 次调用/, '时间线标题按实际条数展示');
  assert.match(text, /按天（近 30 天，最多 10 天）/);
});

test('文本格式化：token / 百分比', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1000), '1.0k');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(formatTokens(1233597), '1.23M');
  assert.equal(formatPercent(0), '0%');
  assert.equal(formatPercent(0.771428), '77.1%');
  assert.equal(formatPercent(undefined), '0%');
});

/* ------------------------------ 单价估算（默认关） ------------------------------ */

test('normalizePricing：默认关闭、脏值过滤、单价全 0 的模型被丢弃', () => {
  const off = normalizePricing(null);
  assert.equal(off.enabled, false);
  assert.deepEqual(off.models, {});

  const dirty = normalizePricing({
    enabled: 'yes',
    currency: 'cny',
    models: {
      'a/b': { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0, cacheWritePer1M: 0 },
      'zero/zero': { inputPer1M: 0, outputPer1M: 0 },
      '': { inputPer1M: 1 },
      bad: null
    }
  });
  assert.equal(dirty.enabled, false, '非布尔 true 不算开启');
  assert.equal(dirty.currency, 'CNY');
  assert.deepEqual(Object.keys(dirty.models), ['a/b']);
  assert.equal(dirty.models['a/b'].inputPer1M, 1);
});

test('estimateModels：关闭时返回 null；开启时按未缓存输入/缓存/输出计费', () => {
  const models = aggregateByModel(
    filterByWindow(normalized(), rangeWindow('7d', NOW))
  );

  const off = normalizePricing({ enabled: false, models: { 'vendor/model-a': { inputPer1M: 1 } } });
  assert.equal(estimateModels(models, off), null);

  const on = normalizePricing({
    enabled: true,
    currency: 'USD',
    models: {
      'vendor/model-a': { inputPer1M: 2, outputPer1M: 4, cacheReadPer1M: 0.5, cacheWritePer1M: 1 },
      'vendor/model-b': { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0.25 }
    }
  });
  const est = estimateModels(models, on);
  assert.equal(est.currency, 'USD');
  assert.deepEqual(est.missing, []);

  // model-a: 未缓存 600 * 2/1e6 + 缓存读 800 * 0.5/1e6 + 缓存写 100 * 1/1e6 + 输出 150 * 4/1e6
  const a = 600 * 2 / 1e6 + 800 * 0.5 / 1e6 + 100 * 1 / 1e6 + 150 * 4 / 1e6;
  // model-b: 未缓存 100 * 1/1e6 + 缓存读 1900 * 0.25/1e6 + 输出 400 * 2/1e6
  const b = 100 * 1 / 1e6 + 1900 * 0.25 / 1e6 + 400 * 2 / 1e6;
  assert.ok(Math.abs(est.amount - (a + b)) < 1e-9, `实际 ${est.amount} 期望 ${a + b}`);

  const partial = normalizePricing({ enabled: true, models: { 'vendor/model-a': { inputPer1M: 2 } } });
  const est2 = estimateModels(models, partial);
  assert.deepEqual(est2.missing, ['vendor/model-b']);
});

/* -------------------------------- 数据源读取 -------------------------------- */

async function tempDir(prefix = 'mir-usage-') {
  return mkdtemp(join(tmpdir(), prefix));
}

test('extractRecords：ledger / tokenStats / mirState 三种结构', () => {
  assert.deepEqual(extractRecords('ledger', { v: 1, records: [{ at: 1 }] }), [{ at: 1 }]);
  assert.deepEqual(extractRecords('tokenStats', { records: [{ date: '2026-12-18' }] }), [{ date: '2026-12-18' }]);
  assert.deepEqual(extractRecords('mirState', { 'acp-token-stats': { records: [{ a: 1 }] } }), [{ a: 1 }]);
  assert.deepEqual(extractRecords('mirState', { 'acp-token-stats': [{ a: 2 }] }), [{ a: 2 }]);
  assert.deepEqual(extractRecords('mirState', { projects: [] }), [], 'mir-state 里没有用量键时返回空');
  assert.deepEqual(extractRecords('ledger', null), []);
  assert.deepEqual(extractRecords('ledger', { records: 'nope' }), []);
});

test('loadUsageSnapshot：优先 ledger，其次 token-stats，再兜底 mir-state', async () => {
  clearSourceCache();
  const dir = await tempDir();
  try {
    // 1. 三个文件都在 → 取 ledger（避免与 legacy 回填重复计数）
    await writeFile(
      join(dir, 'acp-usage-ledger.json'),
      JSON.stringify({ v: 1, records: [{ at: T_DAY3, date: '2026-12-19', modelId: 'm', turns: 1, inputTokens: 5 }] })
    );
    await writeFile(
      join(dir, 'acp-token-stats.json'),
      JSON.stringify({ records: [{ date: '2026-12-18', modelId: 'm', turns: 9, inputTokens: 999 }] })
    );
    await writeFile(
      join(dir, 'mir-state.json'),
      JSON.stringify({ projects: [], 'acp-token-stats': { records: [{ date: '2026-12-17', turns: 7 }] } })
    );
    const snap = loadUsageSnapshot({ userDataDirs: [dir] });
    assert.equal(snap.found, true);
    assert.equal(snap.sourceKind, 'ledger');
    assert.equal(snap.sourceFile, 'acp-usage-ledger.json');
    assert.equal(snap.recordCount, 1);
    assert.equal(snap.records[0].inputTokens, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadUsageSnapshot：ledger 损坏时降级到 token-stats，并给出提示', async () => {
  clearSourceCache();
  const dir = await tempDir();
  try {
    await writeFile(join(dir, 'acp-usage-ledger.json'), '{ broken json');
    await writeFile(
      join(dir, 'acp-token-stats.json'),
      JSON.stringify({
        records: [
          {
            date: '2026-12-18',
            agentId: 'mir-harness',
            agentName: 'MIR Harness',
            modelId: 'vendor/model-b',
            sessionId: 's1',
            turns: 3,
            inputTokens: 200,
            outputTokens: 20,
            durationMs: 1000,
            updatedAt: T_DAY2
          }
        ]
      })
    );
    const snap = loadUsageSnapshot({ userDataDirs: [dir] });
    assert.equal(snap.found, true);
    assert.equal(snap.sourceKind, 'tokenStats');
    assert.equal(snap.recordCount, 1);
    assert.ok(snap.warnings.some((w) => w.includes('解析失败')));

    const rec = normalizeRecord(snap.records[0]);
    assert.equal(rec.at, T_DAY2, 'token-stats 用 updatedAt 当时间');
    assert.equal(rec.turns, 3);
    assert.equal(rec.totalTokens, 220);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadUsageSnapshot：空目录 / 空记录文件返回未找到', async () => {
  clearSourceCache();
  const dir = await tempDir();
  try {
    let snap = loadUsageSnapshot({ userDataDirs: [dir] });
    assert.equal(snap.found, false);
    assert.equal(snap.recordCount, 0);
    assert.deepEqual(snap.records, []);
    assert.deepEqual(snap.tried, []);

    await writeFile(join(dir, 'acp-usage-ledger.json'), JSON.stringify({ v: 1, records: [] }));
    snap = loadUsageSnapshot({ userDataDirs: [dir] });
    assert.equal(snap.found, false);
    assert.deepEqual(snap.tried, ['acp-usage-ledger.json']);
    assert.ok(snap.warnings.some((w) => w.includes('没有用量记录')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------ 路径解析（不写死路径） ------------------------------ */

test('resolveDataDir：环境变量优先，其次 userData 约定，其次 home 兜底', () => {
  assert.equal(resolveDataDir({ env: { MIR_USAGE_DATA_DIR: '/tmp/x' }, home: '/home/u' }), '/tmp/x');
  assert.equal(resolveDataDir({ env: {}, userData: '/data/app' }), join('/data/app', 'plugin-data', 'mir-usage'));
  assert.equal(resolveDataDir({ env: {}, home: '/home/u' }), join('/home/u', '.mir', 'plugins-data', 'mir-usage'));
  assert.equal(resolveDataDir({ env: {} }), '');
});

test('resolveUserDataDirs：从 plugin-data 目录反推 userData，并读 usage-source.json 兜底', async () => {
  const home = await tempDir('mir-usage-home-');
  try {
    const userData = join(home, 'appData');
    const dataDir = join(userData, 'plugin-data', 'mir-usage');
    await mkdir(dataDir, { recursive: true });

    const derived = resolveUserDataDirs({ dataDir, home, env: {} });
    assert.equal(derived[0], userData, '由 <userData>/plugin-data/<id> 反推');

    // 换一个不是 plugin-data 约定的 dataDir，靠 usage-source.json 兜底
    const altHome = join(home, '.mir', 'plugins-data', 'mir-usage');
    await mkdir(altHome, { recursive: true });
    await writeFile(join(altHome, 'usage-source.json'), JSON.stringify({ userData }));
    const viaConfig = resolveUserDataDirs({ dataDir: altHome, home, env: {} });
    assert.ok(viaConfig.includes(userData));

    const withEnv = resolveUserDataDirs({ dataDir, home, env: { MIR_USAGE_USER_DATA: '/explicit' } });
    assert.equal(withEnv[0], '/explicit', '显式环境变量优先');
    assert.ok(withEnv.includes(userData));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

/* --------------------------------- 端到端 --------------------------------- */

test('collectUsage：从 userData 账本聚合 + 单价估算 + 文本摘要', async () => {
  clearSourceCache();
  const home = await tempDir('mir-usage-e2e-');
  const userData = join(home, 'appData');
  const dataDir = join(home, '.mir', 'plugins-data', 'mir-usage');
  try {
    await mkdir(join(userData, 'plugin-data', 'mir-usage'), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(userData, 'acp-usage-ledger.json'), JSON.stringify({ v: 1, records: FIXTURE }));
    await writeFile(join(dataDir, 'usage-source.json'), JSON.stringify({ userData }));
    await writeFile(
      join(dataDir, 'prices.json'),
      JSON.stringify({
        enabled: true,
        currency: 'USD',
        models: { 'vendor/model-a': { inputPer1M: 1, outputPer1M: 1, cacheReadPer1M: 1 } }
      })
    );

    const payload = collectUsage({ dataDir, home, env: {}, now: NOW, focusRange: '7d' });
    assert.equal(payload.found, true);
    assert.equal(payload.source.file, 'acp-usage-ledger.json');
    assert.equal(payload.source.records, 5);
    assert.equal(payload.summary.ranges['7d'].totals.turns, 5);
    assert.equal(payload.pricing.enabled, true);
    assert.equal(payload.pricing.pricedModels, 1);
    assert.ok(payload.estimates['7d'].amount > 0);
    assert.deepEqual(payload.estimates['7d'].missing, ['vendor/model-b']);
    assert.ok(payload.modelEstimates['7d']['vendor/model-a'] > 0);
    assert.equal(payload.modelEstimates['7d']['vendor/model-b'], undefined);
    assert.match(payload.text, /估算 USD/);
  } finally {
    clearSourceCache();
    await rm(home, { recursive: true, force: true });
  }
});

test('collectUsage：默认不开启估算，摘要里不出现估算字样', async () => {
  clearSourceCache();
  const home = await tempDir('mir-usage-e2e-off-');
  const userData = join(home, 'appData');
  const dataDir = join(userData, 'plugin-data', 'mir-usage');
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(userData, 'acp-usage-ledger.json'), JSON.stringify({ v: 1, records: FIXTURE }));
    const payload = collectUsage({ dataDir, home, env: {}, now: NOW });
    assert.equal(payload.found, true);
    assert.equal(payload.pricing.enabled, false);
    assert.equal(payload.estimates['7d'], null);
    assert.equal(payload.text.includes('估算'), false);
  } finally {
    clearSourceCache();
    await rm(home, { recursive: true, force: true });
  }
});

test('collectUsage：找不到数据源时返回明确结构而不是抛错', async () => {
  clearSourceCache();
  const home = await tempDir('mir-usage-empty-');
  try {
    const payload = collectUsage({ dataDir: join(home, 'nope'), home, env: {}, now: NOW });
    assert.equal(payload.found, false);
    assert.equal(payload.summary.recordCount, 0);
    assert.match(payload.text, /MIR Token 用量/);
  } finally {
    clearSourceCache();
    await rm(home, { recursive: true, force: true });
  }
});
