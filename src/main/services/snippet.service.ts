import { app } from '@main/electron-shim';
import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import type { SqlSnippet } from '@shared/types';

/**
 * SQL 片段库（主进程侧）。
 *
 * 单个 JSON 文件落盘在 userData/snippets.json（全局共享，不按连接隔离——SQL 模板通常跨库通用）。
 * 模板里的 ${name} 占位符在插入编辑器时由渲染端提示用户填写。
 */

const SNIPPETS_FILE = join(app.getPath('userData'), 'snippets.json');

function readAll(): SqlSnippet[] {
  try {
    if (!existsSync(SNIPPETS_FILE)) return [];
    const arr = JSON.parse(readFileSync(SNIPPETS_FILE, 'utf8')) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((x): x is SqlSnippet =>
      !!x && typeof x === 'object' && typeof (x as SqlSnippet).sql === 'string' && typeof (x as SqlSnippet).id === 'string',
    );
  } catch {
    return [];
  }
}

function writeAll(items: SqlSnippet[]): void {
  try {
    writeFileSync(SNIPPETS_FILE, JSON.stringify(items, null, 2), 'utf8');
  } catch {
    /* 磁盘不可写时静默降级 */
  }
}

export function listSnippets(): SqlSnippet[] {
  return readAll().sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
}

export function saveSnippet(input: Omit<SqlSnippet, 'id' | 'at'> & { id?: string }): SqlSnippet[] {
  const all = readAll();
  const item: SqlSnippet = {
    id: input.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    title: input.title.trim() || '未命名片段',
    category: input.category.trim() || '未分类',
    sql: input.sql,
    description: input.description,
    at: Date.now(),
  };
  const next = input.id
    ? all.map((x) => (x.id === input.id ? item : x))
    : [item, ...all];
  writeAll(next);
  return next.sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
}

export function deleteSnippet(id: string): SqlSnippet[] {
  const next = readAll().filter((x) => x.id !== id);
  writeAll(next);
  return next;
}
