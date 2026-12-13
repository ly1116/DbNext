import type {
  SchemaDiffItem,
  SchemaDiffResult,
  DiffColumn,
} from '@shared/types';
import { createLogger } from '../logger';
import { getMysql, getPg, getMysqlPool, getPgPool } from '../clients/manager';
import { audit } from './audit.service';

/**
 * 结构对比服务（真实实现）。
 *
 * 对两个已连接的数据库（mysql / postgres 均可，类型需一致）做真实库内省：
 * 取各自的表清单与完整列定义，比较「表存在性」与「列增删/类型变化」，
 * 并为每个差异项生成「把左库结构同步到右库」及反向的 DDL 语句（预览后由用户决定执行方向）。
 * PG 支持指定 库（database）+ 模式（schema）；仅统计 BASE TABLE。
 *
 * @since 0.1.0
 */
const logger = createLogger('diff');

/** 一侧对比的目标：PG=库+模式；MySQL=库（不传=连接配置的库） */
export interface DiffSideOptions {
  database?: string;
  schema?: string;
}

/** 方言 */
type Dialect = 'mysql' | 'postgres';

/** 内省一侧数据库，返回 表名 -> 完整列定义 */
async function introspect(connectionId: string, opts?: DiffSideOptions): Promise<Map<string, DiffColumn[]>> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (!mysqlPool && !pgPool) throw new Error('该连接不是数据库类型或未建立连接');

  if (mysqlPool) {
    const pool = await getMysqlPool(connectionId, opts?.database || undefined);
    const [rows] = (await pool.query(
      `SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.COLUMN_TYPE,
              c.IS_NULLABLE, c.COLUMN_DEFAULT, c.ORDINAL_POSITION
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES t
         ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
       WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'
       ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
    )) as [Record<string, unknown>[], unknown[]];
    return groupMysql(rows);
  }

  const pool = await getPgPool(connectionId, opts?.database || undefined);
  const schema = (opts?.schema || '').trim() || 'public';
  const res = await pool.query(
    `SELECT c.table_name, c.column_name, c.data_type, c.udt_name,
            c.is_nullable, c.column_default, c.ordinal_position,
            c.character_maximum_length, c.numeric_precision, c.numeric_scale,
            c.datetime_precision
     FROM information_schema.columns c
     JOIN information_schema.tables t
       ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = $1 AND t.table_type = 'BASE TABLE'
     ORDER BY c.table_name, c.ordinal_position`,
    [schema],
  );
  return groupPg(res.rows as Record<string, unknown>[]);
}

function groupMysql(rows: Record<string, unknown>[]): Map<string, DiffColumn[]> {
  const map = new Map<string, DiffColumn[]>();
  for (const r of rows) {
    const t = String(r.TABLE_NAME ?? '');
    if (!t) continue;
    if (!map.has(t)) map.set(t, []);
    const dataType = String(r.DATA_TYPE ?? '');
    const fullType = String(r.COLUMN_TYPE ?? dataType);
    map.get(t)!.push({
      name: String(r.COLUMN_NAME ?? ''),
      dataType,
      fullType,
      nullable: String(r.IS_NULLABLE ?? 'YES').toUpperCase() === 'YES',
      defaultValue: r.COLUMN_DEFAULT == null ? undefined : String(r.COLUMN_DEFAULT),
      ordinal: Number(r.ORDINAL_POSITION ?? 0),
    });
  }
  return map;
}

function groupPg(rows: Record<string, unknown>[]): Map<string, DiffColumn[]> {
  const map = new Map<string, DiffColumn[]>();
  for (const r of rows) {
    const t = String(r.table_name ?? '');
    if (!t) continue;
    if (!map.has(t)) map.set(t, []);
    const dataType = String(r.data_type ?? '');
    // PG 的 data_type 对 varchar 只给 'character varying'，需拼长度还原可用类型
    let fullType = dataType;
    const len = r.character_maximum_length != null ? Number(r.character_maximum_length) : null;
    const prec = r.numeric_precision != null ? Number(r.numeric_precision) : null;
    const scale = r.numeric_scale != null ? Number(r.numeric_scale) : null;
    if (dataType === 'character varying' && len) fullType = `varchar(${len})`;
    else if (dataType === 'character' && len) fullType = `char(${len})`;
    else if (dataType === 'numeric' && prec != null) fullType = `numeric(${prec}${scale != null ? `,${scale}` : ''})`;
    else if (dataType === 'USER-DEFINED') fullType = String(r.udt_name ?? dataType);
    map.get(t)!.push({
      name: String(r.column_name ?? ''),
      dataType,
      fullType,
      nullable: String(r.is_nullable ?? 'YES').toUpperCase() === 'YES',
      defaultValue: r.column_default == null ? undefined : String(r.column_default),
      ordinal: Number(r.ordinal_position ?? 0),
    });
  }
  return map;
}

/** 标识符引用（按方言） */
function qIdent(name: string, dialect: Dialect): string {
  return dialect === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}

/** 限定表名 */
function qTable(table: string, dialect: Dialect, db?: string, schema?: string): string {
  const t = qIdent(table, dialect);
  if (dialect === 'mysql') return db ? `${qIdent(db, dialect)}.${t}` : t;
  // PG：schema.table（db 通过连接池切换，不写进 SQL）
  return schema ? `${qIdent(schema, dialect)}.${t}` : t;
}

/** 列定义片段（建表 / ADD COLUMN 共用） */
function columnDef(col: DiffColumn, dialect: Dialect): string {
  const parts = [qIdent(col.name, dialect), col.fullType];
  if (!col.nullable) parts.push('NOT NULL');
  if (col.defaultValue) parts.push(`DEFAULT ${col.defaultValue}`);
  return parts.join(' ');
}

/**
 * 生成「把 source 结构同步到 target」的 DDL。
 *
 * - 目标缺表：CREATE TABLE（含全部列）
 * - 目标缺列：ALTER TABLE ADD COLUMN
 * - 类型不同：ALTER TABLE MODIFY / ALTER COLUMN TYPE
 * - 目标多列：DROP COLUMN（破坏性，生成但 UI 默认不勾选）
 *
 * @param sourceCols 源库列定义
 * @param targetCols 目标库列定义（空=目标缺表）
 * @param table 表名
 * @param dialect 目标库方言
 * @param db/schema 目标库/模式
 */
export function buildSyncDdl(
  table: string,
  sourceCols: DiffColumn[],
  targetCols: DiffColumn[] | undefined,
  dialect: Dialect,
  db?: string,
  schema?: string,
): { ddl: string[]; changes: string[] } {
  const ddl: string[] = [];
  const changes: string[] = [];
  const tbl = qTable(table, dialect, db, schema);

  if (!targetCols) {
    // 目标缺整张表：建表
    const cols = [...sourceCols].sort((a, b) => a.ordinal - b.ordinal);
    ddl.push(`CREATE TABLE ${tbl} (\n  ${cols.map((c) => columnDef(c, dialect)).join(',\n  ')}\n)`);
    changes.push(`目标缺失整表，将建表（${cols.length} 列）`);
    return { ddl, changes };
  }
  if (!sourceCols.length && targetCols.length) {
    // 源缺整张表：删表（破坏性，UI 默认不勾选）
    ddl.push(`DROP TABLE ${tbl}`);
    changes.push(`源缺失整表，目标将删表（破坏性）`);
    return { ddl, changes };
  }

  const srcMap = new Map(sourceCols.map((c) => [c.name, c]));
  const tgtMap = new Map(targetCols.map((c) => [c.name, c]));

  // 源有目标无 → ADD COLUMN（按源列序）
  for (const c of [...sourceCols].sort((a, b) => a.ordinal - b.ordinal)) {
    if (!tgtMap.has(c.name)) {
      ddl.push(`ALTER TABLE ${tbl} ADD COLUMN ${columnDef(c, dialect)}`);
      changes.push(`列 ${c.name} 仅存在于源，将新增`);
    }
  }
  // 两库都有但类型不同 → 改类型
  for (const c of sourceCols) {
    const t = tgtMap.get(c.name);
    if (t && t.fullType !== c.fullType) {
      if (dialect === 'mysql') {
        ddl.push(`ALTER TABLE ${tbl} MODIFY COLUMN ${columnDef(c, dialect)}`);
      } else {
        ddl.push(`ALTER TABLE ${tbl} ALTER COLUMN ${qIdent(c.name, dialect)} TYPE ${c.fullType}`);
      }
      changes.push(`列 ${c.name} 类型不一致：源 ${c.fullType} / 目标 ${t.fullType}`);
    }
  }
  // 目标有源无 → DROP COLUMN（破坏性，单独列出）
  for (const c of [...targetCols].sort((a, b) => a.ordinal - b.ordinal)) {
    if (!srcMap.has(c.name)) {
      ddl.push(`ALTER TABLE ${tbl} DROP COLUMN ${qIdent(c.name, dialect)}`);
      changes.push(`列 ${c.name} 仅存在于目标，将删除（破坏性）`);
    }
  }
  return { ddl, changes };
}

/** 对比两个连接的结构（可分别为两侧指定 库/模式；PG 不传模式默认 public） */
export async function runDiff(
  leftId: string,
  rightId: string,
  leftOpts?: DiffSideOptions,
  rightOpts?: DiffSideOptions,
): Promise<SchemaDiffResult> {
  const [left, right] = await Promise.all([
    introspect(leftId, leftOpts),
    introspect(rightId, rightOpts),
  ]);
  const leftDialect: Dialect = getMysql(leftId) ? 'mysql' : 'postgres';
  const rightDialect: Dialect = getMysql(rightId) ? 'mysql' : 'postgres';
  const names = new Set<string>([...left.keys(), ...right.keys()]);
  const items: SchemaDiffItem[] = [];
  for (const name of [...names].sort()) {
    const l = left.get(name);
    const r = right.get(name);
    // 文案用现有口径（兼容旧 UI）；DDL 用生成函数的结果（更精确）
    const changes: string[] = [];
    if (!l) changes.push('右侧存在，左侧缺失该表');
    else if (!r) changes.push('左侧存在，右侧缺失该表');
    else {
      const lMap = new Map(l.map((c) => [c.name, c.fullType]));
      const rMap = new Map(r.map((c) => [c.name, c.fullType]));
      for (const col of new Set([...lMap.keys(), ...rMap.keys()])) {
        const lt = lMap.get(col);
        const rt = rMap.get(col);
        if (lt && !rt) changes.push(`列 ${col} 仅存在于左侧`);
        else if (!lt && rt) changes.push(`列 ${col} 仅存在于右侧`);
        else if (lt !== rt) changes.push(`列 ${col} 类型不一致：左 ${lt} / 右 ${rt}`);
      }
    }

    const toRight = buildSyncDdl(
      name, l ?? [], r,
      rightDialect, rightOpts?.database, rightOpts?.schema,
    );
    const toLeft = buildSyncDdl(
      name, r ?? [], l,
      leftDialect, leftOpts?.database, leftOpts?.schema,
    );
    items.push({
      name,
      inLeft: !!l,
      inRight: !!r,
      changes,
      leftColumns: l,
      rightColumns: r,
      ddlToRight: toRight.ddl,
      ddlToLeft: toLeft.ddl,
    });
  }
  logger.info(`结构对比完成：${items.length} 个对象，${items.filter((i) => i.changes.length).length} 个有差异`);
  return {
    items,
    leftKind: leftDialect,
    rightKind: rightDialect,
    leftTarget: leftOpts,
    rightTarget: rightOpts,
  };
}

/**
 * 执行结构同步 DDL（逐条顺序执行，遇错立即停止并返回已执行进度）。
 *
 * 调用方必须先展示完整 SQL 并获得用户确认；本函数不做任何"智能修复"，
 * 严格按传入语句原样执行，避免误伤目标库。
 *
 * @param connectionId 目标连接（要被同步的一侧）
 * @param statements 待执行的 DDL 语句（来自 diff 结果的 ddlToLeft / ddlToRight）
 * @param database 目标库（PG 可作为切换库的参数；MySQL 由 getMysqlPool 处理）
 */
export async function applySchemaSync(
  connectionId: string,
  statements: string[],
  database?: string,
): Promise<{ executed: number; total: number; error?: string }> {
  const mysqlPool = getMysql(connectionId);
  const pgPool = getPg(connectionId);
  if (!mysqlPool && !pgPool) throw new Error('目标连接不是数据库类型或未建立连接');
  const pool = mysqlPool ? await getMysqlPool(connectionId, database) : await getPgPool(connectionId, database);
  const total = statements.length;
  for (let i = 0; i < statements.length; i += 1) {
    const sql = statements[i].trim();
    if (!sql) continue;
    const start = Date.now();
    try {
      if (mysqlPool) await (pool as Awaited<ReturnType<typeof getMysqlPool>>).query(sql);
      else await (pool as Awaited<ReturnType<typeof getPgPool>>).query(sql);
      audit({ connId: connectionId, db: database, sql, ok: true, elapsedMs: Date.now() - start, source: 'schema-sync' });
    } catch (e) {
      const msg = (e as Error).message;
      audit({ connId: connectionId, db: database, sql, ok: false, elapsedMs: Date.now() - start, source: 'schema-sync' });
      logger.error(`结构同步第 ${i + 1}/${total} 条执行失败：${msg}`);
      return { executed: i, total, error: `第 ${i + 1}/${total} 条失败：${msg}` };
    }
  }
  logger.info(`结构同步完成：${total} 条 DDL 已执行`);
  return { executed: total, total };
}
