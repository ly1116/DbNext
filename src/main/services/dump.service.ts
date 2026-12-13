import type { DumpRequest, DumpResult } from '@shared/types';
import { listObjects, listColumns, tableData, getViewDefinition } from './sql.service';
import { getMysql, getOracle, getConnDatabase } from '../clients/manager';

/**
 * 整库 SQL 转储（mysqldump 式，V2-IO-02）。
 *
 * 生成可执行的 SQL 文本：头部注释 → 每张表的 CREATE TABLE（简化）→ INSERT 数据 → 视图定义。
 * 不做跨方言映射（同库恢复用），目标库类型需与源一致。
 */

function dialect(connId: string): 'mysql' | 'postgres' | 'oracle' {
  if (getOracle(connId)) return 'oracle';
  if (getMysql(connId)) return 'mysql';
  return 'postgres';
}

function qi(name: string, d: string): string {
  if (d === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

/** SQL 字面量（与 renderer sqlLiteral 同规则） */
function lit(v: unknown, dataType = ''): string {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return `'${v.toISOString().replace('T', ' ').slice(0, 19)}'`;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  const s = String(v);
  if (/^(int|bigint|smallint|numeric|decimal|float|double|real|number)/i.test(dataType) && /^-?\d+(\.\d+)?$/.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

/** 生成建表 DDL（简化版：列名+类型+可空+主键） */
function createDdl(table: string, cols: Awaited<ReturnType<typeof listColumns>>, d: string, schema?: string): string {
  const q = (n: string) => qi(n, d);
  const qt = schema ? `${q(schema)}.${q(table)}` : q(table);
  const lines = cols.map((c) => {
    const type = c.fullType || c.dataType || 'TEXT';
    return `  ${q(c.name)} ${type}${c.nullable ? '' : ' NOT NULL'}${c.defaultValue ? ` DEFAULT ${c.defaultValue}` : ''}`;
  });
  const pk = cols.filter((c) => c.key === 'PRI').map((c) => q(c.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(', ')})`);
  return `CREATE TABLE ${qt} (\n${lines.join(',\n')}\n);`;
}

export async function dumpDatabase(req: DumpRequest): Promise<DumpResult> {
  const { connId } = req;
  if (!connId) throw new Error('请选择连接');
  const d = dialect(connId);
  const schema = req.schema || (d === 'mysql' ? getConnDatabase(connId) : 'public');
  const db = req.db || getConnDatabase(connId);
  const pieces: string[] = [];
  const warnings: string[] = [];
  let tables = 0;
  let rows = 0;

  pieces.push('-- ============================================');
  pieces.push('-- DataRoost SQL Dump');
  pieces.push(`-- 时间: ${new Date().toLocaleString('zh-CN')}`);
  pieces.push(`-- 方言: ${d}  库/模式: ${db || schema}`);
  pieces.push('-- ============================================');
  pieces.push('');
  if (d === 'mysql') pieces.push('SET FOREIGN_KEY_CHECKS = 0;');
  if (d === 'postgres') pieces.push('BEGIN;');

  const allTables = req.tables?.length ? req.tables : await listObjects(connId, 'table', schema, db);
  for (const table of allTables) {
    try {
      const cols = await listColumns(connId, schema, table, db);
      if (!cols.length) continue;
      const qt = schema ? `${qi(schema, d)}.${qi(table, d)}` : qi(table, d);

      if (req.include !== 'data') {
        pieces.push(`-- ---------- 表结构: ${table} ----------`);
        if (req.dropIfExists) pieces.push(`DROP TABLE IF EXISTS ${qt};`);
        pieces.push(`${createDdl(table, cols, d, schema)}`);
        pieces.push('');
      }
      if (req.include !== 'schema') {
        // 分页拉数据（每批可配，单表上限可配，0=不限制）
        const batch = Math.min(5000, Math.max(100, req.batchSize ?? 1000));
        const maxRows = req.maxRowsPerTable === 0 ? Infinity : Math.max(100, req.maxRowsPerTable ?? 50000);
        let offset = 0;
        let total = 0;
        while (true) {
          const r = await tableData(connId, schema, table, batch, db, offset);
          if (!r.rows.length) break;
          const vals = r.rows.map((row) => `(${cols.map((c) => lit(row[c.name], c.dataType)).join(', ')})`).join(',\n');
          pieces.push(`INSERT INTO ${qt} (${cols.map((c) => qi(c.name, d)).join(', ')}) VALUES\n${vals};`);
          total += r.rows.length;
          offset += r.rows.length;
          if (r.rows.length < batch || total >= maxRows) break;
        }
        rows += total;
        if (total >= maxRows && maxRows !== Infinity) warnings.push(`${table}: 达到单表 ${maxRows} 行上限，数据可能不完整`);
        pieces.push('');
        tables++;
      }
    } catch (e) {
      warnings.push(`${table}: ${(e as Error).message}`);
    }
  }

  // 视图定义
  if (req.includeViews) {
    try {
      const views = await listObjects(connId, 'view', schema, db);
      for (const v of views) {
        try {
          const def = await getViewDefinition(connId, 'view', schema, v, db);
          pieces.push(`-- ---------- 视图: ${v} ----------`);
          pieces.push(`${def.ddl};`);
          pieces.push('');
        } catch { warnings.push(`视图 ${v}: 无法读取定义`); }
      }
    } catch { warnings.push('无法枚举视图'); }
  }

  if (d === 'postgres') pieces.push('COMMIT;');
  if (d === 'mysql') pieces.push('SET FOREIGN_KEY_CHECKS = 1;');

  return { sql: pieces.join('\n'), tables, rows, warnings };
}
