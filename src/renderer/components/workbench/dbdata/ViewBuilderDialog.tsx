import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@renderer/api';
import { Icon } from '@renderer/components/common/icons';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@renderer/components/ui/select';
import { Popover, PopoverTrigger, PopoverContent } from '@renderer/components/ui/popover';
import { cn } from '@renderer/utils/cn';
import { errMsg } from '@renderer/utils/errMsg';
import type { DbColumn, DbForeignKey, DbObjectMeta } from '@shared/types';

/**
 * 可视化视图构建器：选表 → 自动/手动 JOIN → 勾字段 → 筛选 → 实时预览 SQL → 一键创建。
 * 视图本质是 SELECT，这里把常见配置图形化；复杂查询仍可在生成后到查询页继续编辑。
 */

type SelTable = { name: string; alias: string; columns: DbColumn[] };
type Join = { id: number; fromTable: string; fromCol: string; toTable: string; toCol: string; type: 'INNER' | 'LEFT' };
type OutCol = { id: number; table: string; col: string; alias: string };
type Filter = { id: number; table: string; col: string; op: string; value: string; logic: 'AND' | 'OR' };

const OPS = ['=', '<>', '>', '>=', '<', '<=', 'LIKE', 'IS NULL', 'IS NOT NULL', 'IN'];

interface ViewBuilderDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  connId: string;
  schema: string;
  pgDb?: string;
  dialect: 'mysql' | 'postgres' | 'oracle';
  kind: 'view' | 'mview';
  /** 创建成功后回调（刷新清单） */
  onCreated?: () => void;
}

let uid = 1;
const nextId = () => uid++;

