import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { api } from '@renderer/api';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/** 快捷命令条目 */
interface QuickCmd { id: string; label: string; command: string }

const KEY = 'dataroost.terminal.quickcmds';
const DEFAULTS: QuickCmd[] = [
  { id: 'd1', label: '查看当前路径', command: 'pwd\n' },
  { id: 'd2', label: '列出文件（详细）', command: 'ls -lah\n' },
  { id: 'd3', label: '磁盘占用', command: 'df -h\n' },
  { id: 'd4', label: '系统负载', command: 'top\n' },
  { id: 'd5', label: '查看端口监听', command: 'netstat -tlnp 2>/dev/null || ss -tlnp\n' },
];

function load(): QuickCmd[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) return arr.filter((x) => !!x && typeof x === 'object' && typeof (x as QuickCmd).command === 'string');
    }
  } catch { /* 忽略 */ }
  return DEFAULTS;
}

/**
 * 终端快捷命令库：保存到 localStorage，点击发送（到当前连接的终端会话）。
 * 支持新增/删除；「广播」把命令发到当前 connId 的所有 pane。
 */
export function QuickCommandsDialog({
  open,
  onOpenChange,
  connId,
  sessionKeys,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  connId: string | null;
  sessionKeys: string[];
}) {
  const [cmds, setCmds] = useState<QuickCmd[]>(load);
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [broadcast, setBroadcast] = useState(false);

  useEffect(() => { if (open) setCmds(load()); }, [open]);

  const persist = (next: QuickCmd[]) => {
    setCmds(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 忽略 */ }
  };

  const add = () => {
    if (!label.trim() || !command.trim()) return;
    persist([...cmds, { id: `q${Date.now()}`, label: label.trim(), command: command.replace(/\\n/g, '\n').endsWith('\n') ? command.replace(/\\n/g, '\n') : `${command.replace(/\\n/g, '\n')}\n` }]);
    setLabel('');
    setCommand('');
  };

  const remove = async (id: string) => {
    if (!(await confirmDialog({ title: '删除该快捷命令？', okText: '删除', danger: true }))) return;
    persist(cmds.filter((c) => c.id !== id));
  };

  const send = (c: QuickCmd) => {
    if (!connId) return;
    const keys = broadcast && sessionKeys.length ? sessionKeys : [sessionKeys[0] ?? '0'];
    for (const k of keys) api.terminalWrite(connId, c.command, k);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[75vh] min-w-[560px] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>快捷命令</DialogTitle>
          <DialogDescription>点击发送 · 支持 \n 换行 · 勾选广播可发给当前标签的所有窗格</DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 items-center gap-2 border-b border-border pb-2">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="名称" className="h-8 w-32 text-[12px]" />
          <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="命令（如 cd /tmp）" className="h-8 flex-1 font-mono text-[12px]" />
          <Button size="sm" className="h-8" onClick={add} disabled={!label.trim() || !command.trim()}>添加</Button>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <input type="checkbox" checked={broadcast} onChange={(e) => setBroadcast(e.target.checked)} className="accent-primary" />广播
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          {cmds.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-muted-foreground">还没有快捷命令，上面添加一条</div>
          ) : (
            <div className="divide-y divide-border/60">
              {cmds.map((c) => (
                <div key={c.id} className="group flex items-center gap-2 px-2 py-2 hover:bg-secondary/40">
                  <button className="min-w-0 flex-1 text-left" onClick={() => send(c)}>
                    <div className="text-[12px] font-medium">{c.label}</div>
                    <pre className="truncate font-mono text-[11px] text-muted-foreground">{c.command.trim()}</pre>
                  </button>
                  <button className="text-[12px] text-muted-foreground opacity-0 hover:text-destructive group-hover:opacity-100" title="删除" onClick={() => void remove(c.id)}>✕</button>
                </div>
              ))}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
