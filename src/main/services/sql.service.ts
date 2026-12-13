import type { DbColumn, DbColumnAlterSpec, DbColumnSpec, DbCreateOptions, DbCreateSpec, DbForeignKey, DbIndex, DbObjectDef, DbObjectMeta, DbSequenceInfo, DbTrigger, DbUser, DbUserPrivEdit, DbUserPrivilege, DbUserSpec, PagedSqlResult, QueryColumn, QueryResult, ScriptResult, ScriptStatementResult } from '@shared/types';
import { getMysql, getPg, getPgPool, getMysqlPool, getOracle, getConnDatabase, registerActiveQuery, clearActiveQuery } from '../clients/manager';
import { audit, isWriteSql } from './audit.service';
import {
  oraRunSql,
  oraDataType,
  oraListSchemas,
  oraListObjects,
  oraListObjectsMeta,
  oraListColumns,
  oraTableData,
  oraAddColumn,
  oraDropColumn,
  oraAlterColumn,
  oraListIndexes,
  oraListForeignKeys,
  oraListTriggers,
  oraGetViewDef,
  oraGetFunctionDef,
  oraGetSequenceInfo,
  oraListUsers,
  oraGetUserPrivileges,
  oraCreateUser,
  oraDropUser,
} from './oracle.service';

