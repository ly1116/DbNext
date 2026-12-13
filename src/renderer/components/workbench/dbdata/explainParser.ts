/**
 * EXPLAIN 文本计划解析器（纯前端，零依赖）。
 * 解析 PostgreSQL / Vastbase(openGauss) / MySQL 的缩进树形 EXPLAIN 输出。
 *
 * PG 典型行：
 *   "Nested Loop  (cost=0.29..12.45 rows=3 width=64) (actual time=0.02..0.10 rows=3 loops=1)"
 *   "  ->  Seq Scan on users  (cost=0.00..1.50 rows=10 width=36) (actual time=0.01..0.03 rows=10 loops=1)"
 *   "        Filter: (active = true)"
 * MySQL 典型行：
 *   "id | select_type | table | type | possible_keys | key | rows | Extra"
 *   （表格形式单独处理）
 */

export interface ExplainNode {
  /** 节点标题，如 "Seq Scan on users" */
  title: string;
  /** 节点类型，如 Seq Scan / Index Scan / Nested Loop / Sort */
  kind: string;
  /** 表名（若能解析） */
  table?: string;
  /** 计划器估算行数 */
  estRows?: number;
  /** 计划器估算成本区间 */
  cost?: string;
  /** 实际执行行数（ANALYZE） */
  actualRows?: number;
  /** 实际耗时区间（ANALYZE） */
  actualTime?: string;
  /** 附加信息（Filter / Index Cond / Sort Key 等） */
  details: string[];
  /** 子节点 */
  children: ExplainNode[];
  /** 原始终点行（tooltip） */
  raw: string;
}

/** 从查询结果里提取计划文本（兼容列名 QUERY PLAN / Explain / 单列） */
export function extractPlanText(rows: Record<string, unknown>[], columns?: { name: string }[]): string {
  if (!rows?.length) return '';
  const preferred = ['QUERY PLAN', 'QUERY_PLAN', 'Explain', 'EXPLAIN', 'plan', 'Plan'];
  let key = preferred.find((k) => k in rows[0]);
  if (!key) {
    // 取第一个字符串列
    const strKey = columns?.find((c) => typeof rows[0][c.name] === 'string')?.name
      ?? Object.keys(rows[0]).find((k) => typeof rows[0][k] === 'string');
    key = strKey;
  }
  if (!key) return '';
  return rows.map((r) => String(r[key] ?? '')).join('\n');
}

/** 解析缩进树形 EXPLAIN 文本为节点树 */
export function parseExplainTree(text: string): ExplainNode[] {
  const lines = text.split('\n').filter((l) => l.trim());
  if (!lines.length) return [];
  const roots: ExplainNode[] = [];
  // 栈元素：[缩进层级, 节点]
  const stack: { level: number; node: ExplainNode }[] = [];

  for (const line of lines) {
    const leading = line.match(/^\s*/)?.[0].length ?? 0;
    // PG 每行缩进 2 或 6（子节点"+->"多缩进）；宽泛处理：每 2 空格算一层，但 "->" 箭头特殊
    const level = Math.floor(leading / 2);
    const trimmed = line.trim().replace(/^(->|\+->)\s*/, '');
    if (!trimmed) continue;

    // 判断是否为「详情行」（Filter / Index Cond / Sort Key / Buffers 等）——挂在最近节点下
    const isDetail = /^(Filter|Index Cond|Recheck Cond|Sort Key|Group Key|Hash Cond|Merge Cond|Join Filter|Rows Removed|Buffers|Output|Heap Fetches|One-Time Filter|Subplan|InitPlan|CTE|Worker|Timing|I\/O Timings|WAL|Actual|Planning|Execution)\b/i.test(trimmed);
    if (isDetail && stack.length) {
      stack[stack.length - 1].node.details.push(trimmed);
      continue;
    }

    const node = parseNodeLine(trimmed);
    if (!node) continue;

    // 回退栈到当前层级
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else roots.push(node);
    stack.push({ level, node });
  }
  return roots;
}

