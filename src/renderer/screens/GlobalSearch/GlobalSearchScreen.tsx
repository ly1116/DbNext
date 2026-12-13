import { useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { DbSchemaPicker } from '@renderer/components/common/DbSchemaPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { StatCard } from '@renderer/components/ui/stat-card';
import { SectionCard } from '@renderer/components/ui/section-card';
import { api } from '@renderer/api';
import type { GlobalSearchResult } from '@shared/types';
import { Empty, InlineError, Loading } from '@renderer/components/common/States';
import { useAppStore } from '@renderer/store/appStore';

/** 全局跨表按值搜索：输入关键词，扫描连接下所有表的文本列，点击命中跳到表数据页 */
export function GlobalSearchScreen() {
  const [connId, setConnId] = useState('');
  const [keyword, setKeyword] = useState('');
  const [schema, setSchema] = useState('public');
  const [db, setDb] = useState('');
  const [maxTables, setMaxTables] = useState('100');
  const [result, setResult] = useState<GlobalSearchResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openDbTab = useAppStore((s) => s.openDbTab);
  const closeOverlay = useAppStore((s) => s.closeOverlay);

  const run = async () => {
    if (!connId || !keyword.trim()) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const r = await api.globalSearch({ connId, keyword: keyword.trim(), schema: schema || undefined, db: db || undefined, maxTables: Number(maxTables) || 100 });
      setResult(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const jumpToTable = (table: string, s: string) => {
    openDbTab({
      id: `t:${connId}:${db ?? ''}:${s}:${table}`,
      connId,
      type: 'table',
      db: s,
      pgDb: db || undefined,
      table,
      title: table,
    });
    closeOverlay();
  };

  const hitTables = result ? new Set(result.hits.map((h) => `${h.schema}.${h.table}`)).size : 0;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="全局搜索"
        subtitle="按值搜索连接下所有表的文本列 · 点击命中跳转到表数据"
        actions={result && <span className="text-2xs text-muted-foreground">扫描 {result.tablesScanned} 表 / {result.columnsScanned} 列 · 命中 {result.hits.length} 处</span>}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(280px,320px)_1fr] xl:overflow-hidden">
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          <SectionCard title="搜索条件" subtitle="缩小范围可加快扫描速度" bodyClassName="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label className="text-2xs text-muted-foreground">数据库连接</label>
              <ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-2xs text-muted-foreground">搜索值</label>
              <div className="relative">
                <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void run(); }} placeholder="输入要查找的值…" className="h-9 pl-8 text-xs" />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-2xs text-muted-foreground">库 / Schema</label>
              <DbSchemaPicker connId={connId} db={db} schema={schema} onDbChange={setDb} onSchemaChange={setSchema} compact />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-2xs text-muted-foreground">最多扫描表数</label>
              <Input value={maxTables} onChange={(e) => setMaxTables(e.target.value)} placeholder="100" className="h-9 text-xs" />
            </div>
            <Button onClick={() => void run()} disabled={running || !connId || !keyword.trim()} className="h-9 w-full text-xs">
              <Icon name="search" className="h-3.5 w-3.5" />{running ? '搜索中…' : '开始搜索'}
            </Button>
          </SectionCard>
          {error && <InlineError text={error} tone="prod" />}
          <p className="flex items-start gap-1.5 px-1 text-2xs leading-relaxed text-muted-foreground">
            <Icon name="info" className="mt-px h-3.5 w-3.5 shrink-0" />
            <span>只扫描字符/文本类型列（varchar/text/clob 等），每列最多返回 10 条样例。表数多时可缩小范围以加快搜索。</span>
          </p>
        </div>

        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {running ? (
            <Loading text="正在扫描表与列…" />
          ) : !result ? (
            <Empty text="输入关键词开始搜索">
              <span className="text-2xs text-muted-foreground">结果将按表与列分组展示，点击表名可直接打开数据</span>
            </Empty>
          ) : (
            <>
              <div className="flex shrink-0 gap-2">
                <StatCard label="扫描表" value={result.tablesScanned} icon={<Icon name="table" className="h-4 w-4" />} />
                <StatCard label="扫描列" value={result.columnsScanned} icon={<Icon name="list" className="h-4 w-4" />} />
                <StatCard label="命中表" value={hitTables} icon={<Icon name="database" className="h-4 w-4" />} tone="info" />
                <StatCard label="命中处" value={result.hits.length} icon={<Icon name="checkCircle" className="h-4 w-4" />} tone={result.hits.length > 0 ? 'success' : 'default'} />
              </div>
              {result.truncated && (
                <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                  <Icon name="warning" className="h-3.5 w-3.5 shrink-0" />表数超过上限，结果可能不完整（可调大「最多扫描表数」）
                </div>
              )}
              {result.hits.length === 0 ? (
                <Empty text={`没有找到包含「${result.keyword}」的数据`} />
              ) : (
                <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
                      <tr className="border-b border-border text-left text-muted-foreground">
                        <th className="px-3 py-2 font-medium">表</th>
                        <th className="px-3 py-2 font-medium">列</th>
                        <th className="px-3 py-2 font-medium">命中</th>
                        <th className="px-3 py-2 font-medium">样例值</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.hits.map((h) => (
                        <tr key={`${h.table}.${h.column}`} className="border-b border-border/50 transition-colors hover:bg-secondary/50">
                          <td className="px-3 py-2">
                            <button className="inline-flex items-center gap-1 text-primary hover:underline" onClick={() => jumpToTable(h.table, h.schema)} title="打开该表数据">
                              <Icon name="table" className="h-3.5 w-3.5" />
                              {h.schema}.{h.table}
                            </button>
                          </td>
                          <td className="px-3 py-2 font-mono text-muted-foreground">{h.column}</td>
                          <td className="px-3 py-2"><Badge variant="secondary" className="border-0 bg-secondary tabular-nums">{h.count}</Badge></td>
                          <td className="max-w-[420px] truncate px-3 py-2 font-mono text-muted-foreground" title={h.samples.join('\n')}>{h.samples.slice(0, 3).join(' | ')}</td>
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