/** 标识符白名单（用户管理：用户名/角色名，仅允许字母数字下划线，防注入） */
function assertUserName(v: string, field: string): string {
  const s = (v || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_$#]*$/.test(s)) throw new Error(`非法${field}：${s}`);
  return s;
}

/**
 * MySQL 内置保留账号（8.0 起）：这些账号由服务器管理、不承载业务授权，
 * SHOW GRANTS 对它们会报 1141，需在界面上区别对待（而非报错）。
 */
const MYSQL_RESERVED_USERS = new Set([
  'mysql.infoschema', 'mysql.session', 'mysql.sys',
  'mysql.user', 'mysql.native_password', 'mysql.insecure_admin', 'mysql.audit_admin',
  'mysql.moderate', 'mysql.old_password', 'mysql.read_only', 'mysql.clipboard',
  'mysql.cache_admin', 'mysql.password_history', 'mysql.encryption_admin',
  'mysql.term_thread_pool', 'mysql.session_pool',
]);

/** 把 mysql2/pg 返回的时间（Date | 字符串 | null）格式化为 YYYY-MM-DD HH:mm:ss；无效值返回 undefined */
function fmtDt(v: unknown): string | undefined {
  if (v == null) return undefined;
  const d = v instanceof Date ? v : new Date(String(v));
  if (isNaN(d.getTime())) return undefined;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * SQL 执行服务（真实实现）。
 *
 * 按 connectionId 取已建立的 mysql2 / pg 连接，执行真实 SQL，
 * 把驱动返回的结果映射为统一 {@link QueryResult}（列定义 + 行 + 耗时）。
 * 写操作（INSERT/UPDATE/DELETE）返回 affectedRows。无任何假结果集。
 *
 * @since 0.1.0
 */

/** 把字段名（可能是 Buffer）转字符串 */
export function colName(n: unknown): string {
  return Buffer.isBuffer(n as Buffer) ? (n as Buffer).toString('utf-8') : String(n ?? '?');
}

/** 常见 pg 类型 OID -> 名称（节选高频类型） */
const PG_OID: Record<number, string> = {
  16: 'bool', 17: 'bytea', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 114: 'json', 3802: 'jsonb',
  700: 'float4', 701: 'float8', 1042: 'bpchar', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1700: 'numeric', 2950: 'uuid',
};

/** mysql2 的 columnType 是 MySQL 协议类型编号（如 3=int / 8=bigint / 246=decimal / 253=varchar），映射回 SQL 类型名（渲染端据此做数值右对齐、日期编辑器、SQL 字面量推断） */
const MYSQL_COL_TYPE: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double',
  7: 'timestamp', 8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time', 12: 'datetime', 13: 'year',
  15: 'varchar', 16: 'bit', 17: 'timestamp', 18: 'datetime', 19: 'time',
  245: 'json', 246: 'decimal', 249: 'tinyblob', 250: 'mediumblob', 251: 'longblob', 252: 'blob',
  253: 'varchar', 254: 'char', 255: 'geometry',
};
/** 取 mysql 字段的 SQL 类型名：columnType 编号优先映射；已是类型名/未知值原样透出，空则空串 */
export const mysqlColType = (f: Record<string, unknown>): string => {
  const raw = f.columnType;
  if (typeof raw === 'number') return MYSQL_COL_TYPE[raw] ?? String(raw);
  if (typeof raw === 'string') return /^\d+$/.test(raw) ? (MYSQL_COL_TYPE[Number(raw)] ?? raw) : raw;
  return '';
};

/** 执行任意 SQL，返回真实结果集。MySQL / PG 传 db 时路由到对应库的连接池 */
async function runSqlInner(connectionId: string, sql: string, db?: string): Promise<QueryResult> {
  const start = Date.now();
  const sqlText = (sql || '').trim();
  if (!sqlText) throw new Error('SQL 为空');

  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (getOracle(connectionId)) return oraRunSql(connectionId, sqlText);
  if (!mysqlPool && !pgPool) throw new Error('该连接不是数据库类型或未建立连接');

  try {
    if (mysqlPool) {
      const pool = db ? await getMysqlPool(connectionId, db) : mysqlPool;
      const conn = await pool.getConnection();
      // 注册可取消：超时后用独立连接 KILL QUERY 当前线程（只中断正在跑的语句，不杀连接）
      registerActiveQuery(`${connectionId}::${db ?? ''}`, async () => {
        const killer = await pool.getConnection();
        try {
          if (conn.threadId != null) await killer.query(`KILL QUERY ${conn.threadId}`).catch(() => {});
        } finally {
          killer.release();
        }
      });
      try {
        const [res, fields] = (await conn.query({ sql: sqlText, rowsAsArray: false })) as [unknown, unknown];
        // 非查询语句（ALTER/CREATE/UPDATE 等）返回 OkPacket 且 fields 为 undefined，无结果集可映射
        if (!fields || !Array.isArray(res)) {
          const ok = (Array.isArray(res) ? res[0] : res) as { affectedRows?: number; insertId?: number } | undefined;
          return {
            columns: [],
            rows: [],
            rowCount: 0,
            elapsedMs: Date.now() - start,
            sql: sqlText,
            affectedRows: ok?.affectedRows,
          };
        }
        const columns: QueryColumn[] = (fields as Record<string, unknown>[]).map((f) => ({
          name: colName(f.name),
          dataType: mysqlColType(f as Record<string, unknown>),
        }));
        return {
          columns,
          rows: res as Record<string, unknown>[],
          rowCount: (res as unknown[]).length,
          elapsedMs: Date.now() - start,
          sql: sqlText,
        };
      } finally {
        clearActiveQuery(`${connectionId}::${db ?? ''}`);
        conn.release();
      }
    } else {
      const pool = db ? await getPgPool(connectionId, db) : pgPool!;
      const client = await pool.connect();
      // 注册可取消：用另外的连接对当前后端 PID 发 pg_cancel_backend（只中断该会话正在执行的语句）
      registerActiveQuery(`${connectionId}::${db ?? ''}`, async () => {
        await pool.query('SELECT pg_cancel_backend($1)', [client.processID]).catch(() => {});
      });
      try {
        return mapPgResult(await client.query({ text: sqlText }), sqlText, start);
      } finally {
        clearActiveQuery(`${connectionId}::${db ?? ''}`);
        client.release();
      }
    }
  } catch (err) {
    throw new Error(`SQL 执行失败: ${(err as Error).message}`);
  }
}

/** 写操作审计包装：只记非 SELECT，失败也记（ok=false），审计失败不影响 SQL 主流程 */
export async function runSql(connectionId: string, sql: string, db?: string): Promise<QueryResult> {
  const write = isWriteSql(sql);
  const start = Date.now();
  try {
    const r = await runSqlInner(connectionId, sql, db);
    if (write) audit({ connId: connectionId, db, sql, ok: true, elapsedMs: Date.now() - start, affectedRows: r.affectedRows, source: 'sql' });
    return r;
  } catch (e) {
    if (write) audit({ connId: connectionId, db, sql, ok: false, elapsedMs: Date.now() - start, source: 'sql' });
    throw e;
  }
}

/**
 * 把 SQL 脚本文本切分为单条语句（按顶层分号分隔）。
 * 跳过字符串（'...' 与 "..."，含 '' 转义）、反引号标识符、
 * -- 行注释、块注释，以及 PG 的 $$ / $tag$ 美元引用（函数体常用）。
 */
export function splitSqlStatements(script: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  const n = script.length;
  while (i < n) {
    const ch = script[i];
    // 行注释：吃到行尾
    if (ch === '-' && script[i + 1] === '-') {
      const end = script.indexOf('\n', i);
      const stop = end === -1 ? n : end + 1;
      cur += script.slice(i, stop);
      i = stop;
      continue;
    }
    // 块注释：支持嵌套-less 简单处理（吃到 */）
    if (ch === '/' && script[i + 1] === '*') {
      const end = script.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      cur += script.slice(i, stop);
      i = stop;
      continue;
    }
    // 单引号字符串（'' 转义） / 双引号标识符 / 反引号（MySQL 标识符）
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      cur += ch;
      i++;
      while (i < n) {
        if (script[i] === quote) {
          if (quote === "'" && script[i + 1] === "'") {
            cur += "''";
            i += 2;
            continue;
          }
          cur += quote;
          i++;
          break;
        }
        cur += script[i];
        i++;
      }
      continue;
    }
    // PG 美元引用：$$...$$ 或 $tag$...$tag$
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(script.slice(i));
      if (m) {
        const tag = m[0];
        const end = script.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        cur += script.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      // 顶层分号 → 切一条（空白语句丢弃）
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * 脚本执行（多语句顺序跑）：切分后逐条经 runSql 执行（复用其方言路由与结果映射），
 * 每条记录耗时/行数/影响行数，SELECT 附前 5 行样例；遇错停止并标记 stoppedAt。
 */
export async function runScript(connectionId: string, script: string, db?: string): Promise<ScriptResult> {
  const totalStart = Date.now();
  const stmts = splitSqlStatements(script || '');
  if (!stmts.length) throw new Error('脚本中没有可执行的 SQL 语句');
  const results: ScriptStatementResult[] = [];
  let stoppedAt: number | undefined;
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i];
    const start = Date.now();
    try {
      const r = await runSql(connectionId, s, db);
      results.push({
        sql: s.replace(/;+\s*$/, ''),
        index: i + 1,
        ok: true,
        elapsedMs: r.elapsedMs || Date.now() - start,
        rowCount: r.columns.length > 0 ? r.rowCount : undefined,
        affectedRows: r.affectedRows,
        sample: r.columns.length > 0 ? { columns: r.columns, rows: r.rows.slice(0, 5) } : undefined,
        // 多结果集网格用：保留完整结果（上限 5000 行防内存爆炸）；超限时标记 truncated
        result: r.columns.length > 0
          ? { columns: r.columns, rows: r.rows.slice(0, 5000), truncated: r.rowCount > 5000 }
          : undefined,
      });
    } catch (e) {
      results.push({ sql: s.replace(/;+\s*$/, ''), index: i + 1, ok: false, elapsedMs: Date.now() - start, error: (e as Error).message });
      stoppedAt = i + 1;
      break;
    }
  }
  return { statements: results, totalMs: Date.now() - totalStart, stoppedAt };
}

/**
 * 分页执行 SQL（SQL 查询编辑器专用）。
 *
 * 对 SELECT/WITH 类查询：自动包一层 COUNT(*) 拿总行数 + LIMIT/OFFSET 取当页（默认 200 行/页），
 * 前端滚动到底部时以 offset 递增加载下一页；非查询语句（DML/DDL）直接执行、不分页。
 * MySQL / PG 传 db 时路由到对应库的连接池（查询编辑器内切库，不依赖会话 USE）。
 */
export async function runSqlPaged(connectionId: string, sql: string, offset = 0, limit = 200, db?: string): Promise<PagedSqlResult> {
  const start = Date.now();
  // 去掉结尾分号再包子查询，避免 `...;` 直接跟 `) sub` 语法错误
  const sqlText = (sql || '').trim().replace(/;+\s*$/, '');
  if (!sqlText) throw new Error('SQL 为空');
  const safeOffset = Math.max(0, Math.trunc(offset) || 0);
  const safeLimit = Math.min(2000, Math.max(1, Math.trunc(limit) || 200));
  const isRead = /^(select|with|\(select)\b/i.test(sqlText);

  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  const oraPool = getOracle(connectionId);
  if (!mysqlPool && !pgPool && !oraPool) throw new Error('该连接不是数据库类型或未建立连接');

  try {
    // —— 非查询语句：直接执行，不分页 ——
    if (!isRead) {
      const result = await runSql(connectionId, sqlText, db);
      return { result, total: null, hasMore: false, offset: 0 };
    }

    if (mysqlPool) {
      const pool = db ? await getMysqlPool(connectionId, db) : mysqlPool;
      const [countRows] = (await pool.query(`SELECT COUNT(*) AS total FROM (${sqlText}) sub`)) as [Record<string, unknown>[], unknown[]];
      const total = Number(countRows[0]?.total ?? 0);
      const conn = await pool.getConnection();
      // 注册可取消：超时后用独立连接 KILL QUERY 当前线程（只中断分页查询，不杀连接）
      registerActiveQuery(`${connectionId}::${db ?? ''}`, async () => {
        const killer = await pool.getConnection();
        try {
          if (conn.threadId != null) await killer.query(`KILL QUERY ${conn.threadId}`).catch(() => {});
        } finally {
          killer.release();
        }
      });
      try {
        const [rows, fields] = (await conn.query(`SELECT * FROM (${sqlText}) sub LIMIT ${safeLimit} OFFSET ${safeOffset}`)) as [Record<string, unknown>[], unknown[]];
        const columns: QueryColumn[] = (fields as Record<string, unknown>[]).map((f) => ({
          name: colName(f.name),
          dataType: mysqlColType(f as Record<string, unknown>),
        }));
        return {
          result: { columns, rows: rows as Record<string, unknown>[], rowCount: (rows as unknown[]).length, elapsedMs: Date.now() - start, sql: sqlText },
          total,
          hasMore: safeOffset + (rows as unknown[]).length < total,
          offset: safeOffset,
        };
      } finally {
        clearActiveQuery(`${connectionId}::${db ?? ''}`);
        conn.release();
      }
    }

    if (pgPool) {
      const pool = db ? await getPgPool(connectionId, db) : pgPool;
      const countRes = await pool.query(`SELECT COUNT(*)::bigint AS total FROM (${sqlText}) sub`);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const client = await pool.connect();
      registerActiveQuery(`${connectionId}::${db ?? ''}`, async () => {
        await pool.query('SELECT pg_cancel_backend($1)', [client.processID]).catch(() => {});
      });
      try {
        const pageRes = await client.query({ text: `SELECT * FROM (${sqlText}) sub LIMIT ${safeLimit} OFFSET ${safeOffset}` });
        const result = mapPgResult(pageRes, sqlText, start);
        return { result, total, hasMore: safeOffset + result.rows.length < total, offset: safeOffset };
      } finally {
        clearActiveQuery(`${connectionId}::${db ?? ''}`);
        client.release();
      }
    }

    // Oracle：ROWNUM 分页；count 同样包子查询
    const conn = await oraPool!.getConnection();
    try {
      const countRes = await conn.execute(`SELECT COUNT(*) AS TOTAL FROM (${sqlText}) SUB`, [], { autoCommit: false });
      const total = Number((countRes.rows?.[0] as Record<string, unknown> | undefined)?.TOTAL ?? 0);
      const pageSql = `SELECT * FROM (SELECT sub.*, ROWNUM AS "__ROWNUM__" FROM (${sqlText}) sub WHERE ROWNUM <= ${safeOffset + safeLimit}) WHERE "__ROWNUM__" > ${safeOffset}`;
      const res = await conn.execute(pageSql, [], { autoCommit: false });
      // 过滤掉辅助列 __ROWNUM__；dataType 取 oracledb metaData 的真实类型名（NUMBER/VARCHAR2/DATE…）
      const columns: QueryColumn[] = (res.metaData ?? [])
        .filter((m) => m.name.toUpperCase() !== '__ROWNUM__')
        .map((m) => ({ name: m.name, dataType: oraDataType(m) }));
      const rows = (res.rows ?? []).map((r) => {
        const c = { ...(r as Record<string, unknown>) };
        for (const k of Object.keys(c)) if (k.toUpperCase() === '__ROWNUM__') delete c[k];
        return c;
      });
      return {
        result: { columns, rows, rowCount: rows.length, elapsedMs: Date.now() - start, sql: sqlText },
        total,
        hasMore: safeOffset + rows.length < total,
        offset: safeOffset,
      };
    } finally {
      await conn.close();
    }
  } catch (err) {
    throw new Error(`SQL 执行失败: ${(err as Error).message}`);
  }
}

/**
 * 拉取当前库/模式下所有表和视图的列清单（SQL 编辑器智能提示数据源）。
 * 返回 { 表名(小写): [列名...] }。
 */
export async function listSchemaColumns(connectionId: string, db?: string): Promise<Record<string, string[]>> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  const oraPool = getOracle(connectionId);
  if (!mysqlPool && !pgPool && !oraPool) throw new Error('该连接不是数据库类型或未建立连接');

  const map: Record<string, string[]> = {};
  const put = (t: unknown, c: unknown) => {
    if (t == null || c == null) return;
    const table = String(t).toLowerCase();
    (map[table] ??= []).push(String(c));
  };

  if (mysqlPool) {
    // 有 db（查询页切库）走对应库的池并按库过滤；否则退回当前会话 DATABASE()（可能为空 = 未选库）
    const pool = db ? await getMysqlPool(connectionId, db) : mysqlPool;
    const [rows] = (await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = COALESCE(?, DATABASE()) ORDER BY table_name, ordinal_position`,
      [db || null],
    )) as [Record<string, unknown>[], unknown[]];
    // MySQL 8 information_schema 未加别名时列键返回大写（TABLE_NAME），统一兜底
    rows.forEach((r) => put(r.table_name ?? r.TABLE_NAME, r.column_name ?? r.COLUMN_NAME));
  } else if (pgPool) {
    // PG：内省目标库的**全部用户 schema**（排除系统 schema），返回两种键：
    //   "schema.table" -> 列数组（支持 schema.table 限定名补全）
    //   "table"        -> 跨同名表合并的列集（裸表名补全，search_path 内可直接用）
    const pool = db ? await getPgPool(connectionId, db) : pgPool;
    const res = await pool.query(
      `SELECT table_schema, table_name, column_name FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name, ordinal_position`,
    );
    for (const r of res.rows) {
      const s = String(r.table_schema).toLowerCase();
      const t = String(r.table_name).toLowerCase();
      const c = String(r.column_name);
      (map[`${s}.${t}`] ??= []).push(c);
      const bare = (map[t] ??= []);
      if (!bare.includes(c)) bare.push(c);
    }
  } else {
    const conn = await oraPool!.getConnection();
    try {
      const res = await conn.execute(`SELECT table_name, column_name FROM user_tab_columns ORDER BY table_name, column_id`, [], { autoCommit: false });
      (res.rows ?? []).forEach((r) => put((r as Record<string, unknown>).TABLE_NAME, (r as Record<string, unknown>).COLUMN_NAME));
    } finally {
      await conn.close();
    }
  }
  return map;
}

/** 把 node-postgres 结果映射为统一 QueryResult（runSql / tableData 共用） */
export function mapPgResult(res: { fields?: Array<{ name: string; dataTypeID: number }> | null; rows?: Record<string, unknown>[] | null; rowCount?: number | null }, sqlText: string, start: number): QueryResult {
  // DDL/DML（CREATE/INSERT/UPDATE…）成功后 pg 驱动返回的 fields/rows 是 undefined/null，
  // 不是空数组——直接 .map() 会抛 "Cannot read properties of undefined (reading 'map')"，
  // 把已成功的语句误报成「SQL 执行失败」。
  const fields = res.fields ?? [];
  const rows = res.rows ?? [];
  const columns: QueryColumn[] = fields.map((f) => ({
    name: f.name,
    dataType: PG_OID[f.dataTypeID] ?? `oid:${f.dataTypeID}`,
  }));
  return {
    columns,
    rows,
    rowCount: res.rowCount ?? rows.length,
    elapsedMs: Date.now() - start,
    sql: sqlText,
    affectedRows: res.rowCount ?? undefined,
  };
}

/** 列出数据库（MySQL 列出全部；PG 仅当前连接库可浏览，故返回当前库名） */
export async function listDatabases(connectionId: string): Promise<string[]> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query('SHOW DATABASES')) as [Record<string, unknown>[], unknown[]];
    return rows.map((r) => Object.values(r)[0] as string).sort();
  }
  if (pgPool) {
    // 连接配置指定了「数据库」→ 只显示该库，其余全部隐藏（Navicat 语义：按指定库连接）
    const configured = getConnDatabase(connectionId);
    if (configured) return [configured];
    // 未指定 → 按当前连接账号权限过滤（CONNECT）：无权限的库不显示
    const res = await pgPool.query(
      `SELECT datname FROM pg_database
       WHERE NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
       ORDER BY datname`,
    );
    return res.rows.map((r: Record<string, unknown>) => r.datname as string);
  }
  if (getOracle(connectionId)) return oraListSchemas(connectionId);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 建库选项的值校验（标识符宽松白名单：字母/数字/_.-$空格/中文，防注入；PG 编码/排序规则也走此校验） */
function assertSafeIdent(v: string, field: string): string {
  if (!/^[a-zA-Z0-9_.$\-一-龥 ]+$/.test(v)) throw new Error(`非法${field}：${v}`);
  return v;
}

/** 新建数据库（Navicat 风格方言化表单：MySQL=字符集/排序规则；PG=属主/编码/排序规则/模板/表空间/连接数上限） */
export async function createDatabase(connectionId: string, spec: DbCreateSpec): Promise<void> {
  const safe = (spec?.name || '').trim();
  if (!safe) throw new Error('数据库名不能为空');
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (mysqlPool) {
    let sql = `CREATE DATABASE IF NOT EXISTS \`${safe.replace(/`/g, '``')}\``;
    if (spec.charset?.trim()) sql += ` DEFAULT CHARACTER SET ${assertSafeIdent(spec.charset.trim(), '字符集')}`;
    if (spec.collation?.trim()) sql += ` DEFAULT COLLATE ${assertSafeIdent(spec.collation.trim(), '排序规则')}`;
    await mysqlPool.query(sql);
    return;
  }
  if (pgPool) {
    // CREATE DATABASE 不能在事务块内执行；node-postgres 的 pool.query 默认不在事务中，直接下发
    const opts: string[] = [];
    if (spec.template?.trim()) opts.push(`TEMPLATE "${assertSafeIdent(spec.template.trim(), '模板').replace(/"/g, '')}"`);
    if (spec.encoding?.trim()) opts.push(`ENCODING '${assertSafeIdent(spec.encoding.trim(), '编码')}'`);
    if (spec.lcCollate?.trim()) opts.push(`LC_COLLATE '${assertSafeIdent(spec.lcCollate.trim(), '排序规则')}'`);
    if (spec.lcCtype?.trim()) opts.push(`LC_CTYPE '${assertSafeIdent(spec.lcCtype.trim(), '字符类型')}'`);
    if (spec.owner?.trim()) opts.push(`OWNER "${assertSafeIdent(spec.owner.trim(), '属主').replace(/"/g, '')}"`);
    if (spec.tablespace?.trim()) opts.push(`TABLESPACE "${assertSafeIdent(spec.tablespace.trim(), '表空间').replace(/"/g, '')}"`);
    if (spec.connectionLimit != null && Number.isFinite(spec.connectionLimit)) opts.push(`CONNECTION LIMIT ${Math.trunc(spec.connectionLimit)}`);
    await pgPool.query(`CREATE DATABASE "${safe.replace(/"/g, '""')}"${opts.length ? ` WITH ${opts.join(' ')}` : ''}`);
    return;
  }
  if (getOracle(connectionId)) {
    // Oracle 无「数据库」概念，Navicat 的「新建数据库」等价于新建用户/Schema
    const pool = getOracle(connectionId)!;
    const ts = spec.tablespace?.trim() ? `"${assertSafeIdent(spec.tablespace.trim(), '表空间')}"` : 'USERS';
    const conn = await pool.getConnection();
    try {
      await conn.execute(`CREATE USER "${safe}" IDENTIFIED BY "${safe}123" DEFAULT TABLESPACE ${ts} QUOTA UNLIMITED ON ${ts}`, [], { autoCommit: true });
      await conn.execute(`GRANT CREATE SESSION, RESOURCE, UNLIMITED TABLESPACE TO "${safe}"`, [], { autoCommit: true });
    } finally {
      await conn.close();
    }
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 建库对话框下拉数据源（MySQL 字符集/排序规则；PG 角色/表空间/模板库/可用排序规则） */
export async function listDbCreateOptions(connectionId: string): Promise<DbCreateOptions> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [chRows] = (await mysqlPool.query(`SHOW CHARACTER SET`)) as [Record<string, unknown>[], unknown[]];
    const [collRows] = (await mysqlPool.query(`SHOW COLLATION`)) as [Record<string, unknown>[], unknown[]];
    return {
      kind: 'mysql',
      charsets: chRows.map((r) => r.Charset as string),
      collations: collRows.map((r) => ({ name: r.Collation as string, charset: r.Charset as string })),
    };
  }
  if (getPg(connectionId)) {
    const pool = await getPgPool(connectionId);
    const [owners, tablespaces, templates, coll] = await Promise.all([
      pool.query(`SELECT rolname FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1`),
      pool.query(`SELECT spcname FROM pg_tablespace ORDER BY (spcname <> 'pg_default'), spcname`),
      pool.query(`SELECT datname FROM pg_database WHERE datistemplate ORDER BY (datname <> 'template1'), datname`),
      pool.query(
        `SELECT DISTINCT collname FROM pg_collation
         WHERE collname IN ('C','POSIX') OR collname ~* '^[a-z]{2}[_.]' ORDER BY 1 LIMIT 300`,
      ),
    ]);
    return {
      kind: 'postgres',
      owners: owners.rows.map((r: Record<string, unknown>) => r.rolname as string),
      tablespaces: tablespaces.rows.map((r: Record<string, unknown>) => r.spcname as string),
      templates: templates.rows.map((r: Record<string, unknown>) => r.datname as string),
      encodings: ['UTF8', 'SQL_ASCII', 'LATIN1', 'LATIN2', 'ISO_8859_5', 'WIN1250', 'WIN1251', 'WIN1252', 'KOI8R', 'EUC_CN', 'GBK', 'GB18030'],
      pgCollations: coll.rows.map((r: Record<string, unknown>) => r.collname as string),
    };
  }
  if (getOracle(connectionId)) {
    const pool = getOracle(connectionId)!;
    const conn = await pool.getConnection();
    try {
      const res = await conn.execute('SELECT tablespace_name FROM user_tablespaces ORDER BY tablespace_name', [], { autoCommit: false });
      return {
        kind: 'oracle',
        tablespaces: (res.rows ?? []).map((r) => (r as Record<string, unknown>).TABLESPACE_NAME as string),
      };
    } finally {
      await conn.close();
    }
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出库内表（指定 database/schema 时按 information_schema 内省，否则用 SHOW TABLES） */
/** 列出表名。MySQL：database=库名；PG：database=模式（空=全部用户模式，兼容旧行为）、pgDb=库名（跨库）；Oracle：database=用户/Schema */
export async function listTables(connectionId: string, database?: string, pgDb?: string): Promise<string[]> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (mysqlPool) {
    if (database) {
      const [rows] = (await mysqlPool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_type='BASE TABLE' ORDER BY table_name",
        [database],
      )) as [Record<string, unknown>[], unknown[]];
      return rows.map((r) => String(r.table_name ?? r.TABLE_NAME ?? Object.values(r)[0] ?? '')).filter(Boolean);
    }
    const [rows] = (await mysqlPool.query('SHOW TABLES')) as [Record<string, unknown>[], unknown[]];
    return rows.map((r) => Object.values(r)[0] as string);
  }
  if (pgPool) {
    const pool = await getPgPool(connectionId, pgDb);
    const schema = (database || '').trim();
    const res = schema
      ? await pool.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type='BASE TABLE' ORDER BY table_name",
          [schema],
        )
      : await pool.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE' ORDER BY table_name",
        );
    return res.rows.map((r: Record<string, unknown>) => r.table_name as string);
  }
  if (getOracle(connectionId)) {
    if (!database) throw new Error('Oracle 需指定用户/Schema');
    return oraListObjects(connectionId, 'table', database);
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出表字段（真实 information_schema 内省；PG 的 schema 参数=模式、db 参数=库名，可跨库）。含注释/默认值/自增等属性元数据 */
export async function listColumns(connectionId: string, schema: string, table: string, db?: string): Promise<DbColumn[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT 
        ordinal_position AS ordinal_position,
        column_name AS column_name,
        data_type AS data_type,
        column_type AS column_type,
        is_nullable AS is_nullable,
        column_key AS column_key,
        extra AS extra,
        column_default AS column_default,
        column_comment AS column_comment,
        collation_name AS collation_name
       FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      [schema, table],
    )) as [Record<string, unknown>[], unknown[]];
    return rows.map((r) => ({
      name: r.column_name as string,
      dataType: r.data_type as string,
      nullable: (r.is_nullable as string) === 'YES',
      key: (r.column_key as string) || undefined,
      ordinal: Number(r.ordinal_position),
      fullType: (r.column_type as string) || undefined,
      extra: (r.extra as string) || undefined,
      defaultValue: r.column_default === null ? undefined : String(r.column_default),
      comment: (r.column_comment as string) || undefined,
      collation: (r.collation_name as string) || undefined,
    }));
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    // schema 精确匹配；schema 为空时退化为排除系统模式的全局查找。
    // col_description 取列注释；information_schema 无注释信息，需走 pg_description
    const s = schema?.trim();
    const colSelect = `SELECT c.ordinal_position, c.column_name, c.data_type, c.is_nullable,
                    c.character_maximum_length, c.numeric_precision, c.numeric_scale, c.column_default,
                    c.collation_name, c.is_identity,
                    col_description(format('%I.%I', c.table_schema, c.table_name)::regclass, c.ordinal_position) AS col_comment`;
    const cols = (
      s
        ? await pgPool.query(
            `${colSelect}
             FROM information_schema.columns c
             WHERE c.table_schema = $1 AND c.table_name = $2 ORDER BY c.ordinal_position`,
            [s, table],
          )
        : await pgPool.query(
            `${colSelect}
             FROM information_schema.columns c
             WHERE c.table_schema NOT IN ('pg_catalog','information_schema') AND c.table_name = $1 ORDER BY c.ordinal_position`,
            [table],
          )
    ).rows as Record<string, unknown>[];
    // 主键识别（pg_index）：PG 的 information_schema 不暴露 column_key，单独查一次
    const pk = s
      ? (
          await pgPool.query(
            `SELECT a.attname AS col
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
             WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2`,
            [s, table],
          )
        ).rows.map((r: Record<string, unknown>) => r.col as string)
      : [];
    return cols.map((r) => {
      const data_type = r.data_type as string;
      const maxLen = r.character_maximum_length as number | null;
      const numPrec = r.numeric_precision as number | null;
      const numScale = r.numeric_scale as number | null;
      // ⚠️ information_schema 对 real/double precision 会给出误导性的 numeric_precision（real=24 / double=53），
      // 但这些类型不接受长度/精度参数；numeric_scale 同理仅 numeric/decimal 适用。若直接拼成 real(24) / double precision(53)，
      // 建表会报 "syntax error at or near ("。故按类型分别取值，避免生成非法类型声明。
      let fullType: string;
      if (data_type === 'numeric' || data_type === 'decimal') {
        if (numPrec != null && numScale != null) fullType = `${data_type}(${numPrec},${numScale})`;
        else if (numPrec != null) fullType = `${data_type}(${numPrec})`;
        else fullType = data_type;
      } else if (/^(character varying|varchar|character|char|bpchar)$/i.test(data_type)) {
        fullType = maxLen != null ? `${data_type}(${maxLen})` : data_type;
      } else {
        fullType = data_type;
      }
      const def = r.column_default as string | null;
      // nextval(...) 序列默认值即 PG 的 auto_increment 等价物；GENERATED AS IDENTITY 标识列单独标记
      const isIdentity = (r.is_identity as string) === 'YES';
      const extra = isIdentity ? 'identity' : def && /nextval\(/i.test(def) ? 'auto_increment' : undefined;
      return {
        name: r.column_name as string,
        dataType: r.data_type as string,
        nullable: (r.is_nullable as string) === 'YES',
        key: pk.includes(r.column_name as string) ? ('PRI' as const) : undefined,
        ordinal: Number(r.ordinal_position),
        fullType,
        extra,
        defaultValue: def ?? undefined,
        comment: (r.col_comment as string) || undefined,
        collation: (r.collation_name as string) || undefined,
      };
    });
  }
  if (getOracle(connectionId)) return oraListColumns(connectionId, schema, table);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出库内的模式（PG 专有层级：库 → 模式 → 对象；MySQL 无模式概念返回空数组）。db 指定跨库内省目标 */
