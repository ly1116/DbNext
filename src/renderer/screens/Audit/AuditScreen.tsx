import { useEffect, useMemo, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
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
        actions={<span className="text-[11px] text-muted-foreground">{entries.length} 条记录</span>}
      />

      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <select value={day} onChange={(e) => setDay(e.target.value)} className="h-8 rounded border border-border bg-background px-2 text-[12px]">
          {days.length === 0 && <option value="">无日志</option>}
          {days.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索 SQL / 连接…" className="h-8 w-64 text-[12px]" />
        <Button variant={onlyFaledVariant(onlyFailed)} size="sm" className="h-8" onClick={() => setOnlyFailed((v) => !v)}>仅失败</Button>
        <span className="flex-1" />
        <Button variant="outline" size="sm" className="h-8" onClick={() => void clear()} disabled={!day || !entries.length}>清空当天</Button>
      </div>

      {loading ? (
        <Loading text="读取审计日志…" />
      ) : filtered.length === 0 ? (
        <Empty text={entries.length === 0 ? '当天没有写操作记录' : '没有匹配的记录'} />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-[12px]">
            <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">时间</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">连接</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">来源</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">状态</th>
                <th className="whitespace-nowrap px-2 py-1.5 font-medium">耗时</th>
                <th className="px-2 py-1.5 font-medium">SQL</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e, i) => (
                <tr key={i} className="border-b border-border/50 hover:bg-secondary/40">
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums text-muted-foreground">{fmtTime(e.at)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-muted-foreground">{e.connName || e.connId}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-muted-foreground">{e.source || '—'}</td>
                  <td className="whitespace-nowrap px-2 py-1.5">
                    {e.ok
                      ? <Badge variant="secondary" className="border-0 bg-success/15 text-success">成功</Badge>
                      : <Badge variant="secondary" className="border-0 bg-destructive/15 text-destructive">失败</Badge>}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums text-muted-foreground">{e.elapsedMs != null ? `${e.elapsedMs}ms` : '—'}</td>
                  <td className="max-w-[600px] px-2 py-1.5 font-mono" title={e.sql}>
                    <span className="block truncate">{e.sql.replace(/\s+/g, ' ')}</span>
                    {e.affectedRows != null && <span className="text-[11px] text-muted-foreground">影响 {e.affectedRows} 行</span>}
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

/** 按钮 variant 辅助：避免三元内联过长 */
function onlyFaledVariant(active: boolean): 'default' | 'outline' {
  return active ? 'default' : 'outline';
}
