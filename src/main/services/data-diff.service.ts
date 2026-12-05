import type { DataDiffRequest, DataDiffResult, DataDiffItem, DataDiffRowChange } from '@shared/types';
import { listColumns, tableData } from './sql.service';
import { getConnDatabase, getMysql, getOracle } from '../clients/manager';

/**
 * 表数据对比（按主键比对行增删改）。
 *
 * 从两侧各拉最多 maxRows 行到内存，按主键建 Map 比对：
 * - 左有右无 → insert（把 right 补成 left）
 * - 左无右有 → delete
 * - 都有但列值不同 → update
 *
 * 超过 maxRows 时置 truncated=true 并在结果里提示（避免超大表 OOM）。
 */

/** 主键值 → 稳定字符串（用于 Map key） */
function pkKey(pk: Record<string, unknown>, cols: string[]): string {
  return cols.map((c) => {
    const v = pk[c];
    if (v === null || v === undefined) return `${c}=\u0000`;
    if (v instanceof Date) return `${c}=${v.toISOString()}`;
    if (typeof v === 'object') return `${c}=${JSON.stringify(v)}`;
    return `${c}=${String(v)}`;
  }).join('\u0001');
}

/** 生成 SQL 字面量（与 renderer 的 sqlLiteral 行为对齐） */
function literal(v: unknown, dataType = ''): string {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return `'${v.toISOString().replace('T', ' ').slice(0, 19)}'`;
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  const s = String(v);
  // 数值型不加引号（靠 dataType 判定 + 纯数字启发式）
  if (/^(int|bigint|smallint|numeric|decimal|float|double|real|number|serial)/i.test(dataType) && /^-?\d+(\.\d+)?$/.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

/** 标识符引用：PG/Oracle 双引号，MySQL 反引号 */
function quoteIdent(name: string, dialect: string): string {
  if (dialect === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function dialectOf(connId: string): string {
  if (getOracle(connId)) return 'oracle';
  if (getMysql(connId)) return 'mysql';
  return 'postgres';
}

async function pull(
  side: DataDiffRequest['left'],
  pkCols: string[],
  columns: string[],
  maxRows: number,
): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const colsToSelect = [...new Set([...pkCols, ...columns])];
  // 用 tableData 拉数据：orderBy 按主键排保证两侧顺序稳定（便于比对，实际比对靠 Map 不依赖顺序）
  const r = await tableData(
    side.connId,
    side.schema,
    side.table,
    maxRows + 1,
    side.db ?? getConnDatabase(side.connId),
    0,
    { orderBy: pkCols.map((c) => quoteIdent(c, dialectOf(side.connId))).join(', ') },
  );
  const truncated = r.rows.length > maxRows;
  const rows = (truncated ? r.rows.slice(0, maxRows) : r.rows)
    .map((row) => Object.fromEntries(colsToSelect.filter((c) => c in row).map((c) => [c, row[c]])));
  return { rows, truncated };
}

export async function runDataDiff(req: DataDiffRequest): Promise<DataDiffResult> {
  if (!req.left?.connId || !req.right?.connId || !req.left.table || !req.right.table) {
    throw new Error('请选择左右两侧的连接与表');
  }
  const maxRows = Math.min(50000, Math.max(100, req.maxRows ?? 10000));
  const rightDialect = dialectOf(req.right.connId);

  // 列元数据：优先用户指定，否则取左表列（按原名）
  let columns = req.columns?.length ? [...req.columns] : [];
  let pkCols = req.pkCols?.length ? [...req.pkCols] : [];
  if (!columns.length || !pkCols.length) {
    const cols = await listColumns(req.left.connId, req.left.schema || getConnDatabase(req.left.connId), req.left.table, req.left.db);
    if (!columns.length) columns = cols.map((c) => c.name);
    if (!pkCols.length) pkCols = cols.filter((c) => c.key === 'PRI').map((c) => c.name);
  }
  if (!columns.length) throw new Error('左表没有可对比的列');
  if (!pkCols.length) throw new Error('左表没有主键，请在配置里手动指定主键列');

  const [l, r] = await Promise.all([
    pull(req.left, pkCols, columns, maxRows),
    pull(req.right, pkCols, columns, maxRows),
  ]);

  const leftMap = new Map(l.rows.map((row) => [pkKey(row, pkCols), row]));
  const rightMap = new Map(r.rows.map((row) => [pkKey(row, pkCols), row]));

  const items: DataDiffItem[] = [];
  const syncSql: string[] = [];
  const rightQ = `${quoteIdent(req.right.schema, rightDialect)}.${quoteIdent(req.right.table, rightDialect)}`;
  const targetQ = rightQ; // 生成把 right 同步成 left 的 SQL
  const counts = { insert: 0, delete: 0, update: 0, same: 0 };

  // left 有 right 无 → insert；都有但值不同 → update
  for (const [key, lrow] of leftMap) {
    const rrow = rightMap.get(key);
    const pkLabel = pkCols.map((c) => `${c}=${String(lrow[c] ?? '')}`).join(', ');
    if (!rrow) {
      const change: DataDiffRowChange = { kind: 'insert', pk: Object.fromEntries(pkCols.map((c) => [c, lrow[c]])), row: lrow };
      items.push({ pkLabel, change });
      counts.insert++;
      const cols = columns.filter((c) => c in lrow);
      syncSql.push(`INSERT INTO ${targetQ} (${cols.map((c) => quoteIdent(c, rightDialect)).join(', ')}) VALUES (${cols.map((c) => literal(lrow[c])).join(', ')});`);
      continue;
    }
    const changed = columns.filter((c) => JSON.stringify(lrow[c]) !== JSON.stringify(rrow[c]));
    if (changed.length) {
      const change: DataDiffRowChange = { kind: 'update', pk: Object.fromEntries(pkCols.map((c) => [c, lrow[c]])), before: rrow, after: lrow, changed };
      items.push({ pkLabel, change });
      counts.update++;
      const nonPk = changed.filter((c) => !pkCols.includes(c));
      if (nonPk.length) {
        const sets = nonPk.map((c) => `${quoteIdent(c, rightDialect)} = ${literal(lrow[c])}`).join(', ');
        const where = pkCols.map((c) => `${quoteIdent(c, rightDialect)} = ${literal(lrow[c])}`).join(' AND ');
        syncSql.push(`UPDATE ${targetQ} SET ${sets} WHERE ${where};`);
      }
    } else {
      counts.same++;
    }
  }

  // right 有 left 无 → delete
  for (const [key, rrow] of rightMap) {
    if (leftMap.has(key)) continue;
    const pkLabel = pkCols.map((c) => `${c}=${String(rrow[c] ?? '')}`).join(', ');
    items.push({ pkLabel, change: { kind: 'delete', pk: Object.fromEntries(pkCols.map((c) => [c, rrow[c]])), row: rrow } });
    counts.delete++;
    const where = pkCols.map((c) => `${quoteIdent(c, rightDialect)} = ${literal(rrow[c])}`).join(' AND ');
    syncSql.push(`DELETE FROM ${targetQ} WHERE ${where};`);
  }

  return {
    left: { connId: req.left.connId, schema: req.left.schema, table: req.left.table, rowCount: l.rows.length, truncated: l.truncated },
    right: { connId: req.right.connId, schema: req.right.schema, table: req.right.table, rowCount: r.rows.length, truncated: r.truncated },
    pkCols, columns, items, counts, syncSql,
  };
}