export async function listSchemas(connectionId: string, db?: string): Promise<string[]> {
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (!pgPool) return [];
  // public 排最前（Navicat 习惯），排除 pg_ 内部模式与 information_schema（Navicat 默认隐藏系统模式），
  // 并仅列出当前连接账号对该模式有 USAGE 权限者（按账号权限过滤）
  const res = await pgPool.query(
    `SELECT nspname FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
       AND has_schema_privilege(nspname, 'USAGE')
     ORDER BY (nspname <> 'public'), nspname`,
  );
  return res.rows.map((r: Record<string, unknown>) => r.nspname as string);
}

/** 可内省的数据库对象类型（树上的固定分类节点） */
export type DbObjKind = 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure';

/** PG 库节点下的元数据分类（Navicat 风格：模式之外的服务器级对象） */
export type PgMetaKind = 'event_trigger' | 'extension' | 'tablespace' | 'role' | 'sysinfo';

/**
 * 列出 PG 库节点的元数据分类内容（跨库时真实连到目标库）：
 * - event_trigger: pg_event_trigger 事件触发器名；
 * - extension: pg_extension 已安装扩展；
 * - tablespace: pg_tablespace 表空间（存储）；
 * - role: pg_roles 角色（排除 pg_ 内置）；
 * - sysinfo: 系统信息（库名/用户/主机/版本）。
 */
export async function listPgMeta(connectionId: string, db: string | undefined, kind: PgMetaKind): Promise<string[]> {
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (!pgPool) throw new Error('该连接不是 PostgreSQL 类型或未建立连接');
  if (kind === 'sysinfo') {
    const r = await pgPool.query(
      `SELECT current_database() AS db, current_user AS usr, version() AS ver,
              inet_server_addr()::text AS addr, inet_server_port() AS port`,
    );
    const v = (r.rows[0] ?? {}) as Record<string, unknown>;
    return [
      `数据库: ${String(v.db ?? '')}`,
      `用户: ${String(v.usr ?? '')}`,
      `主机: ${v.addr ? String(v.addr) : 'localhost'}:${v.port ? String(v.port) : '5432'}`,
      `版本: ${String(v.ver ?? '').split(',')[0].split(' on ')[0]}`,
    ];
  }
  const sql: Record<Exclude<PgMetaKind, 'sysinfo'>, string> = {
    event_trigger: `SELECT evtname AS n FROM pg_event_trigger ORDER BY 1`,
    extension: `SELECT extname AS n FROM pg_extension ORDER BY 1`,
    tablespace: `SELECT spcname AS n FROM pg_tablespace ORDER BY (spcname <> 'pg_default'), spcname`,
    role: `SELECT rolname AS n FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1`,
  };
  const res = await pgPool.query(sql[kind]);
  return res.rows.map((r: Record<string, unknown>) => r.n as string);
}

/** 可带注释内省的对象类型（表/视图/物化视图清单页） */
export type DbMetaKind = 'table' | 'view' | 'mview';

/**
 * 按模式 + 类型列出对象并附注释（DBeaver 点击「表」分类的编辑器清单；PG 可经 db 参数跨库）。
 * - PG：pg_class + obj_description（table 含分区表 r/p；view=v；mview=m）；
 * - MySQL：information_schema.tables（table_comment / 视图无注释）。
 */
/**
 * 给 COUNT(*) 查询加超时保护：大表全表扫描可能几十秒，不能阻塞整个表列表。
 *
 * 注意：Promise.race 只是让调用方不再等待，服务端查询可能仍在跑（mysql2/pg 无单查询取消 API），
 * 但连接池会在查询结束后自动归还；用户侧体验是列表秒出、大表行数显示 ~估算值。
 */
const COUNT_TIMEOUT_MS = 3000;
function withCountTimeout<T>(p: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), COUNT_TIMEOUT_MS); }),
  ]);
}

