import { useEffect, useMemo, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { DbSchemaPicker } from '@renderer/components/common/DbSchemaPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card';
import { Popover, PopoverTrigger, PopoverContent } from '@renderer/components/ui/popover';
import { api } from '@renderer/api';
import type { DataDiffResult, DataDiffItem, DbObjectMeta } from '@shared/types';
import { InlineError, Empty } from '@renderer/components/common/States';
import { Icon } from '@renderer/components/common/icons';

/**
 * 可搜索的表选择下拉：按当前连接/库/模式加载表列表，输入表名或注释实时过滤，点选即填入。
 * 独立成组件，左右两侧各持一份 open/query/tables 状态，互不干扰。
 */
function TableSelect({
  connId,
  db,
  schema,
  value,
  onChange,
}: {
  connId: string;
  db: string;
  schema: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [tables, setTables] = useState<DbObjectMeta[]>([]);
  const [loading, setLoading] = useState(false);

  /* 打开浮层、或连接/库/模式变化时加载表列表 */
  useEffect(() => {
    if (!open || !connId) return;
    let cancelled = false;
    setLoading(true);
    api.listObjectsMeta(connId, 'table', schema || 'public', db || undefined)
      .then((list) => { if (!cancelled) setTables(list ?? []); })
      .catch(() => { if (!cancelled) setTables([]); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, connId, db, schema]);

  /* 按表名或注释模糊过滤 */
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) => t.name.toLowerCase().includes(q) || (t.comment ?? '').toLowerCase().includes(q));
  }, [tables, query]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input bg-background px-2.5 text-left text-xs outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon name={value ? 'table' : 'search'} className="h-3.5 w-3.5 shrink-0 text-muted-foreground"  />
          <span className={`min-w-0 flex-1 truncate ${value ? 'font-mono text-foreground' : 'text-muted-foreground'}`}>
            {value || '选择要对比的表'}
          </span>
          <Icon name="chevronDown" className="h-3.5 w-3.5 shrink-0 opacity-60"  />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[360px] p-0">
        {/* 搜索框 */}
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Icon name="search" className="h-3.5 w-3.5 shrink-0 text-muted-foreground"  />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={connId ? '按表名或注释搜索…' : '请先选择连接'}
            disabled={!connId}
            spellCheck={false}
            className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
          />
          {query && (
            <button type="button" onClick={() => setQuery('')} className="text-muted-foreground hover:text-foreground" title="清空">
              <Icon name="close" className="h-3 w-3"  />
            </button>
          )}
        </div>
        {/* 表列表 */}
        <div className="max-h-64 overflow-auto p-1">
          {filtered.length === 0 && (
            <div className="px-2 py-6 text-center text-xs text-muted-foreground">
              {loading ? '加载中…' : !connId ? '请先选择连接' : tables.length === 0 ? '该库/模式下无表' : '无匹配的表'}
            </div>
          )}
          {filtered.map((t) => (
            <button
              key={t.name}
              type="button"
              onClick={() => { onChange(t.name); setQuery(''); setOpen(false); }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/60 ${value === t.name ? 'bg-accent/40' : ''}`}
            >
              <Icon name="table" className="h-3.5 w-3.5 shrink-0 text-primary/70" strokeWidth={1.9}  />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-xs text-foreground">{t.name}</span>
                {t.comment && <span className="block truncate text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">{t.comment}</span>}
              </span>
              {value === t.name && <Icon name="check" className="h-3.5 w-3.5 shrink-0 text-accent"  />}
            </button>
          ))}
        </div>
        {/* 底栏 */}
        <div className="border-t border-border px-2.5 py-1.5 text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">
          共 {filtered.length} 张可选 · 表名与注释均支持模糊搜索
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * 表数据对比（Data Diff）：选左右两侧连接/库/表，按主键比对行差异，生成同步 SQL。
 * 布局参考 SchemaDiffScreen：左配置 / 右结果。
 */
export function DataDiffScreen() {
  const [leftId, setLeftId] = useState('');
  const [leftDb, setLeftDb] = useState('');
  const [leftSchema, setLeftSchema] = useState('public');
  const [leftTable, setLeftTable] = useState('');
  const [rightId, setRightId] = useState('');
  const [rightDb, setRightDb] = useState('');
  const [rightSchema, setRightSchema] = useState('public');
  const [rightTable, setRightTable] = useState('');
  const [pkCols, setPkCols] = useState('');
  const [maxRows, setMaxRows] = useState('10000');
  const [result, setResult] = useState<DataDiffResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'insert' | 'update' | 'delete'>('all');
  const [showSql, setShowSql] = useState(false);
  const [copied, setCopied] = useState(false);

  const run = async () => {
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const r = await api.runDataDiff({
        left: { connId: leftId, schema: leftSchema || 'public', table: leftTable, db: leftDb || undefined },
        right: { connId: rightId, schema: rightSchema || 'public', table: rightTable, db: rightDb || undefined },
        pkCols: pkCols.split(',').map((s) => s.trim()).filter(Boolean),
        maxRows: Number(maxRows) || 10000,
      });
      setResult(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const filtered = useMemo(() => {
    if (!result) return [];
    if (filter === 'all') return result.items;
    return result.items.filter((x) => x.change.kind === filter);
  }, [result, filter]);

  const copySql = async () => {
    if (!result) return;
    try {
      await api.clipboardWrite(result.syncSql.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* 忽略 */ }
  };

  const badge = (kind: DataDiffItem['change']['kind']) => {
    const map = {
      insert: { label: '新增', cls: 'bg-success/15 text-success' },
      update: { label: '修改', cls: 'bg-warning/15 text-warning' },
      delete: { label: '删除', cls: 'bg-destructive/15 text-destructive' },
    } as const;
    const m = map[kind];
    return <Badge variant="secondary" className={`${m.cls} border-0`}>{m.label}</Badge>;
  };

  /** 左/右表卡片配色：基准=主题蓝，被同步=琥珀色，全部走令牌（不依赖被覆盖的 blue 色阶） */
  const sideTone = (tone: 'base' | 'sync') =>
    tone === 'base'
      ? { line: 'from-accent to-accent2', chip: 'bg-gradient-to-br from-accent to-accent2', badge: 'bg-accent/10 text-accent', dot: 'bg-accent' }
      : { line: 'from-warning to-warning/50', chip: 'bg-gradient-to-br from-warning to-warning/70', badge: 'bg-warning/10 text-warning', dot: 'bg-warning' };

  /** 空状态里的迷你表卡片（纯示意，不可交互） */
  const sidePreview = (label: string, role: string, tone: 'base' | 'sync') => {
    const t = sideTone(tone);
    return (
      <div className="flex w-28 flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-sm">
        <span className={`flex h-8 w-8 items-center justify-center rounded-lg text-primary-foreground shadow-sm ${t.chip}`}>
          <Icon name="table" className="h-4 w-4"  />
        </span>
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-semibold text-foreground">{label}</span>
          <span className={`text-2xs ${tone === 'base' ? 'text-accent' : 'text-warning'}`}>{role}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="h-1 w-full rounded-full bg-muted" />
          <span className="h-1 w-4/5 rounded-full bg-muted" />
          <span className="h-1 w-3/5 rounded-full bg-muted" />
        </div>
      </div>
    );
  };

  const side = (
    title: string,
    badgeText: string,
    tone: 'base' | 'sync',
    connId: string,
    setConn: (v: string) => void,
    db: string,
    setDb: (v: string) => void,
    schema: string,
    setSchema: (v: string) => void,
    table: string,
    setTable: (v: string) => void,
  ) => {
    const t = sideTone(tone);
    /* 切换连接/库/模式后旧表名不再属于当前库，清空以免对比错表 */
    const pickConn = (v: string) => { setConn(v); setTable(''); };
    const pickDb = (v: string) => { setDb(v); setTable(''); };
    const pickSchema = (v: string) => { setSchema(v); setTable(''); };
    return (
      <Card className="relative overflow-hidden shadow-sm">
        <span className={`absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r ${t.line}`} />
        <CardHeader className="pb-2.5 pt-3">
          <CardTitle className="flex items-center gap-2 text-md">
            <span className={`flex h-7 w-7 items-center justify-center rounded-lg text-primary-foreground shadow-sm ${t.chip}`}>
              <Icon name="table" className="h-4 w-4"  />
            </span>
            <span className="font-semibold">{title}</span>
            <Badge variant="secondary" className={`border-0 text-2xs font-normal ${t.badge}`}>{badgeText}</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2.5">
          <label className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-2xs text-muted-foreground">连接</span>
            <ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={pickConn} placeholder="选择连接…" />
          </label>
          <label className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-2xs text-muted-foreground">库/模式</span>
            <DbSchemaPicker connId={connId} db={db} schema={schema} onDbChange={pickDb} onSchemaChange={pickSchema} compact />
          </label>
          <label className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-2xs text-muted-foreground">表名</span>
            <TableSelect connId={connId} db={db} schema={schema} value={table} onChange={setTable} />
          </label>
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="数据对比"
        subtitle="以左表为基准，按主键比对右表行差异，生成把右表同步成左表的 SQL"
        actions={result && (
          <span className="flex items-center gap-2 text-2xs">
            <span className="text-success">+{result.counts.insert}</span>
            <span className="text-warning">~{result.counts.update}</span>
            <span className="text-destructive">-{result.counts.delete}</span>
          </span>
        )}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto p-4 xl:grid-cols-[minmax(320px,352px)_1fr] xl:overflow-hidden">
        {/* 左栏：配置 */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto xl:pr-1">
          {side('左表（基准）', '基准', 'base', leftId, setLeftId, leftDb, setLeftDb, leftSchema, setLeftSchema, leftTable, setLeftTable)}
          {/* 对比方向：左右两侧之间的双向连接带 */}
          <div className="flex items-center justify-center gap-2 py-0.5">
            <span className="h-px flex-1 bg-gradient-to-r from-transparent to-border" />
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2.5 py-1 text-2xs text-muted-foreground">
              <Icon name="transfer" className="h-3.5 w-3.5 text-accent"  />
              右 → 左
            </span>
            <span className="h-px flex-1 bg-gradient-to-l from-transparent to-border" />
          </div>
          {side('右表（被同步）', '被同步', 'sync', rightId, setRightId, rightDb, setRightDb, rightSchema, setRightSchema, rightTable, setRightTable)}
          <Card className="relative overflow-hidden shadow-sm">
            <span className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-muted-foreground/40 to-transparent" />
            <CardHeader className="pb-2.5 pt-3">
              <CardTitle className="flex items-center gap-2 text-md">
                <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <Icon name="settings" className="h-4 w-4"  />
                </span>
                <span className="font-semibold">对比选项</span>
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2.5">
              <label className="flex items-center gap-2">
                <span className="w-16 shrink-0 text-2xs text-muted-foreground">主键列</span>
                <Input value={pkCols} onChange={(e) => setPkCols(e.target.value)} placeholder="留空自动推断" className="h-8 flex-1 text-xs" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-16 shrink-0 text-2xs text-muted-foreground">最大行数</span>
                <Input value={maxRows} onChange={(e) => setMaxRows(e.target.value)} placeholder="10000" className="h-8 flex-1 text-xs" />
              </label>
            </CardContent>
          </Card>
          {error && <InlineError text={error} tone="prod" />}
          <Button onClick={() => void run()} disabled={running || !leftId || !rightId || !leftTable || !rightTable} className="mt-0.5 h-10 w-full gap-2 bg-gradient-to-r from-accent to-accent2 text-xs shadow-sm hover:from-accent2 hover:to-accent">
            <Icon name={running ? 'refresh' : 'bolt'} className={`h-3.5 w-3.5 ${running ? 'animate-spin' : ''}`}  />
            {running ? '对比中…' : '开始对比'}
          </Button>
        </div>

        {/* 右栏：结果 */}
        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {!result ? (
            <div className="flex h-full flex-col items-center justify-center gap-7 p-6">
              {/* 双表对比示意：左（基准）⇄ 右（被同步） */}
              <div className="flex items-center gap-4">
                {sidePreview('左表', '基准', 'base')}
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card text-accent shadow-sm">
                  <Icon name="transfer" className="h-5 w-5"  />
                </div>
                {sidePreview('右表', '被同步', 'sync')}
              </div>
              <div className="flex max-w-[440px] flex-col items-center gap-2 text-center">
                <span className="text-md font-semibold text-foreground">配置两侧数据表，开始比对</span>
                <span className="text-xs leading-relaxed text-muted-foreground">
                  以左表为基准，按主键逐行比对右表差异，并生成把右表同步成左表的 SQL
                </span>
              </div>
              <div className="flex items-center gap-2">
                {[
                  { n: '1', t: '选左表', on: 'text-accent border-accent/40 bg-accent/5' },
                  { n: '2', t: '选右表', on: 'text-warning border-warning/40 bg-warning/5' },
                  { n: '3', t: '看差异', on: 'text-muted-foreground border-border bg-muted/40' },
                ].map((s, i) => (
                  <div key={s.n} className="flex items-center gap-2">
                    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs ${s.on}`}>
                      <span className="flex h-4 w-4 items-center justify-center rounded-full bg-card font-mono text-[10px] font-semibold shadow-sm">{s.n}</span>
                      {s.t}
                    </span>
                    {i < 2 && <Icon name="chevronRight" className="h-3 w-3 text-muted-foreground/50"  />}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <>
              {/* 概览统计卡：四类差异 + 相同行，点击筛选 */}
              <div className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-5">
                {([
                  { k: 'all', label: '差异总数', n: result.items.length, cls: 'text-foreground' },
                  { k: 'insert', label: '新增', n: result.counts.insert, cls: 'text-success' },
                  { k: 'update', label: '修改', n: result.counts.update, cls: 'text-warning' },
                  { k: 'delete', label: '删除', n: result.counts.delete, cls: 'text-destructive' },
                  { k: 'same', label: '相同', n: result.counts.same, cls: 'text-muted-foreground' },
                ] as const).map((s) => (
                  <button
                    key={s.k}
                    onClick={() => { if (s.k !== 'same') setFilter(s.k); }}
                    className={`flex flex-col gap-0.5 rounded-lg border bg-card px-3 py-2 text-left shadow-sm transition-all ${s.k === 'same' ? 'cursor-default' : 'hover:-translate-y-px hover:shadow-md'} ${s.k !== 'same' && filter === s.k ? 'border-accent/50 ring-1 ring-accent/20' : 'border-border'}`}
                  >
                    <span className="text-2xs text-muted-foreground">{s.label}</span>
                    <span className={`text-md font-semibold tabular-nums ${s.cls}`}>{s.n}</span>
                  </button>
                ))}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5">
                <Icon name="key" className="h-3.5 w-3.5 shrink-0 text-muted-foreground"  />
                <span className="text-2xs text-muted-foreground">对比主键</span>
                <span className="font-mono text-2xs text-foreground">{result.pkCols.join(', ') || '（自动推断）'}</span>
                {(result.left.truncated || result.right.truncated) && (
                  <span className="inline-flex items-center gap-1 text-2xs text-warning"><Icon name="warning" className="h-3 w-3"  /> 部分表超过 {maxRows} 行被截断，结果不完整</span>
                )}
                <span className="flex-1" />
                <Button variant="outline" size="sm" className="h-7 gap-1.5" onClick={() => setShowSql((v) => !v)}>
                  <Icon name="code" className="h-3.5 w-3.5"  />
                  {showSql ? '隐藏 SQL' : '查看同步 SQL'}
                </Button>
              </div>

              {showSql ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm">
                  <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-gradient-to-b from-muted/60 to-transparent px-3">
                    <span className="flex h-6 w-6 items-center justify-center rounded-md bg-accent/10 text-accent"><Icon name="code" className="h-3.5 w-3.5"  /></span>
                    <span className="text-xs font-semibold">同步 SQL</span>
                    <Badge variant="secondary" className="border-0 text-2xs font-normal">{result.syncSql.length} 条</Badge>
                    <span className="text-2xs text-muted-foreground">把右表改成左表</span>
                    <span className="flex-1" />
                    <Button variant="outline" size="sm" className="h-7 gap-1.5 text-2xs" onClick={() => void copySql()}>
                      <Icon name={copied ? 'check' : 'copy'} className="h-3.5 w-3.5"  />
                      {copied ? '已复制' : '复制全部'}
                    </Button>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-2xs leading-5">
                    {result.syncSql.length ? result.syncSql.join('\n') : '-- 无差异，无需同步'}
                  </pre>
                </div>
              ) : filtered.length === 0 ? (
                <Empty text="没有匹配的差异" />
              ) : (
                <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-card shadow-sm">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 z-10">
                      <tr className="border-b border-border bg-gradient-to-b from-muted to-muted/70 text-left text-muted-foreground backdrop-blur">
                        <th className="w-20 px-3 py-2 font-medium">类型</th>
                        <th className="w-40 px-3 py-2 font-medium">主键</th>
                        <th className="px-3 py-2 font-medium">差异内容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((x, i) => (
                        <tr key={i} className={`border-b border-border/50 transition-colors hover:bg-accent/[0.04] ${i % 2 === 1 ? 'bg-muted/20' : ''}`}>
                          <td className="px-3 py-1.5">{badge(x.change.kind)}</td>
                          <td className="px-3 py-1.5 font-mono text-muted-foreground">{x.pkLabel}</td>
                          <td className="px-3 py-1.5 font-mono">
                            {x.change.kind === 'update' ? (
                              <div className="flex flex-col gap-0.5">
                                {x.change.changed.map((c) => (
                                  <div key={c} className="break-all">
                                    <span className="text-muted-foreground">{c}: </span>
                                    <span className="text-destructive line-through">{String(x.change.kind === 'update' ? x.change.before[c] : '')}</span>
                                    <span className="mx-1 text-muted-foreground">→</span>
                                    <span className="text-success">{String(x.change.kind === 'update' ? x.change.after[c] : '')}</span>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <span className="break-all text-muted-foreground">{result.columns.filter((c) => !result.pkCols.includes(c)).map((c) => `${c}=${String((x.change as { row: Record<string, unknown> }).row?.[c] ?? '')}`).join(', ')}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
