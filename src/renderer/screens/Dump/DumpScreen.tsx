import { useEffect, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { DbSchemaPicker } from '@renderer/components/common/DbSchemaPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { SectionCard } from '@renderer/components/ui/section-card';
import { api } from '@renderer/api';
import type { DumpResult } from '@shared/types';
import { InlineError, Empty } from '@renderer/components/common/States';

/** 整库 SQL 转储（mysqldump 式）：配置 → 生成 SQL → 预览/下载 */
export function DumpScreen({ initialConnectionId }: { initialConnectionId?: string }) {
  const [connId, setConnId] = useState(initialConnectionId ?? '');
  const [db, setDb] = useState('');
  const [schema, setSchema] = useState('public');
  const [include, setInclude] = useState<'schema' | 'data' | 'both'>('both');
  const [dropIfExists, setDropIfExists] = useState(true);
  const [includeViews, setIncludeViews] = useState(true);
  const [batchSize, setBatchSize] = useState('1000');
  const [maxRows, setMaxRows] = useState('50000');
  const [tables, setTables] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<DumpResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!connId) return;
    setResult(null);
    void api.listObjects(connId, 'table', schema || 'public', db || undefined).then((t) => { setTables(t); setSelected(new Set()); }).catch(() => setTables([]));
  }, [connId, db, schema]);

  const run = async () => {
    if (!connId) return;
    setRunning(true);
    setError(null);
    setMsg(null);
    try {
      const r = await api.dumpDatabase({
        connId, db: db || undefined, schema: schema || undefined,
        tables: selected.size ? [...selected] : undefined,
        include, dropIfExists, includeViews, batchSize: Number(batchSize) || 1000, maxRowsPerTable: Number(maxRows) || 0,
      });
      setResult(r);
      setMsg(`已生成 ${r.tables} 张表 / ${r.rows.toLocaleString()} 行`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const download = async () => {
    if (!result) return;
    const p = await api.openDialog({ kind: 'save', title: '保存 SQL 转储', defaultPath: `dump_${new Date().toISOString().slice(0, 10)}.sql` });
    if (!p) return;
    try {
      await api.writeFile(p, result.sql);
      setMsg(`已保存到 ${p}`);
    } catch (e) {
      setError(`保存失败：${(e as Error).message}`);
    }
  };

  const toggle = (t: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(t)) next.delete(t); else next.add(t);
    return next;
  });

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader title="整库 SQL 转储" subtitle="mysqldump 式导出：表结构 + 数据 INSERT + 视图定义，可预览后保存为 .sql" />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(280px,320px)_1fr] xl:overflow-hidden">
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          <SectionCard title="转储配置">
            <div className="flex flex-col gap-2">
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-2xs text-muted-foreground">连接</span><ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" /></label>
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-2xs text-muted-foreground">库</span><DbSchemaPicker connId={connId} db={db} schema={schema} onDbChange={setDb} onSchemaChange={setSchema} compact /></label>
              <label className="flex items-center gap-2">
                <span className="w-12 shrink-0 text-2xs text-muted-foreground">内容</span>
                <select value={include} onChange={(e) => setInclude(e.target.value as typeof include)} className="h-8 flex-1 rounded border border-border bg-background px-2 text-xs">
                  <option value="both">结构 + 数据</option>
                  <option value="schema">仅结构</option>
                  <option value="data">仅数据</option>
                </select>
              </label>
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-2xs text-muted-foreground">批次</span><Input value={batchSize} onChange={(e) => setBatchSize(e.target.value)} placeholder="1000" className="h-8 flex-1 text-xs" /></label>
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-2xs text-muted-foreground">单表上限</span><Input value={maxRows} onChange={(e) => setMaxRows(e.target.value)} placeholder="50000，0=不限" className="h-8 flex-1 text-xs" /></label>
              <label className="flex items-center gap-2 text-2xs"><input type="checkbox" checked={dropIfExists} onChange={(e) => setDropIfExists(e.target.checked)} className="accent-primary" />DROP TABLE IF EXISTS</label>
              <label className="flex items-center gap-2 text-2xs"><input type="checkbox" checked={includeViews} onChange={(e) => setIncludeViews(e.target.checked)} className="accent-primary" />包含视图定义</label>
            </div>
          </SectionCard>

          <SectionCard
            title="选择表（留空=全部）"
            actions={<Button variant="link" size="sm" className="h-auto p-0 text-2xs" onClick={() => setSelected(selected.size === tables.length ? new Set() : new Set(tables))}>{selected.size === tables.length ? '取消全选' : '全选'}</Button>}
          >
            <div className="max-h-40 overflow-auto">
              {tables.length === 0 ? <div className="text-2xs text-muted-foreground">选择连接后加载表清单</div> : tables.map((t) => (
                <label key={t} className="flex items-center gap-2 py-0.5 text-2xs hover:text-foreground">
                  <input type="checkbox" checked={selected.has(t)} onChange={() => toggle(t)} className="accent-primary" />{t}
                </label>
              ))}
            </div>
          </SectionCard>

          {error && <InlineError text={error} tone="prod" />}
          {msg && <div className="text-xs text-success">{msg}</div>}
          <Button onClick={() => void run()} disabled={running || !connId} className="h-9 w-full text-xs">{running ? '生成中…' : '生成转储 SQL'}</Button>
          {result && <Button variant="outline" onClick={() => void download()} className="h-9 w-full text-xs">下载为 .sql 文件</Button>}
        </div>

        <div className="flex min-h-0 flex-col gap-2 overflow-hidden">
          {!result ? (
            <Empty text="配置后点「生成转储 SQL」，这里显示预览" />
          ) : (
            <>
              {result.warnings.length > 0 && (
                <div className="shrink-0 rounded-md border border-warning/40 bg-warning/10 p-2 text-2xs text-warning">
                  {result.warnings.slice(0, 5).map((w, i) => <div key={i} className="flex items-start gap-1.5"><Icon name="warning" className="mt-0.5 h-3 w-3 shrink-0" />{w}</div>)}
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-muted/20">
                <pre className="whitespace-pre-wrap break-all p-3 font-mono text-2xs leading-5">{result.sql}</pre>
              </div>
              <div className="shrink-0 text-2xs text-muted-foreground">
                {result.sql.length.toLocaleString()} 字符 · {result.tables} 张表 · {result.rows.toLocaleString()} 行 · 单表上限可配
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
