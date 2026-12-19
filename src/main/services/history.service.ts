import { app } from '@main/electron-shim';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import type { QueryHistoryItem } from '@shared/types';

/**
 * SQL 查询历史存储（主进程侧）。
 *
 * 每个连接一个 JSON 文件，落盘在 OS 应用数据目录：
 *   macOS: ~/Library/Application Support/DataRoost/history/<connId>.json
 *
 * 与 localStorage 相比：跨设备配置迁移可备份、无 5MB 限制、可存结构化元数据（时间/收藏/耗时）。
 * 单连接上限 200 条，避免文件无限增长。
 */

const HISTORY_ROOT = join(app.getPath('userData'), 'history');
const MAX_ITEMS = 200;

/** 连接 id → 安全文件名 */
function historyFile(connId: string): string {
  const safe = (connId || 'default').replace(/[^A-Za-z0-9_\-:.]/g, '_').slice(0, 120);
  return join(HISTORY_ROOT, `${safe}.json`);
}

function readAll(connId: string): QueryHistoryItem[] {
  try {
    const p = historyFile(connId);
    if (!existsSync(p)) return [];
    const arr = JSON.parse(readFileSync(p, 'utf8')) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is QueryHistoryItem =>
      !!x && typeof x === 'object' && typeof (x as QueryHistoryItem).sql === 'string' && typeof (x as QueryHistoryItem).id === 'string',
    );
  } catch {
    return [];
  }
}

function writeAll(connId: string, items: QueryHistoryItem[]): void {
  try {
    if (!existsSync(HISTORY_ROOT)) mkdirSync(HISTORY_ROOT, { recursive: true });
    writeFileSync(historyFile(connId), JSON.stringify(items.slice(0, MAX_ITEMS), null, 2), 'utf8');
  } catch {
    /* 磁盘不可写时静默降级（历史不是关键数据） */
  }
}

/** 列出连接的历史（最新在前） */
export function listHistory(connId: string): QueryHistoryItem[] {
  return readAll(connId).sort((a, b) => b.at - a.at);
}

/** 追加一条历史（按 sql 去重：相同 SQL 只保留最新一条，但保留其收藏状态） */
export function addHistory(
  connId: string,
  sql: string,
  opts: { elapsedMs?: number; ok?: boolean } = {},
): QueryHistoryItem[] {
  const text = (sql || '').trim();
  if (!text) return listHistory(connId);
  const all = readAll(connId);
  const existing = all.find((x) => x.sql === text);
  const item: QueryHistoryItem = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    sql: text,
    at: Date.now(),
    favorite: existing?.favorite ?? false,
    elapsedMs: opts.elapsedMs,
    ok: opts.ok,
  };
  const next = [item, ...all.filter((x) => x.sql !== text)].slice(0, MAX_ITEMS);
  writeAll(connId, next);
  return next.sort((a, b) => b.at - a.at);
}

/** 切换收藏（幂等：设为指定值） */
export function setHistoryFavorite(connId: string, id: string, favorite: boolean): QueryHistoryItem[] {
  const next = readAll(connId).map((x) => (x.id === id ? { ...x, favorite } : x));
  writeAll(connId, next);
  return next.sort((a, b) => b.at - a.at);
}

/** 删除一条历史 */
export function deleteHistory(connId: string, id: string): QueryHistoryItem[] {
  const next = readAll(connId).filter((x) => x.id !== id);
  writeAll(connId, next);
  return next.sort((a, b) => b.at - a.at);
}

/** 清空连接历史（保留收藏项） */
export function clearHistory(connId: string): QueryHistoryItem[] {
  const next = readAll(connId).filter((x) => x.favorite);
  writeAll(connId, next);
  return next.sort((a, b) => b.at - a.at);
}
