import type { GlobalSearchResult, GlobalSearchHit } from '@shared/types';
import { listColumns, listObjects, runSql } from './sql.service';
import { getConnDatabase, getMysql, getOracle } from '../clients/manager';

/**
 * 全局跨表搜索：按值在所有表的文本列里搜索。
 *
 * 策略：枚举表 → 每表 listColumns 筛文本列 → 对每列发一条
 *   SELECT pk/col FROM table WHERE col ILIKE '%kw%' LIMIT n
 * 汇总命中。为避免大库卡死：限制表数 200、每表列数 20、每列命中 10 条、并发 4。
 */

/** 是否文本/字符类型列（可 LIKE 搜索） */
function isTextType(dt: string): boolean {
  return /^(char|varchar|nchar|nvarchar|text|ntext|clob|longtext|mediumtext|tinytext|enum|set|citext|name|bpchar)/i.test(dt.trim());
}

/** 标识符引用 */
function qi(name: string, dialect: string): string {
  if (dialect === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function literal(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export async function globalSearch(opts: {
  connId: string;
  keyword: string;
  schema?: string;
  db?: string;
  maxTables?: number;
  perColumnLimit?: number;
}): Promise<GlobalSearchResult> {
  const kw = (opts.keyword ?? '').trim();
  if (!kw) return { keyword: '', hits: [], tablesScanned: 0, columnsScanned: 0, truncated: false };
  // 搜索词会拼进 LIKE 字面量：拒绝明显注入字符（正常业务搜索不会含这些）
  if (/[;]|--|\/\*|\*\/|\\/.test(kw)) throw new Error('搜索词不能包含 ; -- /* */ 或反斜杠');
  const connId = opts.connId;
  if (!connId) throw new Error('请先选择连接');

  const dialect = getOracle(connId) ? 'oracle' : getMysql(connId) ? 'mysql' : 'postgres';
  const schema = opts.schema || (dialect === 'mysql' ? (opts.db || getConnDatabase(connId)) : 'public');
  const db = opts.db || getConnDatabase(connId);
  const maxTables = Math.min(200, Math.max(1, opts.maxTables ?? 100));
  const perCol = Math.min(50, Math.max(1, opts.perColumnLimit ?? 10));

  const allTables = await listObjects(connId, 'table', schema, db);
  const tables = allTables.slice(0, maxTables);
  const truncated = allTables.length > maxTables;

  let columnsScanned = 0;
  const hits: GlobalSearchHit[] = [];

  // 并发 4 处理表
  let cursor = 0;
  const worker = async () => {
    while (cursor < tables.length) {
      const table = tables[cursor++];
      try {
        const cols = await listColumns(connId, schema, table, db);
        const textCols = cols.filter((c) => isTextType(c.dataType ?? '')).slice(0, 20);
        if (!textCols.length) continue;
        const qTable = `${qi(schema, dialect)}.${qi(table, dialect)}`;
        // 每列单独查（便于展示「哪一列命中」），串行但每表最多 20 列
        for (const col of textCols) {
          columnsScanned++;
          const op = dialect === 'postgres' ? 'ILIKE' : 'LIKE';
          const sql = `SELECT ${qi(col.name, dialect)} AS hit_value FROM ${qTable} WHERE ${qi(col.name, dialect)} ${op} ${literal(`%${kw}%`)} LIMIT ${perCol}`;
          try {
            const r = await runSql(connId, sql, db);
            if (!r.rows.length) continue;
            hits.push({
              schema,
              table,
              column: col.name,
              count: r.rows.length,
              samples: r.rows.map((row) => String(row.hit_value ?? '')).filter(Boolean),
            });
          } catch {
            /* 单列查询失败（权限/方言差异）不影响整体 */
          }
        }
      } catch {
        /* 单表内省失败跳过 */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, tables.length) }, () => worker()));

  // 命中多的排前面
  hits.sort((a, b) => b.count - a.count || a.table.localeCompare(b.table));
  return { keyword: kw, hits, tablesScanned: tables.length, columnsScanned, truncated };
}
