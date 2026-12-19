import { app } from '@main/electron-shim';
import { join } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';

/**
 * 操作审计日志（V2-SEC-03）。
 *
 * 所有写操作 SQL 按天落盘为 JSONL：userData/audit/YYYY-MM-DD.jsonl
 * 每行一条：{ at, connId, connName, db, sql, ok, elapsedMs, affectedRows, source }
 *
 * 只记录写操作（INSERT/UPDATE/DELETE/DDL/DML），SELECT 不记（避免日志爆炸）。
 * 保留最近 90 天，启动时清理更旧文件。
 */

export interface AuditEntry {
  at: number;
  connId: string;
  connName?: string;
  db?: string;
  sql: string;
  ok: boolean;
  elapsedMs?: number;
  affectedRows?: number;
  source?: string;
}

const AUDIT_ROOT = join(app.getPath('userData'), 'audit');
const RETAIN_DAYS = 90;

/** 是否写操作（需审计）：非 SELECT/SHOW/EXPLAIN/WITH...SELECT 的语句 */
export function isWriteSql(sql: string): boolean {
  const s = (sql || '').trim().replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*/g, '');
  if (!s) return false;
  // CTE 开头可能是只读（WITH ... SELECT）也可能是写（WITH ... UPDATE），查第一个顶层动作词
  if (/^WITH\b/i.test(s)) {
    return /\b(INSERT|UPDATE|DELETE|MERGE)\b/i.test(s);
  }
  return /^(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|COMMIT|ROLLBACK|CALL|EXEC|SET|USE)\b/i.test(s);
}

function dayFile(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return join(AUDIT_ROOT, `${y}-${m}-${day}.jsonl`);
}

/** 追加一条审计记录（失败不影响主流程） */
export function audit(entry: Omit<AuditEntry, 'at'> & { at?: number }): void {
  try {
    if (!existsSync(AUDIT_ROOT)) mkdirSync(AUDIT_ROOT, { recursive: true });
    const row: AuditEntry = { ...entry, at: entry.at ?? Date.now() };
    appendFileSync(dayFile(new Date(row.at)), `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    /* 审计失败不应中断 SQL 执行 */
  }
}

/** 列出审计日志文件（yyyy-mm-dd，最新在前） */
export function listAuditDays(): string[] {
  try {
    if (!existsSync(AUDIT_ROOT)) return [];
    return readdirSync(AUDIT_ROOT)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.replace(/\.jsonl$/, ''))
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return [];
  }
}

/** 读指定日期的审计条目（最新在前） */
export function readAuditDay(day: string): AuditEntry[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  try {
    const p = join(AUDIT_ROOT, `${day}.jsonl`);
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line) as AuditEntry; } catch { return null; }
    }).filter((x): x is AuditEntry => !!x).reverse();
  } catch {
    return [];
  }
}

/** 清空指定日期（或全部）审计 */
export function clearAudit(day?: string): void {
  try {
    if (day) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) unlinkSync(join(AUDIT_ROOT, `${day}.jsonl`));
      return;
    }
    for (const d of listAuditDays()) unlinkSync(join(AUDIT_ROOT, `${d}.jsonl`));
  } catch {
    /* 忽略 */
  }
}

/** 启动时清理 90 天前日志 */
export function pruneAudit(): void {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETAIN_DAYS);
  const cut = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
  for (const d of listAuditDays()) if (d < cut) clearAudit(d);
}
