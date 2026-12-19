/**
 * 路径解析：所有路径都从运行时上下文推导（ctx.paths / 环境变量 / 上级目录），
 * 源码里不写死任何绝对路径或用户名。
 *
 * MIR 的插件数据目录约定：`<userData>/plugin-data/<pluginId>`
 * （见 MIR 主仓库 plugins.ts 的 pluginDataDirFor），MCP Server 通过
 * `${pluginDataDir}` 注入到 `MIR_USAGE_DATA_DIR`，因此可以反推 userData。
 */
import { basename, dirname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';

export const PLUGIN_ID = 'mir-usage';
/** 主进程写入的「用量数据目录在哪」小配置，供 MCP Server 在推不出 userData 时兜底 */
export const SOURCE_CONFIG_FILE = 'usage-source.json';
/** 模型单价配置（默认关闭估算） */
export const PRICING_FILE = 'prices.json';

export function readSourceConfigUserData(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const userData = parsed && parsed.userData;
    return typeof userData === 'string' && userData.trim() ? userData.trim() : '';
  } catch {
    return '';
  }
}

/** 插件数据目录（主进程用 ctx.paths.userData，MCP / CLI 用环境变量） */
export function resolveDataDir({ env = process.env, home = '', userData = '' } = {}) {
  const explicit = String(env.MIR_USAGE_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);
  if (userData) return join(userData, 'plugin-data', PLUGIN_ID);
  if (home) return join(home, '.mir', 'plugins-data', PLUGIN_ID);
  return '';
}

/**
 * 候选的 userData 目录列表（按可信度排序）：
 * 1. 显式环境变量 MIR_USAGE_USER_DATA
 * 2. `<dataDir>/usage-source.json` 里由主进程写下的 userData
 * 3. 由 dataDir 反推：`<userData>/plugin-data/<pluginId>` → 上两级
 * 4. `~/.mir/plugins-data/<pluginId>/usage-source.json` 兜底
 */
export function resolveUserDataDirs({ dataDir = '', home = '', env = process.env } = {}) {
  const dirs = [];
  const push = (value) => {
    const v = typeof value === 'string' ? value.trim() : '';
    if (v && !dirs.includes(v)) dirs.push(v);
  };

  push(env.MIR_USAGE_USER_DATA);

  if (dataDir) {
    const abs = resolve(dataDir);
    push(readSourceConfigUserData(join(abs, SOURCE_CONFIG_FILE)));
    if (basename(dirname(abs)) === 'plugin-data') push(dirname(dirname(abs)));
  }

  if (home) {
    push(readSourceConfigUserData(join(home, '.mir', 'plugins-data', PLUGIN_ID, SOURCE_CONFIG_FILE)));
  }

  return dirs;
}
