import { useEffect, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Button } from '@renderer/components/ui/button';
import { Badge } from '@renderer/components/ui/badge';
import { Icon } from '@renderer/components/common/icons';
import { StatCard } from '@renderer/components/ui/stat-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs';
import { api } from '@renderer/api';
import type { MonitorResult } from '@shared/types';
import { Empty, InlineError, Loading } from '@renderer/components/common/States';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/** 服务器监控：会话 / 锁 / 状态概览（各方言系统表） */
export function MonitorScreen({ initialConnectionId }: { initialConnectionId?: string }) {
  const [connId, setConnId] = useState(initialConnectionId ?? '');
  const [tab, setTab] = useState<'process' | 'lock' | 'status'>('process');
  const [results, setResults] = useState<Record<string, MonitorResult>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [identCol, setIdentCol] = useState('');

  useEffect(() => { if (connId) void api.monitorIdentColumn(connId).then(setIdentCol).catch(() => {}); }, [connId]);

  const load = async (kind: 'process' | 'lock' | 'status' = tab) => {
    if (!connId) return;
    setLoading(true);
    setError(null);
    try {
      const r = await api.monitorQuery(connId, kind);
      setResults((prev) => ({ ...prev, [kind]: r }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  // load 每次渲染重建，加入依赖会反复查询；此处只需在连接或标签变化时刷新
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (connId) void load(tab); }, [connId, tab]);

  const kill = async (ident: string) => {
    if (!ident || !/^\d/.test(ident)) return;
    if (!(await confirmDialog({ title: `终止会话 ${ident}？`, description: 'PG 仅取消当前查询；MySQL 终止当前语句。此操作影响该会话正在执行的工作。', okText: '终止', danger: true }))) return;
    try {
      const sql = await api.monitorKillSql(connId, ident);
      await api.runSql(connId, sql);
      setTimeout(() => void load(tab), 500);
    } catch (e) {
      setError(`终止失败：${(e as Error).message}`);
    }
  };

  const renderTable = (r: MonitorResult | undefined) => {
    if (!r) return <Loading text="加载中…" />;
    if (!r.rows.length) return <Empty text="当前没有数据" />;
    const cols = Object.keys(r.rows[0]);
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        <div className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground">
          <Badge variant="secondary" className="border-0 bg-secondary">{r.rows.length} 条</Badge>
          <span>耗时 {r.elapsedMs}ms</span>
          <span className="min-w-0 truncate font-mono">查询：{r.sql.slice(0, 120)}</span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
              <tr className="border-b border-border text-left text-muted-foreground">
                {cols.map((c) => <th key={c} className="whitespace-nowrap px-3 py-2 font-medium">{c}</th>)}
                {tab === 'process' && <th className="whitespace-nowrap px-3 py-2 font-medium">操作</th>}
              </tr>
            </thead>
            <tbody>
              {r.rows.map((row, i) => (
                <tr key={i} className="border-b border-border/50 transition-colors hover:bg-secondary/50">
                  {cols.map((c) => (
                    <td key={c} className="max-w-[300px] truncate px-3 py-2 font-mono text-muted-foreground" title={String(row[c] ?? '')}>
                      {String(row[c] ?? '')}
                    </td>
                  ))}
                  {tab === 'process' && (
                    <td className="whitespace-nowrap px-3 py-2">
                      <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => void kill(String(row[identCol] ?? ''))}>
                        终止
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const processCount = results.process?.rows.length ?? 0;
  const lockCount = results.lock?.rows.length ?? 0;
  const statusCount = results.status?.rows.length ?? 0;
  const hasData = processCount > 0 || lockCount > 0 || statusCount > 0;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="服务器监控"
        subtitle="会话 / 锁 / 状态概览 · 数据源为数据库系统视图，刷新即查"
        actions={<ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" />}
      />

      <div className="flex shrink-0 gap-2 border-b border-border px-3 py-2.5">
        <StatCard label="活动会话" value={hasData ? processCount : '—'} icon={<Icon name="user" className="h-4 w-4" />} tone={processCount > 0 ? 'info' : 'default'} />
        <StatCard label="当前锁" value={hasData ? lockCount : '—'} icon={<Icon name="lock" className="h-4 w-4" />} tone={lockCount > 0 ? 'warning' : 'default'} />
        <StatCard label="状态项" value={hasData ? statusCount : '—'} icon={<Icon name="bolt" className="h-4 w-4" />} />
        <StatCard label="连接状态" value={connId ? '已选择' : '未选择'} icon={<Icon name="plug" className="h-4 w-4" />} tone={connId ? 'success' : 'default'} />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
        {error ? (
          <div className="min-w-0 flex-1"><InlineError text={error} tone="prod" /></div>
        ) : (
          <span className="text-2xs text-muted-foreground">选择连接后自动加载，切换标签重新查询</span>
        )}
        <span className="flex-1" />
        <Button variant="outline" size="sm" className="h-8" onClick={() => void load()} disabled={!connId || loading}>
          <Icon name="refresh" className="h-3.5 w-3.5" />{loading ? '刷新中…' : '刷新'}
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col p-3">
        {!connId ? (
          <Empty text="请先在右上角选择一条数据库连接" />
        ) : (
          <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="flex min-h-0 flex-1 flex-col">
            <TabsList className="shrink-0">
              <TabsTrigger value="process" className="gap-1.5"><Icon name="user" className="h-3.5 w-3.5" />会话 / 进程</TabsTrigger>
              <TabsTrigger value="lock" className="gap-1.5"><Icon name="lock" className="h-3.5 w-3.5" />锁</TabsTrigger>
              <TabsTrigger value="status" className="gap-1.5"><Icon name="bolt" className="h-3.5 w-3.5" />状态概览</TabsTrigger>
            </TabsList>
            <TabsContent value="process" className="mt-2 flex min-h-0 flex-1 flex-col">{renderTable(results.process)}</TabsContent>
            <TabsContent value="lock" className="mt-2 flex min-h-0 flex-1 flex-col">{renderTable(results.lock)}</TabsContent>
            <TabsContent value="status" className="mt-2 flex min-h-0 flex-1 flex-col">{renderTable(results.status)}</TabsContent>
          </Tabs>
        )}
      </div>
    </div>
  );
}
