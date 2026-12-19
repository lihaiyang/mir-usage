<template>
  <div class="mu-root">
    <header class="mu-bar">
      <span class="mu-title">用量与成本</span>
      <span class="mu-src" :title="sourceTitle">{{ sourceLine }}</span>
      <button class="mu-link" type="button" :disabled="loading" @click="reload(true)">
        {{ loading ? '读取中…' : '刷新' }}
      </button>
    </header>

    <div v-if="error" class="mu-error">{{ error }}</div>

    <div class="mu-body">
      <div v-if="!found" class="mu-empty">
        没有找到用量数据（只读 <code>acp-usage-ledger.json</code> / <code>acp-token-stats.json</code>）。<br />
        <span class="mu-dim">{{ triedLine }}</span>
      </div>

      <template v-else>
        <section class="mu-section">
          <div v-for="r in rangeBlocks" :key="r.range" class="mu-line">
            <span class="mu-line-name">{{ r.label }}</span>
            <span>{{ r.turns }} 次</span>
            <span class="mu-dim">·</span>
            <span>输入 {{ r.input }}</span>
            <span class="mu-dim">·</span>
            <span>输出 {{ r.output }}</span>
            <span class="mu-dim">·</span>
            <span>合计 {{ r.total }}</span>
            <span class="mu-dim">·</span>
            <span>缓存命中 {{ r.hit }}</span>
            <span v-if="r.thinking" class="mu-dim">· 思考 {{ r.thinking }}</span>
            <span v-if="r.costText" class="mu-dim">· 成本 {{ r.costText }}</span>
            <span v-if="r.estimateText" class="mu-dim">· 估算 {{ r.estimateText }}</span>
          </div>
        </section>

        <section class="mu-section">
          <div class="mu-section-head">
            <span class="mu-section-title">按模型</span>
            <nav class="mu-tabs">
              <button
                v-for="t in RANGE_TABS"
                :key="t.id"
                type="button"
                class="mu-tab"
                :class="{ on: modelRange === t.id }"
                @click="switchRange(t.id)"
              >
                {{ t.label }}
              </button>
            </nav>
            <span class="mu-dim">{{ modelRows.length }} 个模型</span>
          </div>

          <table class="mu-table">
            <thead>
              <tr>
                <th class="mu-col-model">模型</th>
                <th class="num">调用</th>
                <th class="num">输入</th>
                <th class="num">输出</th>
                <th class="num">合计</th>
                <th class="num">缓存命中率</th>
                <th v-if="pricingEnabled" class="num">估算</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="m in modelRows" :key="m.modelId">
                <td class="mu-col-model" :title="m.modelId">{{ m.modelId }}</td>
                <td class="num">{{ m.turns }}</td>
                <td class="num">{{ m.input }}</td>
                <td class="num">{{ m.output }}</td>
                <td class="num">{{ m.total }}</td>
                <td class="num">{{ m.hit }}</td>
                <td v-if="pricingEnabled" class="num">{{ m.estimateText || '—' }}</td>
              </tr>
              <tr v-if="!modelRows.length">
                <td class="mu-empty-cell" :colspan="pricingEnabled ? 7 : 6">该区间暂无调用记录</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="mu-section">
          <div class="mu-section-head">
            <span class="mu-section-title">最近 {{ recentRows.length }} 次调用</span>
          </div>
          <ul class="mu-timeline">
            <li v-for="(it, i) in recentRows" :key="i" class="mu-timeline-row">
              <span class="mu-time">{{ it.time }}</span>
              <span class="mu-model" :title="it.modelId">{{ it.modelId }}</span>
              <span class="mu-tok">{{ it.total }} tok</span>
              <span class="mu-dim">入 {{ it.input }} / 出 {{ it.output }}</span>
              <span class="mu-dim">{{ it.duration }}</span>
              <span v-if="it.agent" class="mu-dim">{{ it.agent }}</span>
            </li>
            <li v-if="!recentRows.length" class="mu-empty">暂无调用记录</li>
          </ul>
        </section>

        <footer class="mu-foot">
          <span>成本估算：{{ pricingEnabled ? `开（${pricingCurrency}，已配置 ${pricedModels} 个模型单价）` : '关' }}</span>
          <button class="mu-link" type="button" :disabled="busy" @click="togglePricing">
            {{ pricingEnabled ? '关闭' : '开启' }}
          </button>
          <span class="mu-dim">单价在插件的 prices.json 里配置，单位 = 每 1M token 的金额</span>
        </footer>

        <div v-if="warnings.length" class="mu-warn">{{ warnings.join('；') }}</div>
      </template>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { invoke, notify } from '../api';