export async function listObjectsMeta(connectionId: string, kind: DbMetaKind, schema: string, db?: string): Promise<DbObjectMeta[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const type = kind === 'table' ? 'BASE TABLE' : 'VIEW';
    const [rows] = (await mysqlPool.query(
      `SELECT table_name AS name, table_comment AS comment,
              table_rows AS row_count, (data_length + index_length) AS size_bytes,
              engine AS engine, table_collation AS collation,
              create_time AS created_at, update_time AS updated_at
       FROM information_schema.tables
       WHERE table_schema = ? AND table_type = ?
       ORDER BY table_name`,
      [schema, type],
    )) as [Record<string, unknown>[], unknown[]];
    const metas = rows.map((r) => ({
      name: r.name as string,
      comment: (r.comment as string) || undefined,
      // 先放估算值作为兜底：真实 COUNT 成功会覆盖；超时/失败时保留并标记 rowsEstimated=true（UI 显示 ~）
      rows: r.row_count == null ? undefined : Number(r.row_count),
      rowsEstimated: true,
      sizeBytes: r.size_bytes == null ? undefined : Number(r.size_bytes),
      engine: (r.engine as string) || undefined,
      collation: (r.collation as string) || undefined,
      createdAt: fmtDt(r.created_at),
      updatedAt: fmtDt(r.updated_at),
    }));
    // 真实行数：一次 UNION ALL 批量 COUNT(*)（单往返），分批 100 张防单条 SQL 过长。
    // 只统计实体表（BASE TABLE），视图/物化视图无 COUNT 语义。失败不阻塞清单（行数留空）。
    if (type === 'BASE TABLE') {
      const targets = metas.filter((m) => /^[\w$]+$/.test(m.name));
      for (let i = 0; i < targets.length; i += 100) {
        const batch = targets.slice(i, i + 100);
        if (!batch.length) continue;
        const union = batch.map((m) => `SELECT ? AS t, COUNT(*) AS c FROM \`${m.name.replace(/`/g, '``')}\``).join(' UNION ALL ');
        try {
          const result = await withCountTimeout(mysqlPool.query(union, batch.map((m) => m.name)));
          if (!result) continue; // 超时：保留估算值 + rowsEstimated=true
          const [crs] = result as [Record<string, unknown>[], unknown[]];
          const cnt = new Map(crs.map((r) => [String(r.t), Number(r.c)]));
          for (const m of batch) {
            const n = cnt.get(m.name);
            if (n != null) { m.rows = n; m.rowsEstimated = false; }
          }
        } catch {
          /* 单批失败：保留估算值 */
        }
      }
    }
    return metas;
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    // 'f' = foreign table（dblink / postgres_fdw 映射过来的外部表）。
    // 不加 'f' 时，dblink 同步过来的 schema 下清单与计数都会是空。
    const relkind = kind === 'table' ? "('r','p','f')" : kind === 'view' ? "('v')" : "('m')";
    // 行数取 reltuples 统计估算（analyze 后才准）；大小 = 表 + 索引 + toast（视图无存储返回 NULL）
    const baseSelect = `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment,
              c.reltuples::bigint AS row_estimate,
              CASE WHEN c.relkind IN ('r','p','m') THEN pg_total_relation_size(c.oid) END AS size_bytes,`;
    const baseFrom = `FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_stat_all_tables st ON st.relid = c.oid
       WHERE n.nspname = $1 AND c.relkind IN ${relkind}
       ORDER BY c.relname`;
    // 修改时间：Vastbase/openGauss 的 pg_stat_all_tables.last_data_changed 即「最后一条数据被 INSERT/UPDATE/DELETE 的时间」；
    // 原生 PG 无该列（42703）→ 降级为最近 vacuum/analyze 统计时间（GREATEST 忽略 NULL，全空返回 NULL）
    let res;
    try {
      res = await pgPool.query(`${baseSelect}\n              st.last_data_changed AS updated_at\n       ${baseFrom}`, [schema]);
    } catch (e) {
      if (!isUndefinedColumn(e) && !isUndefinedTable(e)) throw e;
      res = await pgPool.query(
        `${baseSelect}\n              GREATEST(st.last_vacuum, st.last_autovacuum, st.last_analyze, st.last_autoanalyze) AS updated_at\n       ${baseFrom}`,
        [schema],
      );
    }
    const metas: DbObjectMeta[] = res.rows.map((r: Record<string, unknown>) => ({
      name: r.name as string,
      comment: (r.comment as string) || undefined,
      // 先放 reltuples 估算作兜底：真实 COUNT 成功会覆盖；超时/失败保留并标记 rowsEstimated。
      // reltuples 为 0/-1（未统计）时留空，避免显示误导性的 0。
      rows: kind !== 'view' && r.row_estimate != null && Number(r.row_estimate) > 0 ? Number(r.row_estimate) : undefined,
      rowsEstimated: true,
      sizeBytes: r.size_bytes == null ? undefined : Number(r.size_bytes),
      updatedAt: fmtDt(r.updated_at),
    }));
    // 创建时间：Vastbase/openGauss 用 pg_object.ctime（对象真实创建时间，无需文件权限）；
    // 原生 PG 无 pg_object（42P01）或权限不足 → 降级为关系文件 ctime（pg_stat_file，需超级用户 / pg_read_server_files）
    if (kind !== 'view') {
      try {
        const cr = await pgPool.query(
          `SELECT c.relname AS name, po.ctime AS created_at
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_object po ON po.object_oid = c.oid
           WHERE n.nspname = $1 AND c.relkind IN ('r','p','m','f')`,
          [schema],
        );
        const createdMap = new Map(cr.rows.map((r: Record<string, unknown>) => [String(r.name), fmtDt(r.created_at)]));
        for (const m of metas) {
          const ct = createdMap.get(m.name);
          if (ct) m.createdAt = ct;
          // 修改时间兜底：统计口径（last_data_changed / vacuum / analyze）为空时，回退到创建时间，避免整列留空
          if (!m.updatedAt && ct) m.updatedAt = ct;
        }
      } catch {
        // Vastbase 之外的 PG：文件 ctime 兜底
        try {
          const cr = await pgPool.query(
            `SELECT c.relname AS name, (pg_stat_file(pg_relation_filepath(c.oid))).creation AS created_at
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind IN ('r','p','m','f')`,
            [schema],
          );
          const createdMap = new Map(cr.rows.map((r: Record<string, unknown>) => [String(r.name), fmtDt(r.created_at)]));
          for (const m of metas) {
            const ct = createdMap.get(m.name);
            if (ct) m.createdAt = ct;
            if (!m.updatedAt && ct) m.updatedAt = ct;
          }
        } catch {
          /* 都失败则创建时间保持留空 */
        }
      }
    }
    // 真实行数：所有实体表统一 COUNT(*)（批量 UNION，分批 100 张防单条 SQL 过长），
    // 不再用 reltuples 估算（删空后统计值滞后会显示旧行数）。失败不阻塞清单（行数留空）。
    if (kind !== 'view') {
      const targets = metas.filter((m) => /^[\w]+$/.test(m.name));
      const qid = (s: string) => `"${s.replace(/"/g, '""')}"`;
      for (let i = 0; i < targets.length; i += 100) {
        const batch = targets.slice(i, i + 100);
        if (!batch.length) continue;
        const union = batch
          .map((m) => `SELECT '${m.name.replace(/'/g, "''")}' AS t, COUNT(*)::bigint AS c FROM ${qid(schema)}.${qid(m.name)}`)
          .join(' UNION ALL ');
        try {
          const cr = await withCountTimeout(pgPool.query(union));
          if (!cr) continue; // 超时：保留 reltuples 估算 + rowsEstimated=true
          const cnt = new Map(cr.rows.map((r: Record<string, unknown>) => [String(r.t), Number(r.c)]));
          for (const m of batch) {
            const n = cnt.get(m.name);
            if (n != null) { m.rows = n; m.rowsEstimated = false; }
          }
        } catch {
          /* 单批失败：保留估算值 */
        }
      }
    }
    return metas;
  }
  if (getOracle(connectionId)) return oraListObjectsMeta(connectionId, kind === 'mview' ? 'table' : kind, schema);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 判断 PG 错误是否为「关系不存在」（SQLSTATE 42P01）。
 * Vastbase/openGauss 等国产 PG 兼容库缺少 pg_matviews / pg_sequences 等高版本系统视图，
 * 查询这些视图会抛 42P01，需要降级到兼容的替代来源。
 */
function isUndefinedTable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '42P01';
}

/** 判断 PG 错误是否为「列不存在」（SQLSTATE 42703）：方言间系统视图列差异（如 last_data_changed_time 仅 openGauss 系有）降级用 */
function isUndefinedColumn(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '42703';
}

/**
 * 按模式 + 类型列出对象名（真实系统表内省；PG 可经 db 参数跨库）。
 * - PG：information_schema / pg_matviews / pg_sequences / pg_proc；
 *   Vastbase/openGauss：pg_matviews→gs_matviews 降级、pg_sequences→information_schema.sequences 降级；
 * - MySQL：仅支持 table / view（schema 参数 = 数据库名）。
 */
export async function listObjects(connectionId: string, kind: DbObjKind, schema: string, db?: string): Promise<string[]> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  const s = (schema || '').trim();
  if (!s) throw new Error('模式名为空');
  if (pgPool) {
    switch (kind) {
      case 'table':
        // 用 pg_class.relkind 而非 information_schema.table_type：
        // dblink / postgres_fdw 映射的外部表 relkind='f'，但 table_type='FOREIGN'，
        // 只认 BASE TABLE 会把它们全部漏掉（左树计数 + 对象清单都为空）。
        // relkind 口径在 PG 与 Vastbase/openGauss 一致。
        return (
          await pgPool.query(
            "SELECT c.relname AS table_name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r','p','f') ORDER BY c.relname",
            [s],
          )
        ).rows.map((r: Record<string, unknown>) => r.table_name as string);
      case 'view':
        return (
          await pgPool.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'VIEW' ORDER BY table_name",
            [s],
          )
        ).rows.map((r: Record<string, unknown>) => r.table_name as string);
      case 'mview': {
        // Vastbase/openGauss 无 pg_matviews：先试标准 PG 视图，42P01 时降级 gs_matviews，再不行返回空
        try {
          return (
            await pgPool.query('SELECT matviewname FROM pg_matviews WHERE schemaname = $1 ORDER BY matviewname', [s])
          ).rows.map((r: Record<string, unknown>) => r.matviewname as string);
        } catch (e) {
          if (!isUndefinedTable(e)) throw e;
          try {
            return (
              await pgPool.query('SELECT matviewname FROM gs_matviews WHERE schemaname = $1 ORDER BY matviewname', [s])
            ).rows.map((r: Record<string, unknown>) => r.matviewname as string);
          } catch {
            return [];
          }
        }
      }
      case 'sequence': {
        // Vastbase/openGauss 无 pg_sequences（PG10+ 视图）：降级到 SQL 标准的 information_schema.sequences
        try {
          return (
            await pgPool.query('SELECT sequencename FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename', [s])
          ).rows.map((r: Record<string, unknown>) => r.sequencename as string);
        } catch (e) {
          if (!isUndefinedTable(e)) throw e;
          return (
            await pgPool.query(
              'SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = $1 ORDER BY sequence_name',
              [s],
            )
          ).rows.map((r: Record<string, unknown>) => r.sequence_name as string);
        }
      }
      case 'function':
        // 带参数签名（Navicat 风格：name(args)），按 oid 去重后按名排序；排除存储过程（prokind='p'）
        return (
          await pgPool.query(
            `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS fname
             FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
             WHERE n.nspname = $1 AND p.prokind <> 'p' ORDER BY fname`,
            [s],
          )
        ).rows.map((r: Record<string, unknown>) => r.fname as string);
      case 'procedure':
        // 存储过程（prokind='p'，PG 11+），带参数签名
        return (
          await pgPool.query(
            `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS pname
             FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
             WHERE n.nspname = $1 AND p.prokind = 'p' ORDER BY pname`,
            [s],
          )
        ).rows.map((r: Record<string, unknown>) => r.pname as string);
    }
  }
  if (mysqlPool) {
    if (kind === 'table' || kind === 'view') {
      const type = kind === 'table' ? 'BASE TABLE' : 'VIEW';
      const [rows] = (await mysqlPool.query(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_type = ? ORDER BY table_name',
        [s, type],
      )) as [Record<string, unknown>[], unknown[]];
      return rows.map((r) => r.table_name ?? r.TABLE_NAME).filter(Boolean).map(String);
    }
    if (kind === 'procedure') {
      // MySQL 存储过程（ROUTINES.ROUTINE_TYPE='PROCEDURE'；MySQL 无重载，名称不带签名）
      const [rows] = (await mysqlPool.query(
        "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE' ORDER BY ROUTINE_NAME",
        [s],
      )) as [Record<string, unknown>[], unknown[]];
      return rows.map((r) => r.ROUTINE_NAME).filter(Boolean).map(String);
    }
    return []; // MySQL 无物化视图/序列/函数树
  }
  if (getOracle(connectionId)) return oraListObjects(connectionId, kind, s);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 校验用户输入的原生 WHERE / ORDER BY 片段（Navicat 风格筛选栏）。
 * 只拦截明显危险内容（多语句分号、SQL 注释），其余作为合法 SQL 表达式拼进查询——
 * 本身是数据库管理工具，用户有完整的查询权限，这里防的是误操作而非恶意用户。
 */
function sanitizeFilterFragment(kind: 'where' | 'order by', raw: string | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/;/.test(s) || /--/.test(s) || /\/\*/.test(s)) throw new Error(`${kind} 条件中不允许包含分号或 SQL 注释（-- /*）`);
  return s;
}

/** 预览单表数据（MySQL：db.table；PG：schema.table 限定、db 参数选库（跨库，直接在目标库池上执行）；限制行数；offset>0 翻页（滚动加载）；filter.where/order by 为原生 SQL 片段，回车触发） */
export async function tableData(connectionId: string, schema: string | undefined, table: string, limit = 200, db?: string, offset = 0, filter?: { where?: string; orderBy?: string }): Promise<QueryResult> {
  const start = Date.now();
  const off = Math.max(0, Math.trunc(offset) || 0);
  const where = sanitizeFilterFragment('where', filter?.where);
  const orderBy = sanitizeFilterFragment('order by', filter?.orderBy);
  const whereCl = where ? ` WHERE ${where}` : '';
  const orderCl = orderBy ? ` ORDER BY ${orderBy}` : '';
  if (getMysql(connectionId)) {
    const sql = schema
      ? `SELECT * FROM \`${schema.replace(/`/g, '``')}\`.\`${table.replace(/`/g, '``')}\`${whereCl}${orderCl} LIMIT ${limit} OFFSET ${off}`
      : `SELECT * FROM ${quoteIdent(table)}${whereCl}${orderCl} LIMIT ${limit} OFFSET ${off}`;
    return runSql(connectionId, sql);
  }
  if (getPg(connectionId)) {
    const pool = await getPgPool(connectionId, db);
    const sql = schema
      ? `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)}${whereCl}${orderCl} LIMIT ${limit} OFFSET ${off}`
      : `SELECT * FROM ${quoteIdent(table)}${whereCl}${orderCl} LIMIT ${limit} OFFSET ${off}`;
    try {
      return mapPgResult(await pool.query({ text: sql }), sql, start);
    } catch (err) {
      throw new Error(`SQL 执行失败: ${(err as Error).message}`);
    }
  }
  if (getOracle(connectionId)) return oraTableData(connectionId, schema, table, limit, off, filter);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 标识符转义（防注入式表名拼接，仅用于内部生成 SQL） */
