/**
 * dsh-agenteam — 共享存储层
 *
 * 单例 live store：插件入口 index.js 的 RPC 路由共用同一份数据对象。
 * 同一 DSH 进程内只有一个 JS 事件循环，同步"读-改-写"天然无竞态。
 *
 * 数据位置：profile 的 data/dsh-agenteam/store.json（本地）。
 * 端点里的 apiKey 明文存本机，仅用于向自定义端点发请求，绝不出本机。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ID = 'dsh-agenteam';

export function resolvePaths() {
  const profileDir =
    process.env.DSH_PROFILE_DIR ||
    path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'web');
  const dataDir = path.join(profileDir, 'data', PLUGIN_ID);
  return {
    dataDir,
    storeFile: path.join(dataDir, 'store.json'),
  };
}

export function defaultStore() {
  return {
    version: 1,
    endpoints: [], // { id, name, baseUrl, apiKey, model, persona, temperature, color }
    rooms: [],     // { id, title, topic, createdAt, memberIds, running, messages }
  };
}

const stores = new Map(); // dataDir -> live store 单例

export function getStore(dataDir) {
  if (stores.has(dataDir)) return stores.get(dataDir);
  let store;
  try {
    store = { ...defaultStore(), ...JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8')) };
    store.endpoints = Array.isArray(store.endpoints) ? store.endpoints : [];
    store.rooms = Array.isArray(store.rooms) ? store.rooms : [];
  } catch {
    store = defaultStore();
  }
  stores.set(dataDir, store);
  return store;
}

export function persist(dataDir) {
  const dir = dataDir || [...stores.keys()][0];
  const store = dir && stores.get(dir);
  if (!store) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, 'store.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, path.join(dir, 'store.json'));
  } catch (e) {
    console.warn(`[${PLUGIN_ID}] store save failed: ${String(e).slice(0, 120)}`);
  }
}