import {
  formatCostMap,
  formatDuration,
  formatPercent,
  formatTokens
} from '../../shared/usage-model.js';

const RANGE_TABS = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '7 天' },
  { id: '30d', label: '30 天' }
];

const RANGE_LABELS = { today: '今日', '7d': '近 7 天', '30d': '近 30 天' };

const loading = ref(false);
const busy = ref(false);
const error = ref('');
const payload = ref(null);
const modelRange = ref('7d');

const found = computed(() => Boolean(payload.value?.found));
const pricingEnabled = computed(() => payload.value?.pricing?.enabled === true);
const pricingCurrency = computed(() => payload.value?.pricing?.currency || 'USD');
const pricedModels = computed(() => payload.value?.pricing?.pricedModels || 0);
const warnings = computed(() => payload.value?.source?.warnings || []);
const triedLine = computed(() => {
  const tried = payload.value?.source?.tried || [];
  return tried.length ? `已尝试：${tried.join('、')}` : '未找到任何候选数据文件';
});

const sourceLine = computed(() => {
  const src = payload.value?.source;
  if (!src || !src.file) return '未找到数据源';
  return `${src.file} · ${src.records} 条记录`;
});

const sourceTitle = computed(() => payload.value?.source?.dir || '');

function blockOf(range) {
  const block = payload.value?.summary?.ranges?.[range];
  const t = block?.totals;
  const est = payload.value?.estimates?.[range];
  if (!t) {
    return { range, label: RANGE_LABELS[range], turns: 0, input: '0', output: '0', total: '0', hit: '0%', thinking: '', costText: '', estimateText: '' };
  }
  return {
    range,
    label: RANGE_LABELS[range],
    turns: t.turns,
    input: formatTokens(t.inputTokens),
    output: formatTokens(t.outputTokens),
    total: formatTokens(t.totalTokens),
    hit: formatPercent(t.cacheHitRate),
    thinking: t.thinkingTokens > 0 ? formatTokens(t.thinkingTokens) : '',
    costText: formatCostMap(t.cost),
    estimateText: est && est.amount > 0 ? `${est.currency} ${est.amount.toFixed(4)}` : ''
  };
}

const rangeBlocks = computed(() => ['today', '7d', '30d'].map((id) => blockOf(id)));

const modelRows = computed(() => {
  const list = payload.value?.summary?.ranges?.[modelRange.value]?.byModel || [];
  const map = payload.value?.modelEstimates?.[modelRange.value] || {};
  const currency = pricingCurrency.value;
  return list.map((m) => {
    const amount = map[m.modelId];
    return {
      modelId: m.modelId,
      turns: m.turns,
      input: formatTokens(m.inputTokens),
      output: formatTokens(m.outputTokens),
      total: formatTokens(m.totalTokens),
      hit: formatPercent(m.cacheHitRate),
      estimateText: Number(amount) > 0 ? `${currency} ${Number(amount).toFixed(4)}` : '—'
    };
  });
});

const recentRows = computed(() => {
  const list = payload.value?.summary?.recent || [];
  return list.map((rec) => ({
    time: formatStamp(rec.at),
    modelId: rec.modelId,
    total: formatTokens(rec.totalTokens),
    input: formatTokens(rec.inputTokens),
    output: formatTokens(rec.outputTokens),
    duration: formatDuration(rec.durationMs),
    agent: rec.agentName || ''
  }));
});

function formatStamp(ts) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime()) || !ts) return '--';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function load(refresh) {
  loading.value = true;
  error.value = '';
  try {
    payload.value = await invoke('usage:panel', { range: modelRange.value, refresh: Boolean(refresh) });
  } catch (err) {
    error.value = err?.message || String(err);
  } finally {
    loading.value = false;
  }
}

function reload(refresh) {
  return load(refresh);
}

function switchRange(id) {
  modelRange.value = id;
}

async function togglePricing() {
  busy.value = true;
  try {
    const pricing = await invoke('usage:set-pricing-enabled', !pricingEnabled.value);
    notify(pricing.enabled ? '已开启成本估算（记得在 prices.json 里填模型单价）' : '已关闭成本估算', 'info');
    await load(true);
  } catch (err) {
    notify(err?.message || '切换失败', 'error');
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  load(false);
});
</script>
