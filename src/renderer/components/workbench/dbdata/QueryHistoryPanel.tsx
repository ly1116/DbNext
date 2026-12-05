import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { api } from '@renderer/api';
import type { QueryHistoryItem } from '@shared/types';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/**
 * SQL 查询历史面板：落盘历史（时间/收藏/执行结果），支持检索、收藏、回放、删除。
 *
 * 由 QueryTab 的工具栏「历史」按钮打开；选择一条后回填编辑器并关闭。
 */
export function QueryHistoryPanel({
  open,
  onOpenChange,
  connId,
  onPick,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  connId: string;
  onPick: (sql: string) => void;
}) {
  const [items, setItems] = useState<QueryHistoryItem[]>([]);
  const [keyword, setKeyword] = useState('');
  const [onlyFav, setOnlyFav] = useState(false);
  const [loading, setLoading] = useState(false);

  /** 每次打开都从主进程重新读（历史可能被其他 tab 更新） */
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void api.listHistory(connId)
      .then(setItems)
      .catch(() => setItems([]))
      .finally(() => setLoading(false));
  }, [open, connId]);

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return items.filter((x) => (!onlyFav || x.favorite) && (!kw || x.sql.toLowerCase().includes(kw)));
  }, [items, keyword, onlyFav]);

  const refresh = async (p: Promise<QueryHistoryItem[]>) => {
    try { setItems(await p); } catch { /* 忽略 */ }
  };

  const toggleFav = (x: QueryHistoryItem) => {
    void refresh(api.setHistoryFavorite(connId, x.id, !x.favorite));
  };

  const remove = (x: QueryHistoryItem) => {
    void refresh(api.deleteHistory(connId, x.id));
  };

  const doClear = () => void (async () => {
    if (!(await confirmDialog({ title: '清空查询历史？', description: '收藏的条目会保留，其余将被删除。', okText: '清空', danger: true }))) return;
    await refresh(api.clearHistory(connId));
  })();

  const fmtTime = (at: number) => {
    const d = new Date(at);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hhmm = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    return sameDay ? hhmm : `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] min-w-[680px] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>查询历史</DialogTitle>
          <DialogDescription>本连接执行过的 SQL · 点击一条回填编辑器</DialogDescription>
        </DialogHeader>

        {/* 过滤栏 */}
        <div className="flex shrink-0 items-center gap-2 border-b border-border pb-2">
          <Input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索 SQL 内容…"
            className="h-8 flex-1"
          />
          <Button variant={onlyFav ? 'secondary' : 'outline'} size="sm" className="h-8" onClick={() => setOnlyFav((v) => !v)}>
            仅收藏
          </Button>
          <Button variant="outline" size="sm" className="h-8" onClick={doClear} disabled={!items.length}>清空</Button>
        </div>

        {/* 列表 */}
        <div className="min-h-0 flex-1 overflow-auto">
          {loading ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">加载中…</div>
          ) : filtered.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">
              {items.length === 0 ? '还没有查询历史，执行 SQL 后会自动记录' : '没有匹配的历史'}
            </div>
          ) : (
            <div className="divide-y divide-border/60">
              {filtered.map((x) => (
                <div key={x.id} className="group flex items-start gap-2 px-2 py-2 transition-colors hover:bg-secondary/50">
                  <button
                    className={`mt-0.5 shrink-0 text-[14px] leading-none ${x.favorite ? 'text-warning' : 'text-muted-foreground/40 hover:text-warning'}`}
                    title={x.favorite ? '取消收藏' : '收藏'}
                    onClick={() => toggleFav(x)}
                  >
                    ★
                  </button>
                  <button className="min-w-0 flex-1 text-left" onClick={() => { onPick(x.sql); onOpenChange(false); }}>
                    <pre className="max-h-16 overflow-hidden whitespace-pre-wrap break-all font-mono text-[12px] leading-5 text-foreground">{x.sql.replace(/\s+/g, ' ').slice(0, 240)}</pre>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="tabular-nums">{fmtTime(x.at)}</span>
                      {x.elapsedMs != null && <span className="tabular-nums">{x.elapsedMs} ms</span>}
                      {x.ok === false && <span className="text-destructive">失败</span>}
                    </div>
                  </button>
                  <button
                    className="mt-0.5 shrink-0 text-[12px] text-muted-foreground/50 opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                    title="删除"
                    onClick={() => remove(x)}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-border pt-2 text-[11px] text-muted-foreground">
          共 {items.length} 条 · 收藏 {items.filter((x) => x.favorite).length} 条 · 上限 200 条
        </div>
      </DialogContent>
    </Dialog>
  );
}
