import type { QueryResult } from '@shared/types';
import { getMysql, getMysqlPool, getOracle, getPg, getPgPool, getConnDatabase, onConnectionLost } from '../clients/manager';
import { colName, mapPgResult, mysqlColType } from './sql.service';
import { audit, isWriteSql } from './audit.service';

/**
 * SQL 编辑器事务控制（对标 DBeaver 的手动提交模式）。
 *
 * 设计：每个连接维护一个**专属 client**（PG: pool.connect 的 client；MySQL: pool.getConnection 的 conn）。
 * BEGIN 后该连接上的 SQL 全部走这个 client，保证在同一事务里；COMMIT/ROLLBACK 后释放回池。
 *
 * 这是隔离的独立 API（tx:*），不改动 runSql/runSqlPaged——后者被内省、数据传输等大量内部调用复用，
 * 若在 runSql 里加事务路由，会把内省查询也卷进事务，风险大。
 *
 * 限制：Oracle 暂不支持独立事务 client（oracledb 的用法差异较大），开启时明确报错。
 */

type PgClient = Awaited<ReturnType<NonNullable<ReturnType<typeof getPg>>['connect']>>;
type MysqlConn = Awaited<ReturnType<NonNullable<ReturnType<typeof getMysql>>['getConnection']>>;

type TxSession =
  | { kind: 'pg'; client: PgClient; db?: string; startedAt: number }
  | { kind: 'mysql'; conn: MysqlConn; db?: string; startedAt: number };

const sessions = new Map<string, TxSession>();

export interface TxStatus {
  active: boolean;
  kind?: 'pg' | 'mysql';
  db?: string;
  startedAt?: number;
}

export function getTxStatus(connectionId: string): TxStatus {
  const s = sessions.get(connectionId);
  if (!s) return { active: false };
  return { active: true, kind: s.kind, db: s.db, startedAt: s.startedAt };
}

/** 开启事务（幂等失败：已有事务时报错，避免嵌套） */
export async function beginTx(connectionId: string, db?: string): Promise<TxStatus> {
  if (sessions.has(connectionId)) throw new Error('该连接已有进行中的事务，请先提交或回滚');
  const pgPool = getPg(connectionId);
  const mysqlPool = getMysql(connectionId);

  if (getOracle(connectionId)) throw new Error('Oracle 暂不支持手动事务控制，请使用数据库原生 COMMIT/ROLLBACK 语句');
  if (pgPool) {
    const pool = db ? await getPgPool(connectionId, db) : pgPool;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
    } catch (e) {
      client.release();
      throw e;
    }
    sessions.set(connectionId, { kind: 'pg', client, db, startedAt: Date.now() });
  } else if (mysqlPool) {
    const pool = db ? await getMysqlPool(connectionId, db) : mysqlPool;
    const conn = await pool.getConnection();
    try {
      await conn.query('START TRANSACTION');
    } catch (e) {
      conn.release();
      throw e;
    }
    sessions.set(connectionId, { kind: 'mysql', conn, db, startedAt: Date.now() });
  } else {
    throw new Error('该连接不是数据库类型或未建立连接');
  }
  return getTxStatus(connectionId);
}

/** 在事务里执行一条 SQL（调用方需先 beginTx）：审计包装 */
export async function runInTx(connectionId: string, sql: string): Promise<QueryResult> {
  const write = isWriteSql(sql);
  try {
    const r = await runInTxInner(connectionId, sql);
    if (write) audit({ connId: connectionId, sql, ok: true, elapsedMs: r.elapsedMs, affectedRows: r.affectedRows, source: 'tx' });
    return r;
  } catch (e) {
    if (write) audit({ connId: connectionId, sql, ok: false, source: 'tx' });
    throw e;
  }
}

async function runInTxInner(connectionId: string, sql: string): Promise<QueryResult> {
  const s = sessions.get(connectionId);
  if (!s) throw new Error('该连接没有进行中的事务，请先开启事务');
  const start = Date.now();
  const sqlText = (sql || '').trim().replace(/;+\s*$/, '');
  if (!sqlText) throw new Error('SQL 为空');

  if (s.kind === 'pg') {
    const res = await s.client.query({ text: sqlText });
    return mapPgResult(res, sqlText, start);
  }

  // MySQL
  const [res, fields] = (await s.conn.query({ sql: sqlText, rowsAsArray: false })) as [unknown, unknown];
  if (!fields || !Array.isArray(res)) {
    const ok = (Array.isArray(res) ? res[0] : res) as { affectedRows?: number; insertId?: number } | undefined;
    return { columns: [], rows: [], rowCount: 0, elapsedMs: Date.now() - start, sql: sqlText, affectedRows: ok?.affectedRows };
  }
  const columns = (fields as Record<string, unknown>[]).map((f) => ({ name: colName(f.name), dataType: mysqlColType(f) }));
  return { columns, rows: res as Record<string, unknown>[], rowCount: (res as unknown[]).length, elapsedMs: Date.now() - start, sql: sqlText };
}

/** 提交事务并释放 client */
export async function commitTx(connectionId: string): Promise<void> {
  const s = sessions.get(connectionId);
  if (!s) throw new Error('该连接没有进行中的事务');
  try {
    if (s.kind === 'pg') await s.client.query('COMMIT');
    else await s.conn.query('COMMIT');
  } finally {
    release(s);
    sessions.delete(connectionId);
  }
}

/** 回滚事务并释放 client */
export async function rollbackTx(connectionId: string): Promise<void> {
  const s = sessions.get(connectionId);
  if (!s) throw new Error('该连接没有进行中的事务');
  try {
    if (s.kind === 'pg') await s.client.query('ROLLBACK');
    else await s.conn.query('ROLLBACK');
  } finally {
    release(s);
    sessions.delete(connectionId);
  }
}

/** 连接断开时由 manager 调用，清理该连接的事务（不执行 COMMIT/ROLLBACK，直接释放） */
export function abortTx(connectionId: string): void {
  const s = sessions.get(connectionId);
  if (!s) return;
  release(s);
  sessions.delete(connectionId);
}

function release(s: TxSession): void {
  try {
    if (s.kind === 'pg') s.client.release();
    else s.conn.release();
  } catch {
    /* 连接已断时释放失败可忽略 */
  }
}

/** 供启动时获取当前默认库（前端开启事务时可显式传 db） */
export function defaultDb(connectionId: string): string {
  return getConnDatabase(connectionId);
}

// 连接断开/出错时自动清理该连接的事务会话（避免悬挂 client 占用连接池）
onConnectionLost((id) => abortTx(id));