function quoteIdent(name: string): string {
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) return name;
  return `"${name.replace(/"/g, '""')}"`;
}

/** 校验列类型文本（防注入：仅允许 类型名 / 多词类型 / 长度精度括号，如 varchar(64)、timestamp with time zone） */
function assertColumnType(t: string): string {
  const s = (t || '').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_ ]*(\s*\(\s*\d+(\s*,\s*\d+)?\s*\))?$/.test(s)) {
    throw new Error(`不支持的列类型：${t}（示例：varchar(64) / integer / timestamp）`);
  }
  return s;
}

/** 表限定名（MySQL：`db`.`table`；PG：schema.table） */
function qualifiedTable(dialect: 'mysql' | 'pg', schema: string | undefined, table: string): string {
  const t = dialect === 'mysql' ? `\`${table.replace(/`/g, '``')}\`` : quoteIdent(table);
  if (!schema?.trim()) return t;
  const s = dialect === 'mysql' ? `\`${schema.replace(/`/g, '``')}\`` : quoteIdent(schema);
  return `${s}.${t}`;
}

/** 校验排序规则名（防注入：仅允许字母数字下划线点，如 C / zh_CN.utf8 / utf8mb4_general_ci） */
function assertCollation(c: string): string {
  const s = (c || '').trim();
  if (!/^[a-zA-Z0-9_.]+$/.test(s)) throw new Error(`非法排序规则：${c}`);
  return s;
}

/** 新增表字段（属性页「新增字段」→ ALTER TABLE ADD COLUMN；PG 注释另发 COMMENT ON COLUMN） */
export async function addColumn(connectionId: string, schema: string | undefined, table: string, col: DbColumnSpec, db?: string): Promise<void> {
  const name = (col?.name || '').trim();
  if (!name) throw new Error('列名不能为空');
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`非法列名：${name}`);
  const type = assertColumnType(col?.fullType || '');

  const mysqlPool = getMysql(connectionId);
  const parts = [`${quoteIdent(name)} ${type}`];
  if (!col.nullable) parts.push('NOT NULL');
  if (col.defaultValue != null && String(col.defaultValue).trim() !== '') parts.push(`DEFAULT ${String(col.defaultValue).trim()}`);

  if (mysqlPool) {
    if (col.autoIncrement) parts.push('AUTO_INCREMENT');
    const colDef = `${parts.join(' ')}${col.comment ? ` COMMENT '${col.comment.replace(/'/g, "''")}'` : ''}`;
    try {
      await mysqlPool.query(`ALTER TABLE ${qualifiedTable('mysql', schema, table)} ADD COLUMN ${colDef}`);
    } catch (err) {
      const msg = (err as Error).message || '';
      // MySQL 约束：自增列必须是键（主键/唯一索引），报错时给可操作的提示
      if (col.autoIncrement && /key|index|auto_increment/i.test(msg)) {
        throw new Error(`${msg}（提示：MySQL 自增列必须定义为主键或唯一索引，可先不加自增，或随后为其建主键）`);
      }
      throw err;
    }
    return;
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    // PG 专属：标识列（GENERATED ... AS IDENTITY，仅整型）与排序规则（COLLATE）
    if (col.identity) {
      if (!/^(smallint|integer|bigint)/i.test(type)) throw new Error('PG 标识列仅支持 smallint / integer / bigint 类型');
      parts.push(col.identity === 'always' ? 'GENERATED ALWAYS AS IDENTITY' : 'GENERATED BY DEFAULT AS IDENTITY');
    }
    const collation = col.collation?.trim() ? `"${assertCollation(col.collation)}"` : '';
    const colDef = collation ? `${parts[0]} COLLATE ${collation} ${parts.slice(1).join(' ')}` : parts.join(' ');
    await pgPool.query(`ALTER TABLE ${qualifiedTable('pg', schema, table)} ADD COLUMN ${colDef}`);
    if (col.comment) {
      await pgPool.query(`COMMENT ON COLUMN ${qualifiedTable('pg', schema, table)}.${quoteIdent(name)} IS '${col.comment.replace(/'/g, "''")}'`);
    }
    return;
  }
  if (getOracle(connectionId)) {
    await oraAddColumn(connectionId, schema, table, col);
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 删除表字段（属性页行内「删除」→ ALTER TABLE DROP COLUMN） */
export async function dropColumn(connectionId: string, schema: string | undefined, table: string, column: string, db?: string): Promise<void> {
  const name = (column || '').trim();
  if (!name) throw new Error('列名不能为空');
  const mysqlPool = getMysql(connectionId);
  const qCol = mysqlPool ? `\`${name.replace(/`/g, '``')}\`` : quoteIdent(name);
  if (mysqlPool) {
    await mysqlPool.query(`ALTER TABLE ${qualifiedTable('mysql', schema, table)} DROP COLUMN ${qCol}`);
    return;
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    await pgPool.query(`ALTER TABLE ${qualifiedTable('pg', schema, table)} DROP COLUMN ${qCol}`);
    return;
  }
  if (getOracle(connectionId)) {
    await oraDropColumn(connectionId, schema, table, column);
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** SET NOT NULL 预检失败的可读提示（附修复建议 SQL） */
function notNullPrecheckMsg(col: string, nullCount: number, tbl: string): string {
  return (
    `字段 "${col}" 有 ${nullCount} 行空值，无法设置为 NOT NULL。\n` +
    `请先处理空值，例如：UPDATE ${tbl} SET "${col}" = <默认值> WHERE "${col}" IS NULL;`
  );
}

/**
 * 修改表字段（属性页双击编辑 → 仅提交发生变化的字段）。
 * - MySQL：类型/空性/默认值/注释合并为一条 MODIFY（或重命名时 CHANGE），需拼完整列定义（MySQL 语义要求）；
 * - PG：RENAME / TYPE / SET-DROP NOT NULL / SET-DROP DEFAULT / COMMENT 分语句执行；
 * - Oracle：见 oraAlterColumn（RENAME + MODIFY + COMMENT）。
 * - dryRun=true 时只生成 SQL 不执行、不做空值预检（结构页预操作预览，语句与真实执行完全一致）。
 */
export async function alterColumn(connectionId: string, schema: string | undefined, table: string, oldName: string, spec: DbColumnAlterSpec, db?: string, dryRun = false): Promise<string[] | void> {
  const old = (oldName || '').trim();
  if (!old) throw new Error('原列名不能为空');
  const name = (spec.name ?? old).trim();
  if (!name) throw new Error('列名不能为空');

  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`非法列名：${name}`);
    if (spec.fullType === undefined && (spec.nullable !== undefined || spec.defaultValue !== undefined || spec.comment !== undefined)) {
      throw new Error('MySQL 修改列需同时提供完整类型定义（请在类型列一并确认）');
    }
    if (spec.fullType === undefined) return dryRun ? [] : undefined; // 无任何变化直接返回
    // MySQL 需要完整列定义：[CHANGE/MODIFY] 列名 类型 + [NOT NULL] + [DEFAULT] + [COMMENT]
    const qName = `\`${name.replace(/`/g, '``')}\``;
    // SET NOT NULL 前预检空值：避免数据库端报晦涩错误（MySQL 1138 Invalid use of NULL value）
    if (!dryRun && spec.nullable === false) {
      const [rows] = await mysqlPool.query(`SELECT COUNT(*) AS n FROM ${qualifiedTable('mysql', schema, table)} WHERE ${qName} IS NULL`);
      const n = Number((rows as Array<{ n: number }>)[0]?.n ?? 0);
      if (n > 0) throw new Error(notNullPrecheckMsg(name, n, qualifiedTable('mysql', schema, table)));
    }
    const parts = [name !== old ? `CHANGE COLUMN \`${old.replace(/`/g, '``')}\`` : 'MODIFY COLUMN'];
    parts.push(`${qName} ${assertColumnType(spec.fullType)}`);
    if (spec.nullable === false) parts.push('NOT NULL');
    if (spec.defaultValue !== undefined) {
      const dv = String(spec.defaultValue).trim();
      if (dv !== '') parts.push(`DEFAULT ${dv}`);
    }
    if (spec.comment !== undefined && String(spec.comment).trim() !== '') parts.push(`COMMENT '${String(spec.comment).replace(/'/g, "''")}'`);
    if (spec.autoIncrement) parts.push('AUTO_INCREMENT');
    const sql = `ALTER TABLE ${qualifiedTable('mysql', schema, table)} ${parts.join(' ')}`;
    if (dryRun) return [sql];
    await mysqlPool.query(sql);
    return;
  }

  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error(`非法列名：${name}`);
    const qName = quoteIdent(name);
    const qOld = quoteIdent(old);
    const tbl = qualifiedTable('pg', schema, table);
    const sqls: string[] = [];
    // 1. 改名（后续语句用新名）
    if (name !== old) sqls.push(`ALTER TABLE ${tbl} RENAME COLUMN ${qOld} TO ${qName}`);
    // 2. 类型（带 USING 自动尝试隐式/显式转换，如 varchar→integer）
    if (spec.fullType !== undefined) {
      const t = assertColumnType(spec.fullType);
      sqls.push(`ALTER TABLE ${tbl} ALTER COLUMN ${qName} TYPE ${t} USING ${qName}::${t}`);
    }
    // 3. 空性（SET NOT NULL 前预检空值：PG 会报晦涩的 "column X contains null values"）
    if (spec.nullable !== undefined) {
      if (!dryRun && !spec.nullable) {
        const r = await pgPool.query(`SELECT COUNT(*)::bigint AS n FROM ${tbl} WHERE ${qName} IS NULL`);
        const n = Number(r.rows?.[0]?.n ?? 0);
        if (n > 0) throw new Error(notNullPrecheckMsg(name, n, tbl));
      }
      sqls.push(`ALTER TABLE ${tbl} ALTER COLUMN ${qName} ${spec.nullable ? 'DROP' : 'SET'} NOT NULL`);
    }
    // 4. 默认值（空串 = DROP DEFAULT）
    if (spec.defaultValue !== undefined) {
      const dv = String(spec.defaultValue).trim();
      sqls.push(`ALTER TABLE ${tbl} ALTER COLUMN ${qName} ${dv === '' ? 'DROP DEFAULT' : `SET DEFAULT ${dv}`}`);
    }
    // 5. 注释（空串 = 置 NULL）
    if (spec.comment !== undefined) {
      const c = String(spec.comment).trim();
      sqls.push(`COMMENT ON COLUMN ${tbl}.${qName} IS ${c === '' ? 'NULL' : `'${c.replace(/'/g, "''")}'`}`);
    }
    if (dryRun) return sqls;
    for (const s of sqls) await pgPool.query(s);
    return;
  }

  if (getOracle(connectionId)) {
    return oraAlterColumn(connectionId, schema, table, old, spec, dryRun);
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 删除对象（表/视图/物化视图/序列/函数/存储过程） */
export async function dropObject(
  connectionId: string,
  kind: 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure',
  schema: string,
  name: string,
  db?: string,
  cascade = false
): Promise<void> {
  const n = (name || '').trim();
  if (!n) throw new Error('对象名不能为空');
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const qName = `\`${n.replace(/`/g, '``')}\``;
    const qSchema = schema ? `\`${schema.replace(/`/g, '``')}\`` : '`information_schema`';
    if (kind === 'table') await mysqlPool.query(`DROP TABLE ${qSchema}.${qName}`);
    else if (kind === 'view') await mysqlPool.query(`DROP VIEW ${qSchema}.${qName}`);
    else if (kind === 'procedure') await mysqlPool.query(`DROP PROCEDURE ${qSchema}.${qName}`);
    else throw new Error(`MySQL 不支持删除 ${kind}`);
    return;
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const qName = quoteIdent(n);
    const qSchema = quoteIdent(schema);
    const cs = cascade ? ' CASCADE' : '';
    if (kind === 'table') await pgPool.query(`DROP TABLE ${qSchema}.${qName}${cs}`);
    else if (kind === 'view') await pgPool.query(`DROP VIEW ${qSchema}.${qName}${cs}`);
    else if (kind === 'mview') await pgPool.query(`DROP MATERIALIZED VIEW ${qSchema}.${qName}${cs}`);
    else if (kind === 'sequence') await pgPool.query(`DROP SEQUENCE ${qSchema}.${qName}${cs}`);
    else if (kind === 'function') await pgPool.query(`DROP FUNCTION ${qSchema}.${qName}${cs}`);
    else if (kind === 'procedure') await pgPool.query(`DROP PROCEDURE ${qSchema}.${quoteIdent(n.replace(/\s*\(.*\)\s*$/, ''))}${cs}`);
    else throw new Error(`PG 不支持删除 ${kind}`);
    return;
  }
  if (getOracle(connectionId)) {
    if (kind === 'table') await oraRunSql(connectionId, `DROP TABLE "${schema}"."${n}"${cascade ? ' CASCADE CONSTRAINTS' : ''}`);
    else if (kind === 'view') await oraRunSql(connectionId, `DROP VIEW "${schema}"."${n}"`);
    else if (kind === 'mview') await oraRunSql(connectionId, `DROP MATERIALIZED VIEW "${schema}"."${n}"`);
    else if (kind === 'sequence') await oraRunSql(connectionId, `DROP SEQUENCE "${schema}"."${n}"`);
    else if (kind === 'function') await oraRunSql(connectionId, `DROP FUNCTION "${schema}"."${n}"`);
    else if (kind === 'procedure') await oraRunSql(connectionId, `DROP PROCEDURE "${schema}"."${n}"`);
    else throw new Error(`Oracle 不支持删除 ${kind}`);
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 查询删除对象时会被 CASCADE 连带删除的依赖对象（用于确认框提示）。
 *
 * PG 用 pg_depend + pg_class（标准系统表，openGauss/Vastbase 兼容）；
 * 查询失败（权限/方言差异）时返回空数组——最坏情况是不提示依赖，不影响删除本身。
 */
export async function objectDependents(
  connectionId: string,
  kind: 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure',
  schema: string,
  name: string,
  db?: string,
): Promise<string[]> {
  const n = (name || '').trim();
  if (!n) return [];
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    try {
      const bare = kind === 'function' || kind === 'procedure' ? n.replace(/\s*\(.*\)\s*$/, '') : n;
      // 视图/物化视图依赖目标表：objid → pg_rewrite.ev_class（视图的 rule 引用表）
      // 序列依赖：objid → pg_class（sequence 的 owned by 列引用表）
      // 外键依赖：objid → pg_constraint（子表的外键引用父表）
      const sql = `
        SELECT DISTINCT depns.nspname AS schema, dep.relname AS name, dep.relkind AS rk
        FROM (
          SELECT rw.ev_class AS oid FROM pg_depend d JOIN pg_rewrite rw ON rw.oid = d.objid
            JOIN pg_class t ON t.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = t.relnamespace
            WHERE tn.nspname = $1 AND t.relname = $2
              AND d.classid = (SELECT oid FROM pg_class WHERE relname = 'pg_rewrite' LIMIT 1)
          UNION ALL
          SELECT s.oid FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
            JOIN pg_class t ON t.oid = d.refobjid JOIN pg_namespace tn ON tn.oid = t.relnamespace
            WHERE tn.nspname = $1 AND t.relname = $2
          UNION ALL
          SELECT fk.conrelid FROM pg_constraint fk JOIN pg_class t ON t.oid = fk.confrelid
            JOIN pg_namespace tn ON tn.oid = t.relnamespace
            WHERE tn.nspname = $1 AND t.relname = $2 AND fk.contype = 'f'
        ) x
        JOIN pg_class dep ON dep.oid = x.oid
        JOIN pg_namespace depns ON depns.oid = dep.relnamespace
        WHERE depns.nspname <> $1 OR dep.relname <> $2
        ORDER BY 1, 2`;
      const r = await pgPool.query(sql, [schema, bare]);
      const kindOf = (rk: string) => rk === 'v' ? 'view' : rk === 'm' ? 'mview' : rk === 'S' ? 'sequence' : 'table';
      return r.rows.map((x: Record<string, unknown>) => `${x.schema}.${x.name}（${kindOf(String(x.rk))}）`);
    } catch {
      return [];
    }
  }
  if (getMysql(connectionId)) {
    // MySQL 的视图依赖在 information_schema.views 里，外键在 KEY_COLUMN_USAGE
    try {
      const pool = db ? await getMysqlPool(connectionId, db) : getMysql(connectionId)!;
      const dbName = schema || getConnDatabase(connectionId);
      const [rows] = (await pool.query(
        `SELECT table_name AS name FROM information_schema.views WHERE table_schema = ? AND view_definition LIKE ?`,
        [dbName, `%${n}%`],
      )) as [Record<string, unknown>[], unknown[]];
      return rows.map((r) => `${dbName}.${r.name}（view）`);
    } catch {
      return [];
    }
  }
  return [];
}

