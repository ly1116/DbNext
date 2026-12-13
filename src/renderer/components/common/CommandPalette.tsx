import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@renderer/components/common/icons';
import { useAppStore, type OverlayKind } from '@renderer/store/appStore';
import { usePrefs } from '@renderer/store/prefsStore';
import { useConnections } from '@renderer/store/connectionStore';

/** 命令条目 */
interface Command {
  id: string;
  label: string;
  group: string;
  hint?: string;
  icon: string;
  run: () => void;
}

/**
 * 全局命令面板（⌘/Ctrl+K）：模糊搜索 + 键盘上下选择 + Enter 执行。
 * 覆盖工具 Screen、屏幕切换、连接/表新建、主题与偏好开关。
 */
export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const toggle = useAppStore((s) => s.toggleCommandPalette);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const setScreen = useAppStore((s) => s.setScreen);
  const openTerminal = useAppStore((s) => s.openTerminal);
  const prefs = usePrefs((s) => s.prefs);
  const patchPrefs = usePrefs((s) => s.patch);
  const [kw, setKw] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<Command[]>(() => {
    const wrap = (kind: OverlayKind, label: string, group: string, icon: string, hint?: string): Command => ({
      id: `overlay:${kind}`, label, group, icon, hint,
      run: () => openOverlay({ kind }),
    });
    return [
      wrap('global-search', '全局数据搜索', '工具', 'search', '跨表按值搜索'),
      wrap('er-diagram', 'ER 关系图', '工具', 'link', '表关系可视化'),
      wrap('monitor', '服务器监控', '工具', 'bolt', '会话/锁/状态'),
      wrap('audit', '审计日志', '工具', 'shield', '写操作追溯'),
      wrap('data-diff', '数据对比', '工具', 'transfer', '按主键比对行'),
      wrap('diff', '结构同步', '工具', 'transfer', '表结构差异'),
      wrap('import', '导入向导', '工具', 'upload', 'CSV/Excel/JSON 导入'),
      wrap('dump', '整库转储', '工具', 'download', '生成 SQL 转储'),
      wrap('transfer', '数据传输', '工具', 'transfer', '跨库传输表数据'),
      wrap('sftpfull', 'SFTP 文件管理', '工具', 'folder', '远程文件浏览'),
      wrap('aitask', 'AI 深度任务', '工具', 'sparkles', 'AI SQL 生成/审查'),
      { id: 'screen:workbench', label: '切换到工作台', group: '导航', icon: 'database', hint: '主界面', run: () => setScreen('shell') },
      { id: 'new:connection', label: '新建连接', group: '导航', icon: 'plus', run: () => openOverlay({ kind: 'connection-edit' }) },
      { id: 'new:table', label: '新建表', group: '导航', icon: 'table', run: () => openOverlay({ kind: 'create-table' }) },
      { id: 'new:query', label: '新建查询标签', group: '导航', icon: 'code', run: () => {
        const conn = useConnections.getState().connections.find((c) => c.kind !== 'ssh' && c.kind !== 'bastion' && c.kind !== 'nacos');
        if (!conn) return;
        useAppStore.getState().openDbTab({ id: `query:${conn.id}:${Date.now()}`, connId: conn.id, type: 'query', title: '查询' });
      } },
      { id: 'new:terminal', label: '新建终端标签', group: '导航', icon: 'terminal', run: () => {
        const first = useAppStore.getState().termTabs[0];
        if (first) openTerminal(first.connId);
      } },
      { id: 'pref:theme', label: `切换主题（当前 ${prefs.theme === 'light' ? '浅色' : '深色'}）`, group: '偏好', icon: 'settings', run: () => patchPrefs({ theme: prefs.theme === 'light' ? 'darcula' : 'light' }) },
      { id: 'pref:readonly', label: `${prefs.readOnlyMode ? '关闭' : '开启'}只读模式`, group: '偏好', icon: 'lock', run: () => patchPrefs({ readOnlyMode: !prefs.readOnlyMode }) },
      { id: 'pref:autocomplete', label: `${prefs.sqlAutoComplete ? '关闭' : '开启'}SQL 补全`, group: '偏好', icon: 'code', run: () => patchPrefs({ sqlAutoComplete: !prefs.sqlAutoComplete }) },
      { id: 'overlay:settings', label: '打开设置', group: '偏好', icon: 'settings', run: () => openOverlay({ kind: 'settings' }) },
    ];
  }, [openOverlay, setScreen, openTerminal, prefs, patchPrefs]);

  const filtered = useMemo(() => {
    const q = kw.trim().toLowerCase();
    if (!q) return commands;
    // 简单模糊：按字符顺序匹配（允许跳字），按命中位置打分
    const score = (s: string) => {
      let pos = 0;
      for (const ch of q) {
        pos = s.toLowerCase().indexOf(ch, pos);
        if (pos < 0) return -1;
        pos++;
      }
      return pos;
    };
    return commands
      .map((c) => ({ c, s: Math.min(score(c.label) < 0 ? 999 : score(c.label), score(c.group) < 0 ? 999 : score(c.group) + 50) }))
      .filter((x) => x.s < 999)
      .sort((a, b) => a.s - b.s)
      .map((x) => x.c);
  }, [commands, kw]);

  useEffect(() => {
    if (open) { setKw(''); setSel(0); setTimeout(() => inputRef.current?.focus(), 0); }
  }, [open]);

  useEffect(() => { setSel(0); }, [kw]);

  if (!open) return null;

  const runAt = (i: number) => {
    const c = filtered[i];
    if (!c) return;
    toggle(false);
    // 延迟一帧执行，避免 overlay 关闭动画与命令执行冲突
    setTimeout(() => c.run(), 0);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(filtered.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); runAt(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); toggle(false); }
  };

  return createPortal(
    <div className="fixed inset-0 z-[140] flex items-start justify-center bg-black/30 pt-[12vh]" onMouseDown={() => toggle(false)}>
      <div className="w-[min(620px,90vw)] overflow-hidden rounded-xl border border-border bg-card shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Icon name="search" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="搜索命令…（↑↓ 选择，Enter 执行，Esc 关闭）"
            className="h-12 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <kbd className="rounded border border-border px-1.5 py-0.5 text-2xs text-muted-foreground">ESC</kbd>
        </div>
        <div className="max-h-[50vh] overflow-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">无匹配命令</div>
          ) : filtered.map((c, i) => (
            <button
              key={c.id}
              onMouseEnter={() => setSel(i)}
              onClick={() => runAt(i)}
              className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors ${i === sel ? 'bg-secondary' : 'hover:bg-secondary/60'}`}
            >
              <Icon name={c.icon} className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="flex-1 text-md text-foreground">{c.label}</span>
              {c.hint && <span className="shrink-0 text-2xs text-muted-foreground">{c.hint}</span>}
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{c.group}</span>
            </button>
          ))}
        </div>
        <div className="border-t border-border px-3 py-1.5 text-2xs text-muted-foreground">
          {filtered.length} 条命令 · DataRoost 命令面板
        </div>
      </div>
    </div>,
    document.body,
  );
}
