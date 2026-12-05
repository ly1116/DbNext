import { runSql } from './sql.service';
import { getMysql, getOracle, getConnDatabase } from '../clients/manager';

/**
 * 服务器监控（V2-EFF-05）：进程/会话/锁。
 * 用 runSql 查各方言系统表，统一返回 columns/rows，前端直接用表格展示。
 */

function dialect(connId: string): 'mysql' | 'postgres' | 'oracle' {
  if (getOracle(connId)) return 'oracle';
  if (getMysql(connId)) return 'mysql';
  return 'postgres';
}

/** 进程/会话列表 SQL（各方言） */
export function processSql(connId: string): string {
  const d = dialect(connId);
  if (d === 'mysql') {
    return `SELECT ID AS "ID", USER AS "USER", HOST AS "HOST", DB AS "DB", COMMAND AS "COMMAND", TIME AS "TIME_S", STATE AS "STATE", INFO AS "INFO" FROM information_schema.PROCESSLIST ORDER BY TIME DESC LIMIT 500`;
  }
  if (d === 'oracle') {
    return `SELECT s.SID AS "SID", s.SERIAL# AS "SERIAL", s.USERNAME AS "USERNAME", s.STATUS AS "STATUS", s.MACHINE AS "MACHINE", s.PROGRAM AS "PROGRAM", s.SQL_ID AS "SQL_ID", q.SQL_TEXT AS "SQL_TEXT" FROM v$session s LEFT JOIN v$sql q ON s.SQL_ID = q.SQL_ID WHERE s.TYPE = 'USER' ORDER BY s.LOGON_TIME DESC`;
  }
  // PG / Vastbase/openGauss：兼容列名
  return `SELECT pid AS "PID", usename AS "USERNAME", application_name AS "APP", client_addr AS "CLIENT", state AS "STATE", wait_event_type AS "WAIT_TYPE", wait_event AS "WAIT_EVENT", now() - query_start AS "DURATION", query AS "QUERY" FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY query_start DESC LIMIT 500`;
}

/** 锁列表 SQL（各方言） */
export function lockSql(connId: string): string {
  const d = dialect(connId);
  if (d === 'mysql') {
    return `SELECT r.TRX_ID AS "TRX_ID", r.TRX_STATE AS "STATE", r.TRX_STARTED AS "STARTED", r.TRX_MYSQL_THREAD_ID AS "THREAD_ID", w.LOCK_TYPE AS "LOCK_TYPE", w.LOCK_MODE AS "LOCK_MODE", w.TABLE_NAME AS "TABLE_NAME" FROM information_schema.INNODB_TRX r LEFT JOIN information_schema.INNODB_LOCK_WAITS lw ON r.TRX_ID = lw.REQUESTING_TRX_ID LEFT JOIN information_schema.INNODB_LOCKS w ON lw.REQUESTING_LOCK_ID = w.LOCK_ID LIMIT 200`;
  }
  if (d === 'oracle') {
    return `SELECT s.SID AS "SID", s.SERIAL# AS "SERIAL", o.OBJECT_NAME AS "OBJECT", l.LOCKED_MODE AS "MODE", l.BLOCKING_SESSION AS "BLOCKED_BY" FROM v$locked_object l JOIN dba_objects o ON l.OBJECT_ID = o.OBJECT_ID JOIN v$session s ON l.SESSION_ID = s.SID`;
  }
  return `SELECT a.pid AS "PID", a.usename AS "USERNAME", a.state AS "STATE", l.relation::regclass AS "RELATION", l.mode AS "MODE", l.granted AS "GRANTED", a.query AS "QUERY" FROM pg_locks l JOIN pg_stat_activity a ON l.pid = a.pid WHERE NOT l.granted OR l.mode LIKE '%Exclusive%' ORDER BY a.pid LIMIT 200`;
}

/** 数据库状态概览 SQL（各方言） */
export function statusSql(connId: string): string {
  const d = dialect(connId);
  if (d === 'mysql') {
    return `SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Questions','Slow_queries','Uptime','Innodb_row_lock_waits')`;
  }
  if (d === 'oracle') {
    return `SELECT name AS "NAME", value AS "VALUE" FROM v$sysstat WHERE name IN ('user commits','user rollbacks','physical reads','physical writes')`;
  }
  return `SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend') AS "CONNECTIONS", (SELECT count(*) FROM pg_stat_activity WHERE state='active') AS "ACTIVE", (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock') AS "WAITING_LOCKS", (SELECT pg_database_size(current_database())) AS "DB_SIZE"`;
}

/** 执行监控查询（统一入口） */
export async function queryMonitor(connId: string, kind: 'process' | 'lock' | 'status'): Promise<{ sql: string; rows: Record<string, unknown>[]; elapsedMs: number }> {
  const sql = kind === 'process' ? processSql(connId) : kind === 'lock' ? lockSql(connId) : statusSql(connId);
  const db = getConnDatabase(connId);
  const r = await runSql(connId, sql, getOracle(connId) ? undefined : db || undefined);
  return { sql, rows: r.rows, elapsedMs: r.elapsedMs };
}

/** 杀会话 SQL（危险操作，前端须二次确认） */
export function killSql(connId: string, ident: string): string {
  const d = dialect(connId);
  if (d === 'mysql') return `KILL QUERY ${ident.replace(/[^\d]/g, '')}`;
  if (d === 'oracle') {
    const [sid, serial] = String(ident).split(':');
    return `ALTER SYSTEM KILL SESSION '${sid.replace(/[^\d]/g, '')},${serial?.replace(/[^\d]/g, '') || '1'}' IMMEDIATE`;
  }
  return `SELECT pg_cancel_backend(${ident.replace(/[^\d]/g, '')})`;
}

/** 会话标识列名（用于「杀会话」按钮取值） */
export function identColumn(connId: string): string {
  const d = dialect(connId);
  return d === 'mysql' ? 'ID' : d === 'oracle' ? 'SID' : 'PID';
}
