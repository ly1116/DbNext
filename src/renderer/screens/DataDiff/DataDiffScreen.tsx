import { useMemo, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card';
import { api } from '@renderer/api';
import type { DataDiffResult, DataDiffItem } from '@shared/types';
import { InlineError, Empty } from '@renderer/components/common/States';
import { Icon } from '@renderer/components/common/icons';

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

  const side = (title: string, tone: string, connId: string, setConn: (v: string) => void, db: string, setDb: (v: string) => void, schema: string, setSchema: (v: string) => void, table: string, setTable: (v: string) => void) => (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-[13px]">
          <span className={`h-2 w-2 rounded-full ${tone}`} />{title}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <label className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[11px] text-muted-foreground">连接</span>
          <ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConn} placeholder="选择连接…" />
        </label>
        <label className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[11px] text-muted-foreground">库/模式</span>
          <Input value={db} onChange={(e) => setDb(e.target.value)} placeholder="MySQL=库名；PG=库名" className="h-8 flex-1 text-[12px]" />
        </label>
        <label className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[11px] text-muted-foreground">Schema</span>
          <Input value={schema} onChange={(e) => setSchema(e.target.value)} placeholder="public" className="h-8 flex-1 text-[12px]" />
        </label>
        <label className="flex items-center gap-2">
          <span className="w-10 shrink-0 text-[11px] text-muted-foreground">表名</span>
          <Input value={table} onChange={(e) => setTable(e.target.value)} placeholder="要对比的表" className="h-8 flex-1 text-[12px]" />
        </label>
      </CardContent>
    </Card>
  );

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="数据对比"
        subtitle="以左表为基准，按主键比对右表行差异，生成把右表同步成左表的 SQL"
        actions={result && (
          <span className="flex items-center gap-2 text-[11px]">
            <span className="text-success">+{result.counts.insert}</span>
            <span className="text-warning">~{result.counts.update}</span>
            <span className="text-destructive">-{result.counts.delete}</span>
          </span>
        )}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(300px,340px)_1fr] xl:overflow-hidden">
        {/* 左栏：配置 */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          {side('左表（基准）', 'bg-primary', leftId, setLeftId, leftDb, setLeftDb, leftSchema, setLeftSchema, leftTable, setLeftTable)}
          <div className="flex items-center gap-2 pl-1 text-[11px] text-muted-foreground">
            <Icon name="arrowRight" className="h-3.5 w-3.5 shrink-0 text-primary" />对比方向（右 → 左）
          </div>
          {side('右表（被同步）', 'bg-warning', rightId, setRightId, rightDb, setRightDb, rightSchema, setRightSchema, rightTable, setRightTable)}
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-[13px]">对比选项</CardTitle></CardHeader>
            <CardContent className="flex flex-col gap-2">
              <label className="flex items-center gap-2">
                <span className="w-16 shrink-0 text-[11px] text-muted-foreground">主键列</span>
                <Input value={pkCols} onChange={(e) => setPkCols(e.target.value)} placeholder="留空自动推断" className="h-8 flex-1 text-[12px]" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-16 shrink-0 text-[11px] text-muted-foreground">最大行数</span>
                <Input value={maxRows} onChange={(e) => setMaxRows(e.target.value)} placeholder="10000" className="h-8 flex-1 text-[12px]" />
              </label>
            </CardContent>
          </Card>
          {error && <InlineError text={error} tone="prod" />}
          <Button onClick={() => void run()} disabled={running || !leftId || !rightId || !leftTable || !rightTable} className="h-9 w-full text-[12px]">
            {running ? '对比中…' : '开始对比'}
          </Button>
        </div>

        {/* 右栏：结果 */}
        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {!result ? (
            <Empty text="配置左右两侧的表后点「开始对比」" />
          ) : (
            <>
              {/* 统计条 */}
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {(['all', 'insert', 'update', 'delete'] as const).map((f) => (
                  <Button key={f} variant={filter === f ? 'default' : 'outline'} size="sm" className="h-7" onClick={() => setFilter(f)}>
                    {f === 'all' ? '全部' : f === 'insert' ? '新增' : f === 'update' ? '修改' : '删除'}
                    {' '}
                    {f === 'all' ? result.items.length : result.counts[f]}
                  </Button>
                ))}
                <span className="text-[11px] text-muted-foreground">
                  相同 {result.counts.same} 行 · 主键 {result.pkCols.join(', ')}
                </span>
                {(result.left.truncated || result.right.truncated) && (
                  <span className="text-[11px] text-warning">⚠ 部分表超过 {maxRows} 行被截断，结果不完整</span>
                )}
                <span className="flex-1" />
                <Button variant="outline" size="sm" className="h-7" onClick={() => setShowSql((v) => !v)}>{showSql ? '隐藏 SQL' : '查看同步 SQL'}</Button>
              </div>

              {showSql ? (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
                  <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
                    <span className="text-[12px] font-semibold">同步 SQL（把右表改成左表）</span>
                    <span className="text-[11px] text-muted-foreground">{result.syncSql.length} 条</span>
                    <span className="flex-1" />
                    <Button variant="link" size="sm" className="h-auto p-0 text-[12px]" onClick={() => void copySql()}>{copied ? '已复制' : '复制全部'}</Button>
                  </div>
                  <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-[11px] leading-5">
                    {result.syncSql.length ? result.syncSql.join('\n') : '-- 无差异，无需同步'}
                  </pre>
                </div>
              ) : filtered.length === 0 ? (
                <Empty text="没有匹配的差异" />
              ) : (
                <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border">
                  <table className="w-full border-collapse text-[12px]">
                    <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
                      <tr className="border-b border-border text-left text-muted-foreground">
                        <th className="px-2 py-1.5 font-medium">类型</th>
                        <th className="px-2 py-1.5 font-medium">主键</th>
                        <th className="px-2 py-1.5 font-medium">差异内容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((x, i) => (
                        <tr key={i} className="border-b border-border/50 hover:bg-secondary/40">
                          <td className="px-2 py-1.5">{badge(x.change.kind)}</td>
                          <td className="px-2 py-1.5 font-mono text-muted-foreground">{x.pkLabel}</td>
                          <td className="px-2 py-1.5 font-mono">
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
