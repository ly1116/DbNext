import { useEffect, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';

/**
 * SFTP 粘贴上传的「同名冲突」对话框。
 *
 * 用户从系统剪贴板 Ctrl+V 粘贴文件到远端目录时，若目标目录已存在同名文件/文件夹，
 * 逐个询问：覆盖 / 跳过 / 重命名（重命名时给出新名称输入框）。勾选「应用到全部剩余」
 * 则对后续所有冲突项采用同一动作（重命名不支持批量，故该情况下隐藏复选框）。
 *
 * 使用方式与 PromptDialog 一致：根挂载一次 `<PasteConflictHost />`，任意处
 * `await pasteConflictDialog({...})` 拿到用户选择，取消返回 null。
 *
 * @since 0.2.0
 */

export type PasteConflictAction = 'overwrite' | 'skip' | 'rename';

export interface PasteConflictResult {
  action: PasteConflictAction;
  /** action='rename' 时的新文件名 */
  newName?: string;
  /** 是否把当前动作套用到剩余所有冲突项 */
  applyAll: boolean;
}

export interface PasteConflictOptions {
  /** 冲突的文件/文件夹名 */
  fileName: string;
  /** 是否为文件夹（文案区分「文件/文件夹」） */
  isDir: boolean;
  /** 剩余待处理的冲突项数量（不含当前），>0 才显示「应用到全部」 */
  remaining: number;
}

type Resolver = (v: PasteConflictResult | null) => void;

let forward: ((opts: PasteConflictOptions, resolve: Resolver) => void) | null = null;

/** 弹出同名冲突对话框；用户取消（Esc / 点遮罩 / 点取消）返回 null */
export function pasteConflictDialog(opts: PasteConflictOptions): Promise<PasteConflictResult | null> {
  return new Promise((resolve) => {
    if (forward) forward(opts, resolve);
    else resolve(null);
  });
}

export function PasteConflictHost() {
  const [cur, setCur] = useState<{ opts: PasteConflictOptions; resolve: Resolver } | null>(null);
  const [action, setAction] = useState<PasteConflictAction>('overwrite');
  const [newName, setNewName] = useState('');
  const [applyAll, setApplyAll] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    forward = (opts, resolve) => {
      setAction('overwrite');
      setNewName(opts.fileName);
      setApplyAll(false);
      setCur({ opts, resolve });
    };
    return () => {
      forward = null;
    };
  }, []);

  // 选「重命名」时聚焦并全选输入框
  useEffect(() => {
    if (cur && action === 'rename') {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [cur, action]);

  if (!cur) return null;

  const close = (v: PasteConflictResult | null) => {
    cur.resolve(v);
    setCur(null);
  };

  const confirm = () => {
    if (action === 'rename') {
      const name = newName.trim();
      if (!name) return; // 必须填写新名称
      close({ action: 'rename', newName: name, applyAll: false });
    } else {
      close({ action, applyAll });
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4" onMouseDown={() => close(null)}>
      <div
        className="w-[380px] overflow-hidden rounded-xl border border-border bg-background"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-4 pb-1 pt-4">
          <div className="text-[14px] font-semibold text-foreground">文件名冲突</div>
          <div className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
            目标目录已存在同名{cur.opts.isDir ? '文件夹' : '文件'}
            <code className="mx-1 rounded bg-muted px-1 font-mono text-foreground">{cur.opts.fileName}</code>
          </div>
        </div>

        <div className="px-2 pt-2">
          {(
            [
              { a: 'overwrite', icon: 'copy', title: '覆盖', desc: '用本地文件替换远端同名文件' },
              { a: 'skip', icon: 'arrowRight', title: '跳过', desc: '保留远端原有文件' },
              { a: 'rename', icon: 'edit', title: '重命名', desc: '本地文件以新名称保存' },
            ] as const
          ).map((opt) => {
            const sel = action === opt.a;
            return (
              <button
                key={opt.a}
                type="button"
                onClick={() => setAction(opt.a)}
                className={`flex w-full items-center gap-3 border-b border-border px-2 py-2.5 text-left last:border-b-0 ${sel ? 'text-primary' : 'text-foreground'}`}
              >
                <Icon name={opt.icon} className={`h-4 w-4 shrink-0 ${sel ? 'text-primary' : 'text-muted-foreground'}`} strokeWidth={1.8} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">{opt.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{opt.desc}</div>
                </div>
                <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${sel ? 'border-primary bg-primary text-primary-foreground' : 'border-border'}`}>
                  {sel && <Icon name="check" className="h-2.5 w-2.5" strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>

        {action === 'rename' && (
          <div className="px-4 pt-2">
            <input
              ref={inputRef}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') confirm();
                if (e.key === 'Escape') close(null);
              }}
              spellCheck={false}
              placeholder="请输入新文件名"
              className="ipt w-full text-[12px] placeholder:text-muted-foreground"
            />
          </div>
        )}

        {cur.opts.remaining > 0 && action !== 'rename' && (
          <label className="mx-4 mt-2 flex items-center gap-2 text-[12px] text-muted-foreground">
            <input type="checkbox" checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} />
            将「{action === 'skip' ? '跳过' : '覆盖'}」应用到剩余 {cur.opts.remaining} 个冲突项
          </label>
        )}

        <div className="mt-3 flex justify-end gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-input bg-background px-3 text-[13px] font-medium transition-colors hover:bg-secondary"
            onClick={() => close(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
            onClick={confirm}
            disabled={action === 'rename' && !newName.trim()}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
