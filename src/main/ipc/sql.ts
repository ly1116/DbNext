import { handle } from './_shared';
import { IPC } from '@shared/ipc-channels';
import type {
  DbColumn,
  DbColumnAlterSpec,
  DbColumnSpec,
  DbCreateOptions,
  DbCreateSpec,
  DbForeignKey,
  DbIndex,
  DbObjectDef,
  DbObjectMeta,
  DbSequenceInfo,
  DbTrigger,
  DbUser,
  DbUserPrivEdit,
  DbUserPrivilege,
  DbUserSpec,
  PagedSqlResult,
  QueryResult,
  RoutineExecRequest,
  RoutineExecResult,
  RoutineParam,
  RoutineDebugState,
  SchemaDiffResult,
  ScriptResult,
  SqlSnippet,
  DataDiffRequest,
  DumpRequest,
} from '@shared/types';
import { cancelActiveQuery, getOracle } from '../clients/manager';
import {
  runSql,
  runSqlPaged,
  runScript,
  listSchemaColumns,
  listDatabases,
  listTables,
  listColumns,
  tableData,
  createDatabase,
  listSchemas,
  listObjects,
  listObjectsMeta,
  listPgMeta,
  listDbCreateOptions,
  addColumn,
  dropColumn,
  alterColumn,
  dropObject,
  objectDependents,
  renameObject,
  listIndexes,
  listForeignKeys,
  listTriggers,
  getViewDefinition,
  saveViewDefinition,
  getFunctionDefinition,
  getSequenceInfo,
  listUsers,
  getUserPrivileges,
  updateUserPrivileges,
  createUser,
  dropUser,
  type DbObjKind,
  type DbMetaKind,
  type PgMetaKind,
} from '../services/sql.service';
import { splitSqlStatements, bulkInsert } from '../services/sql.service';
import { detectDangerousSql, DANGEROUS_SQL_CODE, type DangerousSqlInfo } from '@shared/dangerous-sql';
import { getConnection } from '../services/connection-store';
import { runDiff, applySchemaSync, type DiffSideOptions } from '../services/diff.service';
import { runDataDiff } from '../services/data-diff.service';
import { globalSearch } from '../services/global-search.service';
import { getTxStatus, beginTx, runInTx, commitTx, rollbackTx } from '../services/transaction.service';
import { listAuditDays, readAuditDay, clearAudit, audit } from '../services/audit.service';
import { queryMonitor, killSql, identColumn } from '../services/monitor.service';
import { dumpDatabase } from '../services/dump.service';
import {
  oraGetRoutineParams,
  oraExecRoutine,
  oraDebugStart,
  oraDebugStep,
  oraDebugStop,
} from '../services/oracle.service';
import { listScripts, saveScript, deleteScript, renameScript, revealScript, openScriptsDir } from '../services/script.service';
import { listHistory, addHistory, setHistoryFavorite, deleteHistory, clearHistory } from '../services/history.service';
import { listSnippets, saveSnippet, deleteSnippet } from '../services/snippet.service';

/** 该连接是否为已建立的 Oracle 连接（存储过程执行/调试目前只支持 Oracle） */
function isOracleConn(connectionId: string): boolean {
  return !!getOracle(connectionId);
}

/** 危险操作守卫：未确认则抛带 code 的错误，由 renderer/api.ts 弹确认后带 confirmed=true 重试 */
function guardDangerous(connectionId: string, sql: string, confirmed?: boolean): void {
  if (confirmed) return;
  const env = getConnection(connectionId)?.environment ?? 'dev';
  const info = detectDangerousSql(sql, env);
  if (!info) return;
  const err = new Error(`危险操作需确认：${info.kind} 语句`) as Error & { code: string; details: DangerousSqlInfo };
  err.code = DANGEROUS_SQL_CODE;
  err.details = info;
  throw err;
}

/**
 * DDL 端点审计包装：这些端点直接调 service（绕过 runSql），不会进 runSql 的审计钩子。
 * 统一记录写操作（成功/失败/耗时），SQL 字段为可读的操作描述。
 */
function auditDdl<T>(connId: string, op: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  return Promise.resolve().then(fn).then(
    (r) => { audit({ connId, sql: `/* DDL ${op} */`, ok: true, elapsedMs: Date.now() - start, source: 'ddl' }); return r; },
    (e) => { audit({ connId, sql: `/* DDL ${op} */`, ok: false, elapsedMs: Date.now() - start, source: 'ddl' }); throw e; },
  );
}