/** 重命名对象（表/视图/物化视图/序列：MySQL 用 RENAME TABLE（对视图同样生效），PG 用 ALTER … RENAME TO，Oracle 仅支持表） */
export async function renameObject(
  connectionId: string,
  kind: 'table' | 'view' | 'mview' | 'sequence',
  schema: string,
  name: string,
  newName: string,
  db?: string
): Promise<void> {
  const n = (name || '').trim();
  const nn = (newName || '').trim();
  if (!n || !nn) throw new Error('对象名和新名称不能为空');
  if (n === nn) return;
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    if (kind !== 'table' && kind !== 'view') throw new Error(`MySQL 不支持重命名 ${kind}`);
    const q = (s: string) => `\`${s.replace(/`/g, '``')}\``;
    const qSchema = schema ? q(schema) : '`information_schema`';
    await mysqlPool.query(`RENAME TABLE ${qSchema}.${q(n)} TO ${qSchema}.${q(nn)}`);
    return;
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const qName = quoteIdent(n);
    const qSchema = quoteIdent(schema);
    const qNew = quoteIdent(nn);
    if (kind === 'table') await pgPool.query(`ALTER TABLE ${qSchema}.${qName} RENAME TO ${qNew}`);
    else if (kind === 'view') await pgPool.query(`ALTER VIEW ${qSchema}.${qName} RENAME TO ${qNew}`);
    else if (kind === 'mview') await pgPool.query(`ALTER MATERIALIZED VIEW ${qSchema}.${qName} RENAME TO ${qNew}`);
    else if (kind === 'sequence') await pgPool.query(`ALTER SEQUENCE ${qSchema}.${qName} RENAME TO ${qNew}`);
    else throw new Error(`PG 不支持重命名 ${kind}`);
    return;
  }
  if (getOracle(connectionId)) {
    if (kind !== 'table') throw new Error('Oracle 暂只支持重命名表');
    await oraRunSql(connectionId, `ALTER TABLE "${schema}"."${n}" RENAME TO "${nn}"`);
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出表索引（表设计器「索引」子页；PG/MySQL 经 information_schema，Oracle 经 ALL_INDEXES） */
export async function listIndexes(connectionId: string, schema: string, table: string, db?: string): Promise<DbIndex[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT s.INDEX_NAME AS name, s.NON_UNIQUE AS non_unique, s.COLUMN_NAME AS col, s.INDEX_TYPE AS method, s.SEQ_IN_INDEX AS seq
       FROM information_schema.STATISTICS s
       WHERE s.TABLE_SCHEMA = ? AND s.TABLE_NAME = ?
       ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX`,
      [schema, table],
    )) as [Record<string, unknown>[], unknown[]];
    const map = new Map<string, DbIndex>();
    for (const r of rows) {
      const n = r.name as string;
      if (!map.has(n)) map.set(n, { name: n, columns: [], unique: (r.non_unique as number) === 0, method: (r.method as string) || undefined });
      map.get(n)!.columns.push(r.col as string);
    }
    return [...map.values()];
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const res = await pgPool.query(
      `SELECT i.relname AS name, idx.indisunique AS is_unique, am.amname AS method,
              string_agg(a.attname, ',' ORDER BY array_position(idx.indkey, a.attnum)) AS cols
       FROM pg_index idx
       JOIN pg_class t ON t.oid = idx.indrelid
       JOIN pg_class i ON i.oid = idx.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(idx.indkey)
       WHERE n.nspname = $1 AND t.relname = $2
       GROUP BY i.relname, idx.indisunique, am.amname
       ORDER BY i.relname`,
      [schema, table],
    );
    return (res.rows as Record<string, unknown>[]).map((r) => ({
      name: r.name as string,
      columns: String(r.cols ?? '').split(',').filter(Boolean),
      unique: (r.is_unique as boolean) === true,
      method: (r.method as string) || undefined,
    }));
  }
  if (getOracle(connectionId)) return oraListIndexes(connectionId, schema, table);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出表外键（表设计器「外键」子页；PG/MySQL 经 information_schema，Oracle 经 ALL_CONSTRAINTS） */
export async function listForeignKeys(connectionId: string, schema: string, table: string, db?: string): Promise<DbForeignKey[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_col,
              r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA
       WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [schema, table],
    )) as [Record<string, unknown>[], unknown[]];
    const map = new Map<string, DbForeignKey>();
    for (const r of rows) {
      const n = r.name as string;
      if (!map.has(n)) {
        map.set(n, {
          name: n,
          columns: [],
          refTable: r.ref_table as string,
          refColumns: [],
          onUpdate: (r.on_update as string) || undefined,
          onDelete: (r.on_delete as string) || undefined,
        });
      }
      map.get(n)!.columns.push(r.col as string);
      map.get(n)!.refColumns.push(r.ref_col as string);
    }
    return [...map.values()];
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    // 兼容性说明：不可用 `JOIN LATERAL unnest(...) WITH ORDINALITY`（PG 9.4+ 语法），
    // GaussDB/openGauss/部分国产 PG 兼容库解析直接报语法错误。
    // 改用标量子查询 + ANY 数组匹配 + array_position 还原列顺序，等价且兼容 PG 9.5+ 与主流国产库。
    const res = await pgPool.query(
      `SELECT con.conname AS name,
              (SELECT array_agg(la.attname ORDER BY array_position(con.conkey, la.attnum))
                 FROM pg_attribute la
                WHERE la.attrelid = con.conrelid AND la.attnum = ANY (con.conkey)) AS cols,
              fc.relname AS ref_table,
              (SELECT array_agg(fa.attname ORDER BY array_position(con.confkey, fa.attnum))
                 FROM pg_attribute fa
                WHERE fa.attrelid = con.confrelid AND fa.attnum = ANY (con.confkey)) AS ref_cols,
              con.confupdtype::text AS on_update,
              con.confdeltype::text AS on_delete
       FROM pg_constraint con
       JOIN pg_class t ON t.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_class fc ON fc.oid = con.confrelid
       WHERE con.contype = 'f' AND n.nspname = $1 AND t.relname = $2`,
      [schema, table],
    );
    const mapUpd: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
    // array_agg 在部分兼容库/代理（GaussDB、国产 PG 系等）会返回 "{a,b}" 字符串而非数组，做双形态解析防 TypeError
    const toArr = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String)
        : String(v ?? '').replace(/^\{|\}$/g, '').split(',').map((s) => s.replace(/^"|"$/g, '').trim()).filter(Boolean);
    return (res.rows as Record<string, unknown>[]).map((r) => ({
      name: r.name as string,
      columns: toArr(r.cols),
      refTable: r.ref_table as string,
      refColumns: toArr(r.ref_cols),
      onUpdate: mapUpd[r.on_update as string] ?? (r.on_update as string),
      onDelete: mapUpd[r.on_delete as string] ?? (r.on_delete as string),
    }));
  }
  if (getOracle(connectionId)) return oraListForeignKeys(connectionId, schema, table);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 列出表触发器（表设计器「触发器」子页；PG/MySQL/Oracle 各走系统视图） */
export async function listTriggers(connectionId: string, schema: string, table: string, db?: string): Promise<DbTrigger[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_TIMING AS timing,
              EVENT_MANIPULATION AS events, ACTION_STATEMENT AS body
       FROM information_schema.TRIGGERS
       WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
       ORDER BY TRIGGER_NAME`,
      [schema, table],
    )) as [Record<string, unknown>[], unknown[]];
    return rows.map((r) => ({
      name: r.name as string,
      table: r.tbl as string,
      timing: (r.timing as string) || '',
      events: (r.events as string) || '',
      body: (r.body as string) || undefined,
    }));
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const res = await pgPool.query(
      `SELECT t.tgname AS name, c.relname AS tbl, t.tgtype::int AS tgtype, pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
       ORDER BY t.tgname`,
      [schema, table],
    );
    return (res.rows as Record<string, unknown>[]).map((r) => {
      const ty = Number(r.tgtype);
      const timing = ty & 2 ? 'BEFORE' : ty & 64 ? 'INSTEAD OF' : 'AFTER';
      const ev: string[] = [];
      if (ty & 4) ev.push('INSERT');
      if (ty & 8) ev.push('DELETE');
      if (ty & 16) ev.push('UPDATE');
      return {
        name: r.name as string,
        table: r.tbl as string,
        timing,
        events: ev.join(' OR '),
        body: (r.def as string) || undefined,
      };
    });
  }
  if (getOracle(connectionId)) return oraListTriggers(connectionId, schema, table);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 获取视图/物化视图定义（视图浏览器：可查看与编辑重建） */
