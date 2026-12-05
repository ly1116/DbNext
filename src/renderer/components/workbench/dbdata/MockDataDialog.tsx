import { useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { api } from '@renderer/api';
import type { DbColumn } from '@shared/types';
import { mockRows, buildMockInserts } from './mockData';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/**
 * 模拟数据生成对话框：按列类型生成随机数据，预览 + 生成 INSERT / 直接写入当前表。
 */
export function MockDataDialog({
  open,
  onOpenChange,
  connId,
  db,
  table,
  columns,
  dialect,
  onWritten,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  connId: string;
  db?: string;
  table: string;
  columns: DbColumn[];
  dialect?: string;
  onWritten?: () => void;
}) {
  const [count, setCount] = useState('20');
  const [rows, setRows] = useState<Record<string, unknown>[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // 排除自增列（让数据库自己生成）
  const genCols = useMemo(() => columns.filter((c) => !/auto_increment|identity/i.test(c.extra ?? '') && !/serial/i.test((c.dataType || '').toLowerCase())), [columns]);

  const generate = () => {
    const n = Math.min(1000, Math.max(1, Number(count) || 20));
    try {
      setRows(mockRows(genCols, n));
      setMsg(null);
    } catch (e) {
      setMsg(`生成失败：${(e as Error).message}`);
    }
  };

  const write = () => void (async () => {
    if (!rows?.length) return;
    if (!(await confirmDialog({ title: `写入 ${rows.length} 行模拟数据到 ${table}？`, description: '将逐条执行 INSERT（每 100 行一条语句）。', okText: '写入', danger: true }))) return;
    setBusy(true);
    setMsg(null);
    try {
      const stmts = buildMockInserts(table, genCols, rows, dialect ?? 'postgres');
      for (const sql of stmts) await api.runSql(connId, sql, db);
      setMsg(`已写入 ${rows.length} 行`);
      onWritten?.();
      setTimeout(() => onOpenChange(false), 1200);
    } catch (e) {
      setMsg(`写入失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  })();

  const copySql = async () => {
    if (!rows?.length) return;
    const sql = buildMockInserts(table, genCols, rows, dialect ?? 'postgres').join('\n');
    try { await api.clipboardWrite(sql); setMsg('INSERT 已复制'); } catch { /* 忽略 */ }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] min-w-[760px] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>模拟数据生成 · {table}</DialogTitle>
          <DialogDescription>按列类型（整数/浮点/文本/日期/布尔/枚举/JSON）生成随机数据，可预览后写入或复制 INSERT</DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 items-center gap-2 border-b border-border pb-2">
          <span className="text-[12px]">生成行数</span>
          <Input value={count} onChange={(e) => setCount(e.target.value)} className="h-8 w-24 text-[12px]" />
          <span className="text-[11px] text-muted-foreground">（1–1000，已排除自增列）</span>
          <Button size="sm" className="h-8" onClick={generate}>生成预览</Button>
          <span className="flex-1" />
          {rows && <Button variant="outline" size="sm" className="h-8" onClick={() => void copySql()}>复制 INSERT</Button>}
        </div>

        {msg && <div className={`shrink-0 text-[12px] ${msg.includes('失败') ? 'text-destructive' : 'text-success'}`}>{msg}</div>}

        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
          {!rows ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">设置行数后点「生成预览」</div>
          ) : (
            <table className="w-full border-collapse text-[11px]">
              <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="whitespace-nowrap px-2 py-1.5 font-medium">#</th>
                  {genCols.map((c) => <th key={c.name} className="whitespace-nowrap px-2 py-1.5 font-medium" title={c.fullType || c.dataType}>{c.name}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((row, i) => (
                  <tr key={i} className="border-b border-border/50 hover:bg-secondary/40">
                    <td className="px-2 py-1 text-muted-foreground">{i + 1}</td>
                    {genCols.map((c) => <td key={c.name} className="max-w-[160px] truncate px-2 py-1 font-mono text-muted-foreground" title={String(row[c.name] ?? '')}>{String(row[c.name] ?? 'NULL')}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
          <Button size="sm" onClick={() => void write()} disabled={!rows?.length || busy || !columns.length}>{busy ? '写入中…' : `写入 ${rows?.length ?? 0} 行`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
