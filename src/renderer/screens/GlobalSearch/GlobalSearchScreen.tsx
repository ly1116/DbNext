import { useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card';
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

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="全局搜索"
        subtitle="按值搜索连接下所有表的文本列 · 点击命中跳转到表数据"
        actions={result && <span className="text-[11px] text-muted-foreground">扫描 {result.tablesScanned} 表 / {result.columnsScanned} 列 · 命中 {result.hits.length} 处</span>}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(280px,320px)_1fr] xl:overflow-hidden">
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-[13px]">搜索条件</CardTitle></CardHeader>
            <CardContent className="flex flex-col gap-2">
              <label className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11px] text-muted-foreground">连接</span>
                <ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11px] text-muted-foreground">关键词</span>
                <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void run(); }} placeholder="要搜索的值…" className="h-8 flex-1 text-[12px]" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11px] text-muted-foreground">库</span>
                <Input value={db} onChange={(e) => setDb(e.target.value)} placeholder="留空=默认库" className="h-8 flex-1 text-[12px]" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11px] text-muted-foreground">Schema</span>
                <Input value={schema} onChange={(e) => setSchema(e.target.value)} placeholder="public" className="h-8 flex-1 text-[12px]" />
              </label>
              <label className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11px] text-muted-foreground">最多表数</span>
                <Input value={maxTables} onChange={(e) => setMaxTables(e.target.value)} placeholder="100" className="h-8 flex-1 text-[12px]" />
              </label>
            </CardContent>
          </Card>
          {error && <InlineError text={error} tone="prod" />}
          <Button onClick={() => void run()} disabled={running || !connId || !keyword.trim()} className="h-9 w-full text-[12px]">
            {running ? '搜索中…' : '开始搜索'}
          </Button>
          <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
            只扫描字符/文本类型列（varchar/text/clob 等），每列最多返回 10 条样例。表数多时可缩小范围以加快搜索。
          </p>
        </div>

        <div className="flex min-h-0 flex-col overflow-hidden">
          {running ? (
            <Loading text="正在扫描表与列…" />
          ) : !result ? (
            <Empty text="输入关键词开始搜索" />
          ) : result.hits.length === 0 ? (
            <Empty text={`没有找到包含「${result.keyword}」的数据`} />
          ) : (
            <>
              {result.truncated && <div className="mb-2 shrink-0 text-[11px] text-warning">⚠ 表数超过上限，结果可能不完整</div>}
              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-[12px]">
                  <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="px-2 py-1.5 font-medium">表</th>
                      <th className="px-2 py-1.5 font-medium">列</th>
                      <th className="px-2 py-1.5 font-medium">命中</th>
                      <th className="px-2 py-1.5 font-medium">样例值</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.hits.map((h) => (
                      <tr key={`${h.table}.${h.column}`} className="border-b border-border/50 hover:bg-secondary/40">
                        <td className="px-2 py-1.5">
                          <button className="text-primary hover:underline" onClick={() => jumpToTable(h.table, h.schema)} title="打开该表数据">
                            {h.schema}.{h.table}
                          </button>
                        </td>
                        <td className="px-2 py-1.5 font-mono text-muted-foreground">{h.column}</td>
                        <td className="px-2 py-1.5 tabular-nums">{h.count}</td>
                        <td className="max-w-[420px] truncate px-2 py-1.5 font-mono text-muted-foreground" title={h.samples.join('\n')}>{h.samples.slice(0, 3).join(' | ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