/** 解析单行节点：提取类型/成本/行数/耗时 */
function parseNodeLine(line: string): ExplainNode | null {
  // 跳过纯分隔线 / 空行
  if (/^[-\s]+$/.test(line) || /^\d+ rows?/.test(line)) return null;

  // 成本/估算：(cost=0.29..12.45 rows=3 width=64)
  const costM = line.match(/\(cost=([\d.]+)\.\.([\d.]+)\s+rows=(\d+)\s+width=(\d+)\)/i);
  // 实际：(actual time=0.020..0.100 rows=3 loops=1)
  const actualM = line.match(/\(actual time=([\d.]+)\.\.([\d.]+)\s+rows=(\d+)\s+loops=(\d+)\)/i);
  // MySQL 风格：rows=10（无 cost 括号）
  const myRowsM = !costM ? line.match(/\brows[=:]\s*(\d+)/i) : null;

  let title = line;
  if (costM) title = title.slice(0, costM.index).trim();
  else if (actualM) title = title.slice(0, actualM.index).trim();
  // MySQL 表格行（id | select_type | ...）不在此解析，交给 parseMysqlTable
  title = title.replace(/\s+\(cost=.*$/, '').replace(/\s+\(actual.*$/, '').trim();
  if (!title || title.length > 200) return null;

  // 类型 = 标题首个词（Seq Scan / Index Scan / Nested Loop / Sort ...）
  const kind = (title.match(/^([A-Z][A-Za-z ]*?(?:Scan|Join|Sort|Aggregate|Limit|Hash|Append|Result|Gather|Merge|Unique|Group|SetOp|Materialize|Values|Function|Subquery|LockRows|Bitmap|Incremental|Window))/)?.[1] ?? title.split(/\s+(?:on|using|for)\b/i)[0]).trim();

  // 表名：PG "Scan on schema.table" / "Scan using idx on table"
  const tableM = title.match(/\bon\s+([\w."]+)/i);
  const table = tableM ? tableM[1].replace(/"/g, '') : undefined;

  return {
    title,
    kind,
    table,
    estRows: costM ? Number(costM[3]) : (myRowsM ? Number(myRowsM[1]) : undefined),
    cost: costM ? `${costM[1]}..${costM[2]}` : undefined,
    actualRows: actualM ? Number(actualM[3]) : undefined,
    actualTime: actualM ? `${actualM[1]}..${actualM[2]}` : undefined,
    details: [],
    children: [],
    raw: line,
  };
}

/** MySQL EXPLAIN 表格结果 → 节点列表（每个表一行，按 id 分组） */
export function parseMysqlTable(rows: Record<string, unknown>[]): ExplainNode[] {
  if (!rows?.length) return [];
  return rows.map((r) => {
    const table = String(r.table ?? r.Table ?? '—');
    const type = String(r.type ?? r.Type ?? '');
    const key = String(r.key ?? r.Key ?? '');
    const rowsEst = Number(r.rows ?? 0);
    const extra = String(r.Extra ?? '');
    const detail: string[] = [];
    if (key && key !== 'NULL') detail.push(`索引: ${key}`);
    if (type && type !== 'NULL') detail.push(`访问类型: ${type}`);
    if (extra && extra !== 'NULL') detail.push(extra);
    const possible = String(r.possible_keys ?? '');
    if (possible && possible !== 'NULL') detail.push(`可选索引: ${possible}`);
    return {
      title: `${table}${type ? ` · ${type}` : ''}`,
      kind: type || 'SCAN',
      table: table === '—' ? undefined : table,
      estRows: rowsEst || undefined,
      details: detail,
      children: [],
      raw: JSON.stringify(r),
    } as ExplainNode;
  });
}

/** 统计信息：节点数、最慢节点、总估算成本 */
export function explainStats(nodes: ExplainNode[]): { count: number; maxActualMs?: number; maxCost?: number; tableScans: number } {
  let count = 0;
  let maxActualMs: number | undefined;
  let maxCost: number | undefined;
  let tableScans = 0;
  const walk = (ns: ExplainNode[]) => {
    for (const n of ns) {
      count++;
      if (n.actualTime) {
        const ms = Number(n.actualTime.split('..')[1]);
        if (!Number.isNaN(ms) && (maxActualMs === undefined || ms > maxActualMs)) maxActualMs = ms;
      }
      if (n.cost) {
        const c = Number(n.cost.split('..')[1]);
        if (!Number.isNaN(c) && (maxCost === undefined || c > maxCost)) maxCost = c;
      }
      if (/Seq Scan|FULL TABLE SCAN|ALL$/i.test(n.kind) || /Seq Scan/i.test(n.title)) tableScans++;
      walk(n.children);
    }
  };
  walk(nodes);
  return { count, maxActualMs, maxCost, tableScans };
}