export async function getViewDefinition(connectionId: string, kind: 'view' | 'mview', schema: string, name: string, db?: string): Promise<DbObjectDef> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(`SHOW CREATE VIEW \`${schema.replace(/`/g, '``')}\`.\`${name.replace(/`/g, '``')}\``)) as [Record<string, unknown>[], unknown[]];
    const r = rows[0] ?? {};
    return { name, kind, ddl: String(r['Create View'] ?? '') };
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    // format() 是 variadic "any"， PG 无法推断 $1/$2 类型 → 报 "could not determine data type of parameter $1"。
    // 显式 cast 为 text；同时用 pg_class 关联避免 regclass 强转在对象不存在时抛错。
    const def = (
      await pgPool.query(
        `SELECT pg_get_viewdef(c.oid, true) AS def
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1::text AND c.relname = $2::text AND c.relkind IN ('v','m')`,
        [schema, name],
      )
    ).rows[0]?.def as string | null;
    const head = kind === 'mview' ? `CREATE OR REPLACE MATERIALIZED VIEW ${quoteIdent(schema)}.${quoteIdent(name)} AS` : `CREATE OR REPLACE VIEW ${quoteIdent(schema)}.${quoteIdent(name)} AS`;
    return { name, kind, ddl: def ? `${head}\n${String(def)}` : head };
  }
  if (getOracle(connectionId)) return oraGetViewDef(connectionId, kind, schema, name);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 保存视图定义。
 *
 * PG 的 CREATE OR REPLACE VIEW 不允许改列名/删列（只能加列或改兼容类型）——
 * 用户把 file_no 改成 file_code 时服务端报 "cannot change name of view column"。
 * 因此 PG 用事务性重建：BEGIN → DROP VIEW → CREATE VIEW → COMMIT，失败 ROLLBACK。
 * MySQL / Oracle 的 CREATE OR REPLACE VIEW 支持改列名，直接执行用户 DDL。
 */
export async function saveViewDefinition(
  connectionId: string,
  kind: 'view' | 'mview',
  schema: string,
  name: string,
  ddl: string,
  db?: string,
): Promise<void> {
  const text = (ddl || '').trim().replace(/;+\s*$/, '');
  if (!text) throw new Error('视图定义为空');
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const obj = kind === 'mview' ? `MATERIALIZED VIEW ${quoteIdent(schema)}.${quoteIdent(name)}` : `VIEW ${quoteIdent(schema)}.${quoteIdent(name)}`;
      await client.query(`DROP ${obj}`);
      // 用户 DDL 通常是 CREATE OR REPLACE VIEW；DROP 后 OR REPLACE 也能建，但统一改成 CREATE 更干净。
      // 仅替换开头的 CREATE OR REPLACE，避免动到定义体里可能出现的同名文本。
      const createSql = text.replace(/^CREATE\s+OR\s+REPLACE\s+/i, 'CREATE ');
      await client.query(createSql);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return;
  }
  // MySQL / Oracle：OR REPLACE 支持改列名，直接执行
  await runSql(connectionId, text, db);
}