/** SQL 查询 / 脚本 / 对象内省 / 存储过程例程 / 结构对比 IPC 通道。 */
export function registerSqlIpc(): void {
  // —— SQL（危险操作守卫：DROP/TRUNCATE/无 WHERE DELETE·UPDATE 需渲染层二次确认）——
  handle(IPC.SQL_RUN, (_e, connectionId: string, sql: string, db?: string, confirmed?: boolean): Promise<QueryResult> => {
    guardDangerous(connectionId, sql, confirmed);
    return runSql(connectionId, sql, db);
  });
  handle(IPC.SQL_RUN_PAGED, (_e, connectionId: string, sql: string, offset: number, limit: number, db?: string): Promise<PagedSqlResult> => runSqlPaged(connectionId, sql, offset, limit, db));
  handle(IPC.SQL_SCRIPT, (_e, connectionId: string, script: string, db?: string, confirmed?: boolean): Promise<ScriptResult> => {
    // 脚本逐条检查：任一危险语句未确认则整体拦截
    for (const stmt of splitSqlStatements(script)) guardDangerous(connectionId, stmt, confirmed);
    return runScript(connectionId, script, db);
  });
  handle(IPC.SQL_BULK_INSERT, (_e, connectionId: string, table: string, cols: DbColumn[], rows: Record<string, unknown>[], db?: string): Promise<number> => bulkInsert(connectionId, table, cols, rows, db));
  handle(IPC.SQL_SCHEMA_COLUMNS, (_e, connectionId: string, db?: string): Promise<Record<string, string[]>> => listSchemaColumns(connectionId, db));
  handle(IPC.SQL_DATABASES, (_e, connectionId: string): Promise<string[]> => listDatabases(connectionId));
  handle(IPC.SQL_CREATE_DB, (_e, connectionId: string, spec: DbCreateSpec): Promise<void> => auditDdl(connectionId, `CREATE DB ${spec.name}`, () => createDatabase(connectionId, spec)));
  handle(IPC.SQL_DB_CREATE_OPTIONS, (_e, connectionId: string): Promise<DbCreateOptions> => listDbCreateOptions(connectionId));
  handle(IPC.SQL_TABLES, (_e, connectionId: string, database?: string, pgDb?: string): Promise<string[]> => listTables(connectionId, database, pgDb));
  handle(IPC.SQL_COLUMNS, (_e, connectionId: string, schema: string, table: string, db?: string): Promise<DbColumn[]> => listColumns(connectionId, schema, table, db));
  handle(IPC.SQL_TABLE_DATA, (_e, connectionId: string, schema: string | undefined, table: string, limit?: number, db?: string, offset?: number, filter?: { where?: string; orderBy?: string }): Promise<QueryResult> => tableData(connectionId, schema, table, limit, db, offset, filter));
  handle(IPC.SQL_SCHEMAS, (_e, connectionId: string, db?: string): Promise<string[]> => listSchemas(connectionId, db));
  handle(IPC.SQL_OBJECTS, (_e, connectionId: string, kind: DbObjKind, schema: string, db?: string): Promise<string[]> => listObjects(connectionId, kind, schema, db));
  handle(IPC.SQL_PG_META, (_e, connectionId: string, kind: PgMetaKind, db?: string): Promise<string[]> => listPgMeta(connectionId, db, kind));
  handle(IPC.SQL_OBJECTS_META, (_e, connectionId: string, kind: DbMetaKind, schema: string, db?: string): Promise<DbObjectMeta[]> => listObjectsMeta(connectionId, kind, schema, db));
  handle(IPC.SQL_DROP_OBJECT, (_e, connectionId: string, kind: DbObjKind, schema: string, name: string, db?: string, cascade?: boolean): Promise<void> => auditDdl(connectionId, `DROP ${kind} ${schema}.${name}`, () => dropObject(connectionId, kind, schema, name, db, cascade)));
  handle(IPC.SQL_OBJECT_DEPENDENTS, (_e, connectionId: string, kind: DbObjKind, schema: string, name: string, db?: string): Promise<string[]> => objectDependents(connectionId, kind, schema, name, db));
  handle(IPC.SQL_RENAME_OBJECT, (_e, connectionId: string, kind: 'table' | 'view' | 'mview' | 'sequence', schema: string, name: string, newName: string, db?: string): Promise<void> => auditDdl(connectionId, `RENAME ${kind} ${schema}.${name} -> ${newName}`, () => renameObject(connectionId, kind, schema, name, newName, db)));
  handle(IPC.SQL_ADD_COLUMN, (_e, connectionId: string, schema: string | undefined, table: string, col: DbColumnSpec, db?: string): Promise<void> => auditDdl(connectionId, `ADD COLUMN ${table}.${col.name}`, () => addColumn(connectionId, schema, table, col, db)));
  handle(IPC.SQL_DROP_COLUMN, (_e, connectionId: string, schema: string | undefined, table: string, column: string, db?: string): Promise<void> => auditDdl(connectionId, `DROP COLUMN ${table}.${column}`, () => dropColumn(connectionId, schema, table, column, db)));
  handle(IPC.SQL_ALTER_COLUMN, (_e, connectionId: string, schema: string | undefined, table: string, column: string, spec: DbColumnAlterSpec, db?: string): Promise<void | string[]> => auditDdl(connectionId, `ALTER COLUMN ${table}.${column}`, () => alterColumn(connectionId, schema, table, column, spec, db)));
  handle(IPC.SQL_ALTER_COLUMN_PREVIEW, (_e, connectionId: string, schema: string | undefined, table: string, column: string, spec: DbColumnAlterSpec, db?: string): Promise<string[]> => alterColumn(connectionId, schema, table, column, spec, db, true) as Promise<string[]>);
  handle(IPC.SQL_INDEXES, (_e, connectionId: string, schema: string, table: string, db?: string): Promise<DbIndex[]> => listIndexes(connectionId, schema, table, db));
  handle(IPC.SQL_FOREIGN_KEYS, (_e, connectionId: string, schema: string, table: string, db?: string): Promise<DbForeignKey[]> => listForeignKeys(connectionId, schema, table, db));
  handle(IPC.SQL_TRIGGERS, (_e, connectionId: string, schema: string, table: string, db?: string): Promise<DbTrigger[]> => listTriggers(connectionId, schema, table, db));
  handle(IPC.SQL_VIEW_DEF, (_e, connectionId: string, kind: 'view' | 'mview', schema: string, name: string, db?: string): Promise<DbObjectDef> => getViewDefinition(connectionId, kind, schema, name, db));
  handle(IPC.SQL_SAVE_VIEW, (_e, connectionId: string, kind: 'view' | 'mview', schema: string, name: string, ddl: string, db?: string): Promise<void> => auditDdl(connectionId, `SAVE ${kind} ${schema}.${name}`, () => saveViewDefinition(connectionId, kind, schema, name, ddl, db)));
  handle(IPC.SQL_FUNCTION_DEF, (_e, connectionId: string, schema: string, name: string, db?: string): Promise<DbObjectDef> => getFunctionDefinition(connectionId, schema, name, db));
  // —— 存储过程 / 函数：参数元数据 · 执行 · DBMS_DEBUG 调试（仅 Oracle 走 PL/SQL 语义）——
  handle(IPC.SQL_ROUTINE_PARAMS, (_e, connectionId: string, schema: string, name: string, _db?: string): Promise<RoutineParam[]> =>
    isOracleConn(connectionId) ? oraGetRoutineParams(connectionId, schema, name) : Promise.resolve([]));
  handle(IPC.SQL_ROUTINE_EXEC, (_e, req: RoutineExecRequest): Promise<RoutineExecResult> => {
    if (!isOracleConn(req.connectionId)) return Promise.reject(new Error('当前仅支持 Oracle 存储过程/函数的参数化执行'));
    return oraExecRoutine(req.connectionId, req.schema, req.name, req.args, req.autoCommit ?? true);
  });
  handle(IPC.SQL_DEBUG_START, (_e, connectionId: string, schema: string, name: string, args: Record<string, string>) => {
    if (!isOracleConn(connectionId)) return Promise.reject(new Error('当前仅支持 Oracle 存储过程调试（DBMS_DEBUG）'));
    return oraDebugStart(connectionId, schema, name, args);
  });
  handle(IPC.SQL_DEBUG_STEP, (_e, debugId: string, action: 'step' | 'continue'): Promise<RoutineDebugState> => oraDebugStep(debugId, action));
  handle(IPC.SQL_DEBUG_STOP, (_e, debugId: string): Promise<void> => oraDebugStop(debugId));
  handle(IPC.SQL_SEQUENCE_INFO, (_e, connectionId: string, schema: string, name: string, db?: string): Promise<DbSequenceInfo> => getSequenceInfo(connectionId, schema, name, db));
  // —— 用户与权限管理（PG 角色 / MySQL 用户 / Oracle 用户）——
  handle(IPC.SQL_USERS, (_e, connectionId: string): Promise<DbUser[]> => listUsers(connectionId));
  handle(IPC.SQL_USER_PRIVS, (_e, connectionId: string, name: string, host?: string): Promise<DbUserPrivilege[]> => getUserPrivileges(connectionId, name, host));
  handle(IPC.SQL_USER_PRIVS_UPDATE, (_e, connectionId: string, name: string, host: string | undefined, edit: DbUserPrivEdit): Promise<void> => auditDdl(connectionId, `UPDATE PRIVS ${name}`, () => updateUserPrivileges(connectionId, name, host, edit)));
  handle(IPC.SQL_USER_CREATE, (_e, connectionId: string, spec: DbUserSpec): Promise<void> => auditDdl(connectionId, `CREATE USER ${spec.name}`, () => createUser(connectionId, spec)));
  handle(IPC.SQL_USER_DROP, (_e, connectionId: string, name: string, host?: string): Promise<void> => auditDdl(connectionId, `DROP USER ${name}`, () => dropUser(connectionId, name, host)));

  // —— 取消查询（超时 / 手动停止；best-effort，底层驱动级取消）——
  handle(IPC.SQL_CANCEL, (_e, connectionId: string, db?: string) => cancelActiveQuery(connectionId, db));

  // —— SQL 查询历史（落盘 JSON）——
  handle(IPC.HISTORY_LIST, (_e, connId: string) => listHistory(connId));
  handle(IPC.HISTORY_ADD, (_e, connId: string, sql: string, opts?: { elapsedMs?: number; ok?: boolean }) => addHistory(connId, sql, opts));
  handle(IPC.HISTORY_FAVORITE, (_e, connId: string, id: string, favorite: boolean) => setHistoryFavorite(connId, id, favorite));
  handle(IPC.HISTORY_DELETE, (_e, connId: string, id: string) => deleteHistory(connId, id));
  handle(IPC.HISTORY_CLEAR, (_e, connId: string) => clearHistory(connId));

  // —— SQL 片段库（落盘 JSON）——
  handle(IPC.SNIPPET_LIST, () => listSnippets());
  handle(IPC.SNIPPET_SAVE, (_e, input: Omit<SqlSnippet, 'id' | 'at'> & { id?: string }) => saveSnippet(input));
  handle(IPC.SNIPPET_DELETE, (_e, id: string) => deleteSnippet(id));

  // —— SQL 脚本（落盘 .sql 文件）——
  handle(IPC.SCRIPT_LIST, (_e, connId: string) => listScripts(connId));
  handle(IPC.SCRIPT_SAVE, (_e, connId: string, name: string, sql: string) => saveScript(connId, name, sql));
  handle(IPC.SCRIPT_DELETE, (_e, connId: string, name: string) => deleteScript(connId, name));
  handle(IPC.SCRIPT_RENAME, (_e, connId: string, oldName: string, newName: string) => renameScript(connId, oldName, newName));
  handle(IPC.SCRIPT_REVEAL, (_e, connId: string, name: string) => revealScript(connId, name));
  handle(IPC.SCRIPT_OPEN_FOLDER, (_e, connId?: string): Promise<void> => openScriptsDir(connId));

  // —— 结构对比 ——
  handle(IPC.DIFF_RUN, (_e, leftId: string, rightId: string, leftOpts?: DiffSideOptions, rightOpts?: DiffSideOptions): Promise<SchemaDiffResult> => runDiff(leftId, rightId, leftOpts, rightOpts));
  handle(IPC.DIFF_APPLY_SYNC, (_e, connectionId: string, statements: string[], database?: string) =>
    applySchemaSync(connectionId, statements, database));
  handle(IPC.DATA_DIFF_RUN, (_e, req: DataDiffRequest) => runDataDiff(req));
  handle(IPC.GLOBAL_SEARCH, (_e, opts: Parameters<typeof globalSearch>[0]) => globalSearch(opts));

  // —— SQL 编辑器手动事务控制 ——
  handle(IPC.TX_STATUS, (_e, connId: string) => getTxStatus(connId));
  handle(IPC.TX_BEGIN, (_e, connId: string, db?: string) => beginTx(connId, db));
  handle(IPC.TX_RUN, (_e, connId: string, sql: string) => runInTx(connId, sql));
  handle(IPC.TX_COMMIT, (_e, connId: string) => commitTx(connId));
  handle(IPC.TX_ROLLBACK, (_e, connId: string) => rollbackTx(connId));

  // —— 审计日志 ——
  handle(IPC.AUDIT_DAYS, () => listAuditDays());
  handle(IPC.AUDIT_READ, (_e, day: string) => readAuditDay(day));
  handle(IPC.AUDIT_CLEAR, (_e, day?: string) => clearAudit(day));

  // —— 服务器监控 ——
  handle(IPC.MONITOR_QUERY, (_e, connId: string, kind: 'process' | 'lock' | 'status') => queryMonitor(connId, kind));
  handle(IPC.MONITOR_KILL_SQL, (_e, connId: string, ident: string) => killSql(connId, ident));
  handle(IPC.MONITOR_IDENT_COL, (_e, connId: string) => identColumn(connId));

  // —— 整库 SQL 转储 ——
  handle(IPC.DUMP_RUN, (_e, req: DumpRequest) => dumpDatabase(req));
}
