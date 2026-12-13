import { useEffect, useMemo, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { Icon } from '@renderer/components/common/icons';
import { StatCard } from '@renderer/components/ui/stat-card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select';
import { api } from '@renderer/api';
import type { AuditEntry } from '@shared/types';
import { Empty, Loading } from '@renderer/components/common/States';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/** 审计日志查看器：按天列出所有写操作 SQL（时间/连接/来源/状态/耗时） */
export function AuditScreen() {
  const [days, setDays] = useState<string[]>([]);
  const [day, setDay] = useState('');
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [onlyFailed, setOnlyFailed] = useState(false);

  useEffect(() => {
    void api.listAuditDays().then((d) => {
      setDays(d);
      setDay((cur) => cur || d[0] || '');
    });
  }, []);

  useEffect(() => {
    if (!day) return;
    setLoading(true);
    void api.readAuditDay(day).then(setEntries).catch(() => setEntries([])).finally(() => setLoading(false));
  }, [day]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return entries.filter((e) => (!onlyFailed || !e.ok) && (!kw || e.sql.toLowerCase().includes(kw) || e.connId.toLowerCase().includes(kw)));
  }, [entries, keyword, onlyFailed]);

  const stats = useMemo(() => {
    const failed = entries.filter((e) => !e.ok).length;
    const timed = entries.filter((e) => e.elapsedMs != null);
    const avg = timed.length ? Math.round(timed.reduce((s, e) => s + (e.elapsedMs ?? 0), 0) / timed.length) : 0;
    return { total: entries.length, failed, success: entries.length - failed, avg };
  }, [entries]);

  const clear = () => void (async () => {
    if (!(await confirmDialog({ title: `清空 ${day} 的审计日志？`, description: '不可恢复。', okText: '清空', danger: true }))) return;
    await api.clearAudit(day);
    setEntries([]);
    void api.listAuditDays().then(setDays);
  })();

  const fmtTime = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="审计日志"
        subtitle="所有写操作 SQL 按天落盘记录（SELECT 不记录）· 保留 90 天"
        actions={<span className="text-2xs text-muted-foreground">{stats.total} 条记录</span>}
      />

      <div className="flex shrink-0 gap-2 border-b border-border px-3 py-2.5">
        <StatCard label="当日记录" value={stats.total} icon={<Icon name="history" className="h-4 w-4" />} tone="info" />
        <StatCard label="成功" value={stats.success} icon={<Icon name="checkCircle" className="h-4 w-4" />} tone="success" />
        <StatCard label="失败" value={stats.failed} icon={<Icon name="warning" className="h-4 w-4" />} tone={stats.failed > 0 ? 'destructive' : 'default'} />
        <StatCard label="平均耗时" value={`${stats.avg}ms`} icon={<Icon name="bolt" className="h-4 w-4" />} />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
        <Select value={day || '__none__'} onValueChange={(v) => setDay(v === '__none__' ? '' : v)}>
          <SelectTrigger className="h-8 w-[150px] text-xs"><SelectValue placeholder="选择日期" /></SelectTrigger>
          <SelectContent>
            {days.length === 0 && <SelectItem value="__none__">无日志</SelectItem>}
            {days.map((d) => <SelectItem key={d} value={d}>{d}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative w-64">
          <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索 SQL / 连接…" className="h-8 pl-8 text-xs" />
        </div>
        <Button variant={onlyFailed ? 'default' : 'outline'} size="sm" className="h-8" onClick={() => setOnlyFailed((v) => !v)}>
          <Icon name="filter" className="h-3.5 w-3.5" />仅失败
        </Button>
        <span className="flex-1" />
        <span className="text-2xs text-muted-foreground">显示 {filtered.length} / {entries.length}</span>
        <Button variant="outline" size="sm" className="h-8" onClick={() => void clear()} disabled={!day || !entries.length}>
          <Icon name="trash" className="h-3.5 w-3.5" />清空当天
        </Button>
      </div>

      {loading ? (
        <Loading text="读取审计日志…" />
      ) : filtered.length === 0 ? (
        <Empty text={entries.length === 0 ? '当天没有写操作记录' : '没有匹配的记录'}>
          {keyword && <Button variant="link" size="sm" onClick={() => setKeyword('')}>清除筛选</Button>}
        </Empty>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="whitespace-nowrap px-3 py-2 font-medium">时间</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">连接</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">来源</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">状态</th>
                <th className="whitespace-nowrap px-3 py-2 font-medium">耗时</th>
                <th className="px-3 py-2 font-medium">SQL</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e, i) => (
                <tr key={i} className="border-b border-border/50 transition-colors hover:bg-secondary/50">
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">{fmtTime(e.at)}</td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-muted-foreground">{e.connName || e.connId}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{e.source || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {e.ok
                      ? <Badge variant="secondary" className="border-0 bg-success/15 text-success">成功</Badge>
                      : <Badge variant="secondary" className="border-0 bg-destructive/15 text-destructive">失败</Badge>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">{e.elapsedMs != null ? `${e.elapsedMs}ms` : '—'}</td>
                  <td className="max-w-[600px] px-3 py-2 font-mono" title={e.sql}>
                    <span className="block truncate">{e.sql.replace(/\s+/g, ' ')}</span>
                    {e.affectedRows != null && <span className="text-2xs text-muted-foreground">影响 {e.affectedRows} 行</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