/** 获取函数/存储过程定义（函数浏览器） */
export async function getFunctionDefinition(connectionId: string, schema: string, name: string, db?: string): Promise<DbObjectDef> {
  // name 可能带参数签名（PG：name(args)）
  const m = name.match(/^([^(]+)(?:\s*\((.*)\))?$/);
  const bare = (m?.[1] ?? name).trim();
  const args = (m?.[2] ?? '').trim();
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT ROUTINE_DEFINITION AS def, ROUTINE_TYPE AS rtype, DTD_IDENTIFIER AS ret
       FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?`,
      [schema, bare],
    )) as [Record<string, unknown>[], unknown[]];
    const r = rows[0] ?? {};
    const def = String(r.def ?? '');
    const rtype = String(r.rtype ?? 'FUNCTION');
    const ret = r.ret ? ` RETURNS ${r.ret}` : '';
    return { name, kind: 'function', ddl: `CREATE ${rtype} ${quoteIdent(schema)}.${quoteIdent(bare)}${ret}\nBEGIN\n${def}\nEND` };
  }
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    const res = args
      ? await pgPool.query(
          `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
           WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3`,
          [schema, bare, args],
        )
      : await pgPool.query(
          `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON p.pronamespace = n.oid
           WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1`,
          [schema, bare],
        );
    return { name, kind: 'function', ddl: String((res.rows[0]?.def as string) ?? `-- 未找到函数定义：${name}`) };
  }
  if (getOracle(connectionId)) return oraGetFunctionDef(connectionId, schema, bare);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** 获取序列信息（序列浏览器：当前值/上下限/步长；MySQL 不支持序列） */
export async function getSequenceInfo(connectionId: string, schema: string, name: string, db?: string): Promise<DbSequenceInfo> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) throw new Error('MySQL 不支持序列对象（使用 AUTO_INCREMENT 自增列替代）');
  const pgPool = getPg(connectionId) ? await getPgPool(connectionId, db) : undefined;
  if (pgPool) {
    let r: Record<string, unknown> | undefined;
    try {
      const res = await pgPool.query(
        `SELECT min_value, max_value, increment_by, last_value, cycle FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`,
        [schema, name],
      );
      r = res.rows[0] as Record<string, unknown> | undefined;
    } catch (e) {
      // Vastbase/openGauss 无 pg_sequences：从 information_schema.sequences 取元数据，当前值从序列本体 SELECT last_value
      if (!isUndefinedTable(e)) throw e;
      const meta = await pgPool.query(
        `SELECT minimum_value, maximum_value, increment, cycle_option FROM information_schema.sequences
         WHERE sequence_schema = $1 AND sequence_name = $2`,
        [schema, name],
      );
      r = meta.rows[0] as Record<string, unknown> | undefined;
      if (!r) throw new Error(`序列不存在：${schema}.${name}`);
      let lastValue: unknown = null;
      try {
        const cur = await pgPool.query(`SELECT last_value FROM ${quoteIdent(schema)}.${quoteIdent(name)}`);
        lastValue = (cur.rows[0] as Record<string, unknown> | undefined)?.last_value;
      } catch {
        /* 序列无 SELECT 权限时当前值置空 */
      }
      return {
        name,
        currentValue: lastValue == null ? null : String(lastValue),
        minValue: r.minimum_value == null ? null : String(r.minimum_value),
        maxValue: r.maximum_value == null ? null : String(r.maximum_value),
        increment: r.increment == null ? null : String(r.increment),
        cycle: String(r.cycle_option ?? '').toUpperCase() === 'YES',
      };
    }
    if (!r) throw new Error(`序列不存在：${schema}.${name}`);
    return {
      name,
      currentValue: r.last_value == null ? null : String(r.last_value),
      minValue: r.min_value == null ? null : String(r.min_value),
      maxValue: r.max_value == null ? null : String(r.max_value),
      increment: r.increment_by == null ? null : String(r.increment_by),
      cycle: (r.cycle as boolean) === true,
    };
  }
  if (getOracle(connectionId)) return oraGetSequenceInfo(connectionId, schema, name);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 用户与权限管理：列出全部用户/角色。
 * - PG：pg_roles（排除 pg_ 内置）；
 * - MySQL：mysql.user（account_locked / password_expired / plugin / Super_priv）；
 * - Oracle：DBA_USERS（无权限回退 ALL_USERS 仅用户名）。
 * 跨方言统一为 {@link DbUser}。
 */
export async function listUsers(connectionId: string): Promise<DbUser[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const [rows] = (await mysqlPool.query(
      `SELECT User, Host, account_locked, password_expired, plugin, Super_priv
       FROM mysql.user ORDER BY User, Host`,
    )) as [Record<string, unknown>[], unknown[]];
    return rows.map((r) => ({
      name: String(r.User ?? ''),
      host: String(r.Host ?? ''),
      locked: String(r.account_locked ?? 'N') === 'Y',
      expired: String(r.password_expired ?? 'N') === 'Y',
      auth: r.plugin ? String(r.plugin) : undefined,
      superuser: String(r.Super_priv ?? 'N') === 'Y',
      canLogin: true,
      // 内置保留账号：界面据此禁用删除/改名等破坏性操作，并提示不可编辑
      builtin: MYSQL_RESERVED_USERS.has(String(r.User ?? '').toLowerCase()),
    }));
  }
  const pgPool = getPg(connectionId);
  if (pgPool) {
    const res = await pgPool.query(
      `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolvaliduntil
       FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY rolname`,
    );
    const now = Date.now();
    return (res.rows as Record<string, unknown>[]).map((r) => {
      const valid = r.rolvaliduntil ? new Date(String(r.rolvaliduntil)).getTime() : null;
      return {
        name: String(r.rolname),
        canLogin: (r.rolcanlogin as boolean) === true,
        superuser: (r.rolsuper as boolean) === true,
        createDb: (r.rolcreatedb as boolean) === true,
        expired: valid != null && valid < now,
      };
    });
  }
  if (getOracle(connectionId)) return oraListUsers(connectionId);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/** SHOW GRANTS 不可用时的兜底：读 mysql.user 全局权限位，合成可读的授权摘要行（账户列表本就读 mysql.user，此处通常也可读）。 */
async function mysqlUserGlobalPrivs(pool: NonNullable<ReturnType<typeof getMysql>>, user: string, host: string): Promise<DbUserPrivilege[]> {
  const [rows] = await pool.query('SELECT * FROM mysql.user WHERE User = ? AND Host = ? LIMIT 1', [user, host]);
  const r = (rows as Record<string, unknown>[])[0];
  if (!r) {
    return [{
      privilege: `（mysql.user 中未找到 '${user}'@'${host}' 的记录）`,
      target: '',
      grantable: false,
      raw: '账号可能已不存在，或当前连接无权读取该行',
    }];
  }
  // 全局权限位：5.7 与 8.0 共有的列 + 8.0 新增列（用 in 判断，缺列自动跳过）
  const PRIVS: [string, string][] = [
    ['Select_priv', 'SELECT'], ['Insert_priv', 'INSERT'], ['Update_priv', 'UPDATE'], ['Delete_priv', 'DELETE'],
    ['Create_priv', 'CREATE'], ['Drop_priv', 'DROP'], ['Reload_priv', 'RELOAD'], ['Shutdown_priv', 'SHUTDOWN'],
    ['Process_priv', 'PROCESS'], ['File_priv', 'FILE'], ['References_priv', 'REFERENCES'], ['Index_priv', 'INDEX'],
    ['Alter_priv', 'ALTER'], ['Show_db_priv', 'SHOW DATABASES'], ['Super_priv', 'SUPER'],
    ['Create_tmp_table_priv', 'CREATE TEMPORARY TABLES'], ['Lock_tables_priv', 'LOCK TABLES'],
    ['Execute_priv', 'EXECUTE'], ['Repl_slave_priv', 'REPLICATION SLAVE'], ['Repl_client_priv', 'REPLICATION CLIENT'],
    ['Create_view_priv', 'CREATE VIEW'], ['Show_view_priv', 'SHOW VIEW'],
    ['Create_routine_priv', 'CREATE ROUTINE'], ['Alter_routine_priv', 'ALTER ROUTINE'],
    ['Create_user_priv', 'CREATE USER'], ['Event_priv', 'EVENT'], ['Trigger_priv', 'TRIGGER'],
    ['Create_tablespace_priv', 'CREATE TABLESPACE'],
    ['Create_role_priv', 'CREATE ROLE'], ['Drop_role_priv', 'DROP ROLE'],
  ];
  const on = PRIVS.filter(([col]) => Object.prototype.hasOwnProperty.call(r, col) && String(r[col]) === 'Y').map(([, n]) => n);
  const grantable = String(r.Grant_priv ?? 'N') === 'Y';
  const out: DbUserPrivilege[] = [{
    privilege: `GRANT ${on.length ? on.join(', ') : 'USAGE'} ON *.* TO '${user}'@'${host}'${grantable ? ' WITH GRANT OPTION' : ''}`,
    target: '*.*',
    grantable,
    raw: '由 mysql.user 全局权限位合成（该服务器上 SHOW GRANTS 不可用，仅含全局权限，不含库/表级授权）',
  }];
  if (String(r.account_locked ?? 'N') === 'Y') out.push({ privilege: 'ACCOUNT LOCK', target: '账号状态', grantable: false, raw: '' });
  if (String(r.password_expired ?? 'N') === 'Y') out.push({ privilege: 'PASSWORD EXPIRED', target: '账号状态', grantable: false, raw: '' });
  return out;
}

/**
 * 用户与权限管理：获取指定用户的权限/授权清单。
 * - PG：角色属性（SUPERUSER/CREATEDB/...）+ 被授予的角色（pg_auth_members）；
 * - MySQL：SHOW GRANTS FOR 'u'@'h'（整行）；失败时逐级降级（CURRENT_USER / mysql.user 合成 / 友好说明行），绝不抛红字；
 * - Oracle：DBA_SYS_PRIVS / DBA_ROLE_PRIVS / DBA_TAB_PRIVS（无权限回退 USER_* 仅自身）。
 */
export async function getUserPrivileges(connectionId: string, name: string, host?: string): Promise<DbUserPrivilege[]> {
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const h = (host || '%').replace(/'/g, "''");
    // 保留账号用户名含点号（mysql.infoschema），会通不过 assertUserName 的标识符校验，
    // 故先判保留账号再校验普通用户名。
    if (MYSQL_RESERVED_USERS.has((name || '').trim().toLowerCase())) {
      return [{ privilege: '（内置保留账号，无授权记录）', target: '', grantable: false, raw: `MySQL 内置账号 ${name}@${h}，由服务器管理，不承载业务授权` }];
    }
    const u = assertUserName(name, '用户名');
    const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split('\n')[0];
    const grantsToPrivs = (rows: Record<string, unknown>[]): DbUserPrivilege[] =>
      rows.map((r) => {
        const raw = Object.values(r)[0] != null ? String(Object.values(r)[0]) : '';
        return {
          privilege: raw,
          target: raw.includes('ON *.*') ? '*.*' : raw.includes('ON ') ? raw.split(' ON ')[1]?.replace(/ TO .*$/, '') ?? '' : '',
          grantable: /WITH GRANT OPTION/i.test(raw),
          raw,
        };
      });
    // ① 常规路径：SHOW GRANTS FOR 'u'@'h'
    try {
      const [rows] = (await mysqlPool.query(`SHOW GRANTS FOR ?@?`, [u, h])) as [Record<string, unknown>[], unknown[]];
      return grantsToPrivs(rows);
    } catch (e1) {
      // 不区分错误类型逐级降级（部分服务器/代理对 1141、权限不足、甚至语法支持都有差异），保证界面永远有内容可看：
      // ② 查看的是当前连接用户本人 → SHOW GRANTS FOR CURRENT_USER()（无需额外权限）
      try {
        const [cuRows] = (await mysqlPool.query('SELECT CURRENT_USER() AS cu')) as [Record<string, unknown>[], unknown[]];
        const cur = String(cuRows[0]?.cu ?? '');
        const at = cur.lastIndexOf('@');
        const cuName = at > 0 ? cur.slice(0, at) : cur;
        const cuHost = at > 0 ? cur.slice(at + 1) : '';
        if (cuName.toLowerCase() === u.toLowerCase() && cuHost.toLowerCase() === (host || '%').toLowerCase()) {
          const [rows2] = (await mysqlPool.query('SHOW GRANTS FOR CURRENT_USER()')) as [Record<string, unknown>[], unknown[]];
          return grantsToPrivs(rows2);
        }
      } catch { /* 落到 ③ */ }
      // ③ 读 mysql.user 全局权限位合成摘要
      try {
        return await mysqlUserGlobalPrivs(mysqlPool, u, host || '%');
      } catch { /* 落到 ④ */ }
      // ④ 友好说明行：回说明而不是把错误抛到界面（红字很难看且不可操作）
      return [{
        privilege: '无法读取该账号的授权明细',
        target: '',
        grantable: false,
        raw: `SHOW GRANTS 失败：${firstLine(e1)}。已尝试 CURRENT_USER 与 mysql.user 合成均不可得，可能为内置账号或当前连接权限不足。`,
      }];
    }
  }
  const pgPool = getPg(connectionId);
  if (pgPool) {
    const u = assertUserName(name, '角色名');
    const attrs = await pgPool.query(
      `SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin, rolreplication, rolinherit
       FROM pg_roles WHERE rolname = $1`,
      [u],
    );
    const a = (attrs.rows[0] ?? {}) as Record<string, unknown>;
    const out: DbUserPrivilege[] = [];
    const map: [boolean, string][] = [
      [a.rolsuper as boolean, 'SUPERUSER'],
      [a.rolcreatedb as boolean, 'CREATEDB'],
      [a.rolcreaterole as boolean, 'CREATEROLE'],
      [a.rolcanlogin as boolean, 'LOGIN'],
      [a.rolreplication as boolean, 'REPLICATION'],
      [a.rolinherit as boolean === false, 'NOINHERIT'],
    ];
    for (const [on, priv] of map) if (on) out.push({ privilege: priv, target: '全局' });
    const mem = await pgPool.query(
      `SELECT r.rolname AS role FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1) ORDER BY r.rolname`,
      [u],
    );
    for (const r of mem.rows as Record<string, unknown>[]) out.push({ privilege: String(r.role), target: 'ROLE' });
    return out;
  }
  if (getOracle(connectionId)) return oraGetUserPrivileges(connectionId, name);
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 用户与权限管理：修改用户权限（差量，按方言执行不同语句）。
 * - PG：属性开关 → ALTER ROLE ... WITH [NO]XXX；成员角色 → GRANT/REVOKE role TO/FROM user；
 * - MySQL：全局权限差量 → GRANT privs ON *.* TO 'u'@'h' [WITH GRANT OPTION] / REVOKE priv ON *.* FROM 'u'@'h'；
 * - Oracle：系统权限/角色差量 → GRANT/REVOKE "priv[,priv]" TO/FROM "u"。
 */
export async function updateUserPrivileges(connectionId: string, name: string, host: string | undefined, edit: DbUserPrivEdit): Promise<void> {
  const u = assertUserName(name, '用户名');
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const h = (host || '%').replace(/'/g, "''");
    const target = `'${u}'@'${h}'`;
    // 账户属性开关（设计稿的「锁定账号 / 口令过期」拨杆）：ALTER USER ACCOUNT LOCK / PASSWORD EXPIRE
    const attrs = edit.attrs ?? {};
    if (attrs.locked !== undefined) await mysqlPool.query(`ALTER USER ${target} ACCOUNT ${attrs.locked ? 'LOCK' : 'UNLOCK'}`);
    if (attrs.expired !== undefined) await mysqlPool.query(`ALTER USER ${target} PASSWORD ${attrs.expired ? 'EXPIRE' : 'EXPIRE NEVER'}`);
    for (const p of edit.revokePrivs ?? []) {
      if (/^GRANT OPTION$/i.test(p)) await mysqlPool.query(`REVOKE GRANT OPTION ON *.* FROM ${target}`);
      else await mysqlPool.query(`REVOKE ${assertSafeIdent(p, '权限名')} ON *.* FROM ${target}`);
    }
    if (edit.grantPrivs?.length) {
      const privs = edit.grantPrivs.map((p) => assertSafeIdent(p, '权限名')).join(', ');
      await mysqlPool.query(`GRANT ${privs} ON *.* TO ${target}${edit.grantOption ? ' WITH GRANT OPTION' : ''}`);
    }
    return;
  }
  const pgPool = getPg(connectionId);
  if (pgPool) {
    const q = `"${u.replace(/"/g, '""')}"`;
    const a = edit.attrs ?? {};
    const opts: string[] = [];
    if (a.login !== undefined) opts.push(a.login ? 'LOGIN' : 'NOLOGIN');
    if (a.superuser !== undefined) opts.push(a.superuser ? 'SUPERUSER' : 'NOSUPERUSER');
    if (a.createDb !== undefined) opts.push(a.createDb ? 'CREATEDB' : 'NOCREATEDB');
    if (a.createRole !== undefined) opts.push(a.createRole ? 'CREATEROLE' : 'NOCREATEROLE');
    if (a.replication !== undefined) opts.push(a.replication ? 'REPLICATION' : 'NOREPLICATION');
    if (a.inherit !== undefined) opts.push(a.inherit ? 'INHERIT' : 'NOINHERIT');
    if (opts.length) await pgPool.query(`ALTER ROLE ${q} WITH ${opts.join(' ')}`);
    for (const r of edit.grantRoles ?? []) await pgPool.query(`GRANT "${r.replace(/"/g, '""')}" TO ${q}`);
    for (const r of edit.revokeRoles ?? []) await pgPool.query(`REVOKE "${r.replace(/"/g, '""')}" FROM ${q}`);
    return;
  }
  if (getOracle(connectionId)) {
    const pool = getOracle(connectionId)!;
    const conn = await pool.getConnection();
    try {
      const q = `"${u}"`;
      if (edit.revokePrivs?.length) {
        const privs = edit.revokePrivs.map((p) => `"${assertSafeIdent(p, '权限名')}"`).join(', ');
        await conn.execute(`REVOKE ${privs} FROM ${q}`, [], { autoCommit: true });
      }
      if (edit.grantPrivs?.length) {
        const privs = edit.grantPrivs.map((p) => `"${assertSafeIdent(p, '权限名')}"`).join(', ');
        await conn.execute(`GRANT ${privs} TO ${q}`, [], { autoCommit: true });
      }
      return;
    } finally {
      await conn.close();
    }
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 用户与权限管理：新建用户（按方言差异化）。
 * - PG：CREATE ROLE ... WITH [SUPERUSER] [CREATEDB] [LOGIN] PASSWORD '...'；
 * - MySQL：CREATE USER 'u'@'h' IDENTIFIED BY '...'，superuser 额外 GRANT ALL PRIVILEGES ON *.*；
 * - Oracle：CREATE USER ... IDENTIFIED BY ... [DEFAULT TABLESPACE]，基础 CONNECT/RESOURCE，superuser 授 DBA。
 */
export async function createUser(connectionId: string, spec: DbUserSpec): Promise<void> {
  const name = assertUserName(spec.name, '用户名');
  if (!spec.password || !spec.password.trim()) throw new Error('口令不能为空');
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const h = (spec.host || '%').replace(/'/g, "''");
    await mysqlPool.query(`CREATE USER ?@? IDENTIFIED BY ?`, [name, h, spec.password]);
    if (spec.superuser) {
      await mysqlPool.query(`GRANT ALL PRIVILEGES ON *.* TO ?@? WITH GRANT OPTION`, [name, h]);
    }
    return;
  }
  const pgPool = getPg(connectionId);
  if (pgPool) {
    const opts: string[] = [];
    if (spec.canLogin !== false) opts.push('LOGIN');
    if (spec.superuser) opts.push('SUPERUSER');
    if (spec.createDb) opts.push('CREATEDB');
    // PG 角色名/口令：双引号转义；PG 工具语句（CREATE ROLE）不支持绑定参数，口令须内联（单引号成对转义防注入）
    const pgPwd = spec.password.replace(/'/g, "''");
    await pgPool.query(
      `CREATE ROLE "${name.replace(/"/g, '""')}"${opts.length ? ` WITH ${opts.join(' ')}` : ''} PASSWORD '${pgPwd}'`,
    );
    return;
  }
  if (getOracle(connectionId)) {
    await oraCreateUser(connectionId, { name, password: spec.password, superuser: spec.superuser, tablespace: spec.tablespace });
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 用户与权限管理：删除用户。
 * - PG：DROP ROLE；
 * - MySQL：DROP USER 'u'@'h'（host 缺省 %）；
 * - Oracle：DROP USER ... CASCADE。
 */
export async function dropUser(connectionId: string, name: string, host?: string): Promise<void> {
  const un = assertUserName(name, '用户名');
  const mysqlPool = getMysql(connectionId);
  if (mysqlPool) {
    const h = (host || '%').replace(/'/g, "''");
    await mysqlPool.query(`DROP USER ?@?`, [un, h]);
    return;
  }
  const pgPool = getPg(connectionId);
  if (pgPool) {
    await pgPool.query(`DROP ROLE "${un.replace(/"/g, '""')}"`);
    return;
  }
  if (getOracle(connectionId)) {
    await oraDropUser(connectionId, un);
    return;
  }
  throw new Error('该连接不是数据库类型或未建立连接');
}

/**
 * 参数化批量 INSERT（模拟数据写入用，避免拼 SQL 文本 + 多次 IPC 往返）。
 * 每批 200 行，MySQL 用 ? / PG 用 $n / Oracle 用 executeMany。
 */
export async function bulkInsert(
  connId: string,
  table: string,
  cols: DbColumn[],
  rows: Record<string, unknown>[],
  db?: string,
): Promise<number> {
  if (!rows.length || !cols.length) return 0;
  const names = cols.map((c) => c.name);
  const qi = (n: string) => `"${n.replace(/"/g, '""')}"`;
  const qt = table.includes('.') ? table.split('.').map(qi).join('.') : qi(table);
  const colList = names.map(qi).join(', ');
  const norm = (v: unknown) => v instanceof Date ? v : (typeof v === 'object' && v !== null ? JSON.stringify(v) : v);
  const start = Date.now();
  let inserted = 0;

  try {
    if (getOracle(connId)) {
      const sql = `INSERT INTO ${qt} (${colList}) VALUES (${names.map((_, i) => `:${i + 1}`).join(',')})`;
      const oraPool = getOracle(connId)!;
      const conn = await oraPool.getConnection();
      try {
        for (let i = 0; i < rows.length; i += 200) {
          const batch = rows.slice(i, i + 200);
          const binds = batch.map((r) => names.map((n) => norm(r[n])));
          await conn.executeMany(sql, binds as never[], { autoCommit: true });
          inserted += batch.length;
        }
      } finally { await conn.close(); }
    } else if (getMysql(connId)) {
      const pool = db ? await getMysqlPool(connId, db) : getMysql(connId)!;
      const ph = `(${names.map(() => '?').join(',')})`;
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const params: unknown[] = [];
        for (const r of batch) for (const n of names) params.push(norm(r[n]));
        const [res] = (await pool.query(`INSERT INTO ${qt} (${colList}) VALUES ${batch.map(() => ph).join(',')}`, params)) as unknown as [{ affectedRows?: number }, unknown];
        inserted += res.affectedRows ?? batch.length;
      }
    } else {
      const pool = await getPgPool(connId, db);
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const params: unknown[] = [];
        const groups: string[] = [];
        let k = 0;
        for (const r of batch) {
          groups.push(`(${names.map(() => `$${++k}`).join(',')})`);
          for (const n of names) params.push(norm(r[n]));
        }
        await pool.query(`INSERT INTO ${qt} (${colList}) VALUES ${groups.join(',')}`, params);
        inserted += batch.length;
      }
    }
    audit({ connId, db, sql: `/* BULK INSERT ${table} × ${inserted} */`, ok: true, elapsedMs: Date.now() - start, affectedRows: inserted, source: 'bulk' });
    return inserted;
  } catch (e) {
    audit({ connId, db, sql: `/* BULK INSERT ${table} 失败 */`, ok: false, elapsedMs: Date.now() - start, source: 'bulk' });
    throw e;
  }
}