export function ViewBuilderDialog({ open, onOpenChange, connId, schema, pgDb, dialect, kind, onCreated }: ViewBuilderDialogProps) {
  const db = dialect === 'postgres' ? pgDb : schema;
  const q = useCallback((s: string) => (dialect === 'mysql' ? `\`${s.replace(/`/g, '``')}\`` : `"${s.replace(/"/g, '""')}"`), [dialect]);
  const qualified = useCallback((t: string) => (dialect === 'mysql' ? q(t) : `${q(schema)}.${q(t)}`), [dialect, schema, q]);

  const [viewName, setViewName] = useState(kind === 'mview' ? 'new_mview' : 'new_view');
  const [allTables, setAllTables] = useState<DbObjectMeta[]>([]);
  const [tableQuery, setTableQuery] = useState('');
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [tables, setTables] = useState<SelTable[]>([]);
  const [joins, setJoins] = useState<Join[]>([]);
  const [outs, setOuts] = useState<OutCol[]>([]);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSql, setShowSql] = useState(true);

  /** 打开时加载表列表（含注释，供搜索与展示） */
  useEffect(() => {
    if (!open) return;
    setError(null);
    setLoadingTables(true);
    api.listObjectsMeta(connId, 'table', schema, db)
      .then((list) => setAllTables(list ?? []))
      .catch((e) => setError(errMsg(e)))
      .finally(() => setLoadingTables(false));
  }, [open, connId, schema, db]);

  /** 按表名或注释模糊过滤，排除已加入的表 */
  const filteredTables = useMemo(() => {
    const kw = tableQuery.trim().toLowerCase();
    return allTables.filter((t) => {
      if (tables.some((s) => s.name === t.name)) return false;
      if (!kw) return true;
      return t.name.toLowerCase().includes(kw) || (t.comment ?? '').toLowerCase().includes(kw);
    });
  }, [allTables, tables, tableQuery]);

  /** 查外键：给新表与已选表之间生成 JOIN 建议 */
  const inferJoin = async (newTable: string, newCols: DbColumn[]): Promise<Join | null> => {
    for (const existing of tables) {
      const fks = await api.listForeignKeys(connId, schema, newTable, db).catch(() => [] as DbForeignKey[]);
      for (const fk of fks) {
        const ref = fk.refTable.split('.').pop() ?? fk.refTable;
        if (ref === existing.name && fk.columns[0] && fk.refColumns[0]) {
          return {
            id: nextId(), fromTable: existing.name, fromCol: fk.refColumns[0],
            toTable: newTable, toCol: fk.columns[0], type: 'INNER',
          };
        }
      }
      // 反向：已选表的外键指向新表
      const fks2 = await api.listForeignKeys(connId, schema, existing.name, db).catch(() => [] as DbForeignKey[]);
      for (const fk of fks2) {
        const ref = fk.refTable.split('.').pop() ?? fk.refTable;
        if (ref === newTable && fk.columns[0] && fk.refColumns[0]) {
          return {
            id: nextId(), fromTable: existing.name, fromCol: fk.columns[0],
            toTable: newTable, toCol: fk.refColumns[0], type: 'INNER',
          };
        }
      }
    }
    // 无外键：尝试同名列推断
    for (const existing of tables) {
      const shared = newCols.find((c) => existing.columns.some((ec) => ec.name === c.name));
      if (shared) return { id: nextId(), fromTable: existing.name, fromCol: shared.name, toTable: newTable, toCol: shared.name, type: 'INNER' };
    }
    return null;
  };

  /** 添加表：加载其字段，并尝试推断 JOIN */
  const addTable = async (name: string) => {
    if (tables.some((t) => t.name === name)) return;
    setError(null);
    try {
      const cols = await api.listColumns(connId, schema, name, db);
      const alias = name.length > 12 ? name.slice(0, 12) : name;
      const sel: SelTable = { name, alias, columns: cols ?? [] };
      setTables((prev) => [...prev, sel]);
      // 默认勾选该表全部字段
      setOuts((prev) => [...prev, ...sel.columns.map((c) => ({ id: nextId(), table: name, col: c.name, alias: '' }))]);
      if (tables.length > 0) {
        const j = await inferJoin(name, sel.columns);
        if (j) setJoins((prev) => [...prev, j]);
      }
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const removeTable = (name: string) => {
    setTables((prev) => prev.filter((t) => t.name !== name));
    setOuts((prev) => prev.filter((o) => o.table !== name));
    setJoins((prev) => prev.filter((j) => j.fromTable !== name && j.toTable !== name));
    setFilters((prev) => prev.filter((f) => f.table !== name));
  };

  /** 切换某字段是否输出 */
  const toggleOut = (table: string, col: string) => {
    setOuts((prev) => {
      const hit = prev.find((o) => o.table === table && o.col === col);
      return hit ? prev.filter((o) => o.id !== hit.id) : [...prev, { id: nextId(), table, col, alias: '' }];
    });
  };

  /** 全选 / 取消全选某张表的全部字段 */
  const toggleTableCols = (table: SelTable) => {
    const cols = table.columns.map((c) => c.name);
    setOuts((prev) => {
      const allOn = cols.every((c) => prev.some((o) => o.table === table.name && o.col === c));
      if (allOn) return prev.filter((o) => o.table !== table.name); // 全选态 → 取消全选
      const exist = new Set(prev.filter((o) => o.table === table.name).map((o) => o.col));
      return [...prev, ...cols.filter((c) => !exist.has(c)).map((c) => ({ id: nextId(), table: table.name, col: c, alias: '' }))];
    });
  };

  /** 生成 CREATE VIEW SQL */
  const sql = useMemo(() => {
    if (!viewName.trim() || tables.length === 0 || outs.length === 0) return '-- 请先选择表并勾选至少一个字段';
    const sel = outs.map((o) => {
      const t = tables.find((x) => x.name === o.table);
      const expr = `${q(t?.alias || o.table)}.${q(o.col)}`;
      return o.alias.trim() ? `${expr} AS ${q(o.alias.trim())}` : expr;
    }).join(',\n  ');
    const from = `${qualified(tables[0].name)} ${q(tables[0].alias)}`;
    const joinSql = joins.filter((j) => tables.some((t) => t.name === j.fromTable) && tables.some((t) => t.name === j.toTable))
      .map((j) => `${j.type} JOIN ${qualified(j.toTable)} ${q(tables.find((t) => t.name === j.toTable)?.alias || j.toTable)} ON ${q(tables.find((t) => t.name === j.fromTable)?.alias || j.fromTable)}.${q(j.fromCol)} = ${q(tables.find((t) => t.name === j.toTable)?.alias || j.toTable)}.${q(j.toCol)}`)
      .join('\n');
    const whereSql = filters.filter((f) => f.col && (f.op === 'IS NULL' || f.op === 'IS NOT NULL' || f.value.trim()))
      .map((f, i) => {
        const t = tables.find((x) => x.name === f.table);
        const expr = `${q(t?.alias || f.table)}.${q(f.col)}`;
        if (f.op === 'IS NULL' || f.op === 'IS NOT NULL') return `${i === 0 ? '' : f.logic + ' '}${expr} ${f.op}`;
        if (f.op === 'IN') {
          const vals = f.value.split(',').map((v) => `'${v.trim().replace(/'/g, "''")}'`).join(', ');
          return `${i === 0 ? '' : f.logic + ' '}${expr} IN (${vals})`;
        }
        const lit = /^[-+]?\d+(\.\d+)?$/.test(f.value.trim()) ? f.value.trim() : `'${f.value.trim().replace(/'/g, "''")}'`;
        return `${i === 0 ? '' : f.logic + ' '}${expr} ${f.op} ${lit}`;
      }).join('\n  ');
    const head = kind === 'mview' ? 'CREATE MATERIALIZED VIEW' : 'CREATE OR REPLACE VIEW';
    return `${head} ${qualified(viewName.trim())} AS\nSELECT\n  ${sel}\nFROM ${from}${joinSql ? '\n' + joinSql : ''}${whereSql ? `\nWHERE ${whereSql}` : ''};`;
  }, [viewName, tables, outs, joins, filters, kind, q, qualified]);

  /** 执行创建 */
  const create = async () => {
    if (!viewName.trim()) { setError('请输入视图名'); return; }
    if (tables.length === 0) { setError('请至少选择一张表'); return; }
    if (outs.length === 0) { setError('请勾选至少一个输出字段'); return; }
    setCreating(true);
    setError(null);
    try {
      await api.runSql(connId, sql, db);
      onCreated?.();
      onOpenChange(false);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setCreating(false);
    }
  };

  const labelCls = 'mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground';
  const panelCls = 'rounded-lg border border-border bg-card shadow-sm';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] max-w-[1080px] flex-col gap-0 overflow-hidden p-0">
        {/* 头部 */}
        <DialogHeader className="shrink-0 border-b border-border bg-gradient-to-r from-primary/[0.06] via-primary/[0.02] to-transparent px-5 py-3.5">
          <div className="flex items-center gap-3 pr-7">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-violet-500 to-purple-600 text-white shadow-sm">
              <Icon name={kind === 'mview' ? 'table-3' : 'eye'} className="h-[18px] w-[18px]" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-[length:var(--fs-body)] font-semibold">{kind === 'mview' ? '可视化创建物化视图' : '可视化创建视图'}</DialogTitle>
              <DialogDescription className="mt-0.5 text-[length:var(--fs-micro)] text-muted-foreground">选表、勾选字段、配置关联与筛选，自动生成 SQL</DialogDescription>
            </div>
            <div className="min-w-0 flex-1" />
            <Badge variant="secondary" className="shrink-0 rounded font-mono font-normal text-muted-foreground">{dialect === 'postgres' ? 'PostgreSQL' : dialect === 'mysql' ? 'MySQL' : 'Oracle'}</Badge>
            <Badge variant="secondary" className="shrink-0 rounded font-mono font-normal text-muted-foreground">{schema}</Badge>
          </div>
        </DialogHeader>

        {/* 主体 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-auto bg-muted/20 p-4">
          {/* 视图名：label 与输入框、预览框两行严格对齐 */}
          <div className={cn(panelCls, 'grid grid-cols-[224px_minmax(0,1fr)] items-start gap-3 p-3')}>
            <div className="min-w-0">
              <label className={labelCls}>{kind === 'mview' ? '物化视图' : '视图'}名称 <span className="text-destructive">*</span></label>
              <Input value={viewName} onChange={(e) => setViewName(e.target.value)} className="h-8 text-xs font-mono focus-visible:ring-2 focus-visible:ring-primary/20" placeholder="view_name" />
            </div>
            <div className="min-w-0">
              <label className={labelCls}>完整名称（预览）</label>
              <div className="flex h-8 items-center rounded border border-dashed border-border bg-muted/30 px-3 font-mono text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
                {dialect === 'mysql' ? schema : `${schema}.`}{viewName || 'view_name'}
              </div>
            </div>
          </div>

          {/* 左：选表 / 右：输出字段与筛选 */}
          <div className="grid grid-cols-2 gap-3">
            {/* 表选择 */}
            <div className={cn(panelCls, 'flex min-h-[320px] flex-col p-3')}>
              <div className="mb-2 flex items-center gap-2">
                <span className="flex h-5 w-5 items-center justify-center rounded bg-primary/10 text-primary"><Icon name="table" className="h-3 w-3" strokeWidth={2} /></span>
                <span className="text-[length:calc(var(--pref-fs)*0.9)] font-semibold">数据来源表</span>
                <Badge className="rounded-full px-1.5 font-mono text-[length:calc(var(--pref-fs)*0.78)]">{tables.length}</Badge>
              </div>
              <Popover open={tablePickerOpen} onOpenChange={setTablePickerOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="flex h-8 w-full items-center gap-2 rounded-md border border-input bg-background px-3 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon name="search" className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{loadingTables ? '加载中…' : '搜索表名 / 注释，选择加入…'}</span>
                    <Icon name="chevronDown" className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-[420px] p-0">
                  <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
                    <Icon name="search" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <input
                      autoFocus
                      value={tableQuery}
                      onChange={(e) => setTableQuery(e.target.value)}
                      placeholder="按表名或注释模糊搜索…"
                      spellCheck={false}
                      className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                    />
                    {tableQuery && (
                      <button type="button" onClick={() => setTableQuery('')} className="text-muted-foreground hover:text-foreground" title="清空">
                        <Icon name="close" className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  <div className="max-h-64 overflow-auto p-1">
                    {filteredTables.length === 0 && (
                      <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                        {loadingTables ? '加载中…' : allTables.length === 0 ? '无可用表' : '无匹配的表'}
                      </div>
                    )}
                    {filteredTables.map((t) => (
                      <button
                        key={t.name}
                        type="button"
                        onClick={() => { void addTable(t.name); setTableQuery(''); setTablePickerOpen(false); }}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60"
                      >
                        <Icon name="table" className="h-3.5 w-3.5 shrink-0 text-primary/70" strokeWidth={1.9} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-xs text-foreground">{t.name}</span>
                          {t.comment && <span className="block truncate text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">{t.comment}</span>}
                        </span>
                      </button>
                    ))}
                  </div>
                  <div className="border-t border-border px-2.5 py-1.5 text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">
                    共 {filteredTables.length} 张可选 · 表名与注释均支持模糊搜索
                  </div>
                </PopoverContent>
              </Popover>
              <div className="mt-2 min-h-0 flex-1 space-y-2 overflow-auto">
                {tables.length === 0 && (
                  <div className="flex h-40 flex-col items-center justify-center gap-2 text-muted-foreground">
                    <Icon name="table" className="h-8 w-8 opacity-40" strokeWidth={1.5} />
                    <span className="text-xs">从上方选择一张表开始</span>
                  </div>
                )}
                {tables.map((t, ti) => {
                  const onCount = t.columns.filter((c) => outs.some((o) => o.table === t.name && o.col === c.name)).length;
                  const allOn = t.columns.length > 0 && onCount === t.columns.length;
                  const someOn = onCount > 0 && onCount < t.columns.length;
                  return (
                    <div key={t.name} className="rounded-md border border-border bg-background">
                      <div className="flex items-center gap-2 border-b border-border bg-muted/50 px-2 py-1.5">
                        <span className="flex h-4 w-4 items-center justify-center rounded bg-primary/10 font-mono text-[10px] text-primary">{ti + 1}</span>
                        <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium" title={t.name}>{t.name}</span>
                        <Input
                          value={t.alias}
                          onChange={(e) => setTables((prev) => prev.map((x) => x.name === t.name ? { ...x, alias: e.target.value } : x))}
                          className="h-6 w-20 text-[11px] font-mono"
                          title="别名"
                          placeholder="别名"
                        />
                        <button onClick={() => removeTable(t.name)} className="text-muted-foreground hover:text-destructive" title="移除表">
                          <Icon name="close" className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      {/* 全选表头：勾选全选 / 取消全选，部分选中显示半选态 */}
                      <div className="flex items-center gap-2 border-b border-border bg-muted/30 px-2 py-1">
                        <input
                          type="checkbox"
                          checked={allOn}
                          ref={(el) => { if (el) el.indeterminate = someOn; }}
                          onChange={() => toggleTableCols(t)}
                          className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-primary"
                          title={allOn ? '取消全选该表字段' : '全选该表字段'}
                          aria-label={`全选 ${t.name} 的字段`}
                        />
                        <span className="text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">
                          全选字段 <span className="font-mono tabular-nums">{onCount}/{t.columns.length}</span>
                        </span>
                      </div>
                      {/* 字段列表：每行 复选框 + 字段名 + 注释 + 类型 */}
                      <div className="max-h-56 overflow-auto">
                        {t.columns.map((c) => {
                          const on = outs.some((o) => o.table === t.name && o.col === c.name);
                          return (
                            <label key={c.name} className="flex cursor-pointer items-center gap-2 border-b border-border/40 px-2 py-1 last:border-0 hover:bg-primary/[0.04]">
                              <Checkbox checked={on} onCheckedChange={() => toggleOut(t.name, c.name)} className="h-3.5 w-3.5" />
                              <span className={cn('w-[38%] shrink-0 truncate font-mono text-[length:calc(var(--pref-fs)*0.82)]', on ? 'text-foreground' : 'text-muted-foreground')} title={c.name}>{c.name}</span>
                              <span className="min-w-0 flex-1 truncate text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground" title={c.comment ?? undefined}>
                                {c.comment ?? <span className="opacity-40">—</span>}
                              </span>
                              <span className="w-[22%] shrink-0 truncate font-mono text-[length:calc(var(--pref-fs)*0.74)] text-muted-foreground/70" title={c.fullType ?? c.dataType}>{c.fullType ?? c.dataType}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 右：关联 + 筛选 */}
            <div className="flex min-h-[320px] flex-col gap-3">
              {/* JOIN 配置 */}
              <div className={cn(panelCls, 'p-3')}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex h-5 w-5 items-center justify-center rounded bg-cyan-500/10 text-cyan-600"><Icon name="link" className="h-3 w-3" strokeWidth={2} /></span>
                  <span className="text-[length:calc(var(--pref-fs)*0.9)] font-semibold">表关联（JOIN）</span>
                  <span className="text-[length:calc(var(--pref-fs)*0.8)] text-muted-foreground">按外键自动推断，可手动调整</span>
                </div>
                <div className="space-y-1.5">
                  {joins.length === 0 && <div className="rounded border border-dashed border-border px-3 py-3 text-center text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">加入第二张表时自动生成关联</div>}
                  {joins.map((j) => (
                    <div key={j.id} className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-1.5 text-[length:calc(var(--pref-fs)*0.82)]">
                      <Select value={j.type} onValueChange={(v) => setJoins((prev) => prev.map((x) => x.id === j.id ? { ...x, type: v as Join['type'] } : x))}>
                        <SelectTrigger className="h-6 w-[76px] text-[11px]"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="INNER">INNER</SelectItem><SelectItem value="LEFT">LEFT</SelectItem></SelectContent>
                      </Select>
                      <Select value={j.fromTable} onValueChange={(v) => setJoins((prev) => prev.map((x) => x.id === j.id ? { ...x, fromTable: v } : x))}>
                        <SelectTrigger className="h-6 w-[100px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.map((t) => <SelectItem key={t.name} value={t.name}>{t.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <Select value={j.fromCol} onValueChange={(v) => setJoins((prev) => prev.map((x) => x.id === j.id ? { ...x, fromCol: v } : x))}>
                        <SelectTrigger className="h-6 w-[92px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.find((t) => t.name === j.fromTable)?.columns.map((c) => <SelectItem key={c.name} value={c.name}>{c.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <span className="text-muted-foreground">=</span>
                      <Select value={j.toTable} onValueChange={(v) => setJoins((prev) => prev.map((x) => x.id === j.id ? { ...x, toTable: v } : x))}>
                        <SelectTrigger className="h-6 w-[100px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.map((t) => <SelectItem key={t.name} value={t.name}>{t.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <Select value={j.toCol} onValueChange={(v) => setJoins((prev) => prev.map((x) => x.id === j.id ? { ...x, toCol: v } : x))}>
                        <SelectTrigger className="h-6 w-[92px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.find((t) => t.name === j.toTable)?.columns.map((c) => <SelectItem key={c.name} value={c.name}>{c.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <button onClick={() => setJoins((prev) => prev.filter((x) => x.id !== j.id))} className="shrink-0 text-muted-foreground hover:text-destructive" title="删除关联"><Icon name="close" className="h-3 w-3" /></button>
                    </div>
                  ))}
                  {tables.length > 1 && (
                    <Button variant="ghost" size="sm" className="h-6 gap-1 text-[11px] text-primary" onClick={() => setJoins((prev) => [...prev, { id: nextId(), fromTable: tables[0].name, fromCol: tables[0].columns[0]?.name ?? '', toTable: tables[1].name, toCol: tables[1].columns[0]?.name ?? '', type: 'INNER' }])}>
                      <Icon name="plus" className="h-3 w-3" /> 手动添加关联
                    </Button>
                  )}
                </div>
              </div>

              {/* WHERE 筛选 */}
              <div className={cn(panelCls, 'flex min-h-0 flex-1 flex-col p-3')}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="flex h-5 w-5 items-center justify-center rounded bg-amber-500/10 text-amber-600"><Icon name="filter" className="h-3 w-3" strokeWidth={2} /></span>
                  <span className="text-[length:calc(var(--pref-fs)*0.9)] font-semibold">筛选条件（WHERE）</span>
                  <div className="min-w-0 flex-1" />
                  <Button variant="ghost" size="sm" className="h-6 gap-1 text-[11px] text-primary" onClick={() => setFilters((prev) => [...prev, { id: nextId(), table: tables[0]?.name ?? '', col: tables[0]?.columns[0]?.name ?? '', op: '=', value: '', logic: 'AND' }])} disabled={tables.length === 0}>
                    <Icon name="plus" className="h-3 w-3" /> 添加条件
                  </Button>
                </div>
                <div className="min-h-0 flex-1 space-y-1.5 overflow-auto">
                  {filters.length === 0 && <div className="rounded border border-dashed border-border px-3 py-3 text-center text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">无筛选条件（返回全部行）</div>}
                  {filters.map((f, i) => (
                    <div key={f.id} className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-1.5">
                      {i > 0 && (
                        <Select value={f.logic} onValueChange={(v) => setFilters((prev) => prev.map((x) => x.id === f.id ? { ...x, logic: v as Filter['logic'] } : x))}>
                          <SelectTrigger className="h-6 w-[60px] text-[11px]"><SelectValue /></SelectTrigger>
                          <SelectContent><SelectItem value="AND">AND</SelectItem><SelectItem value="OR">OR</SelectItem></SelectContent>
                        </Select>
                      )}
                      <Select value={f.table} onValueChange={(v) => setFilters((prev) => prev.map((x) => x.id === f.id ? { ...x, table: v, col: tables.find((t) => t.name === v)?.columns[0]?.name ?? '' } : x))}>
                        <SelectTrigger className="h-6 w-[92px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.map((t) => <SelectItem key={t.name} value={t.name}>{t.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <Select value={f.col} onValueChange={(v) => setFilters((prev) => prev.map((x) => x.id === f.id ? { ...x, col: v } : x))}>
                        <SelectTrigger className="h-6 w-[100px] text-[11px] font-mono"><SelectValue /></SelectTrigger>
                        <SelectContent>{tables.find((t) => t.name === f.table)?.columns.map((c) => <SelectItem key={c.name} value={c.name}>{c.name}</SelectItem>)}</SelectContent>
                      </Select>
                      <Select value={f.op} onValueChange={(v) => setFilters((prev) => prev.map((x) => x.id === f.id ? { ...x, op: v } : x))}>
                        <SelectTrigger className="h-6 w-[84px] text-[11px]"><SelectValue /></SelectTrigger>
                        <SelectContent>{OPS.map((op) => <SelectItem key={op} value={op}>{op}</SelectItem>)}</SelectContent>
                      </Select>
                      {(f.op !== 'IS NULL' && f.op !== 'IS NOT NULL') && (
                        <Input value={f.value} onChange={(e) => setFilters((prev) => prev.map((x) => x.id === f.id ? { ...x, value: e.target.value } : x))} className="h-6 min-w-0 flex-1 text-[11px]" placeholder={f.op === 'IN' ? '1,2,3' : '值'} />
                      )}
                      <button onClick={() => setFilters((prev) => prev.filter((x) => x.id !== f.id))} className="shrink-0 text-muted-foreground hover:text-destructive" title="删除条件"><Icon name="close" className="h-3 w-3" /></button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* SQL 预览 */}
          <div className={cn(panelCls, 'overflow-hidden')}>
            <button className="flex w-full items-center gap-2 bg-muted/50 px-3 py-2 text-left" onClick={() => setShowSql((v) => !v)}>
              <Icon name="chevronRight" className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', showSql && 'rotate-90')} />
              <Icon name="code" className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="text-[length:calc(var(--pref-fs)*0.9)] font-semibold">SQL 预览</span>
              <span className="text-[length:calc(var(--pref-fs)*0.8)] text-muted-foreground">生成后可到查询页继续编辑</span>
            </button>
            {showSql && (
              <pre className="max-h-52 overflow-auto border-t border-border bg-background px-3 py-2 font-mono text-[length:calc(var(--pref-fs)*0.85)] leading-relaxed text-foreground">{sql}</pre>
            )}
          </div>

          {error && <div className="rounded border border-destructive/20 bg-destructive/10 p-2 text-[length:calc(var(--pref-fs)*0.9)] text-destructive">{error}</div>}
        </div>

        {/* 底部 */}
        <DialogFooter className="shrink-0 border-t border-border bg-muted/30 px-5 py-3">
          <span className="mr-auto text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
            {tables.length} 张表 · {outs.length} 个字段 · {joins.length} 个关联 · {filters.length} 个条件
          </span>
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => onOpenChange(false)} disabled={creating}>取消</Button>
          <Button size="sm" className="h-8 bg-gradient-to-r from-violet-500 to-purple-600 px-4 text-xs shadow-sm" onClick={() => void create()} disabled={creating || tables.length === 0 || outs.length === 0}>
            {creating ? '创建中…' : kind === 'mview' ? '创建物化视图' : '创建视图'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
