import { Fragment, useEffect, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { Button } from '@renderer/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';

/**
 * 应用内输入弹窗（替代 window.prompt）。
 *
 * Electron 渲染进程不支持 `window.prompt`（调用直接抛异常），因此所有需要用户
 * 输入名称的场景（SFTP 重命名 / 新建文件夹 / 新建文件、数据库新建库等）统一走
 * 这里的 `promptDialog()`：返回 Promise<string | null>，确认返回输入值、取消返回 null。
 *
 * 使用方式：
 * 1. 在应用根部挂载一次 `<PromptDialogHost />`；
 * 2. 任意处 `const name = await promptDialog({ title: '重命名为：', value: oldName })`。
 *
 * @since 0.1.0
 */

export interface PromptOptions {
  /** 弹窗标题 / 提示文案 */
  title: string;
  /** 输入框初始值 */
  value?: string;
  /** 输入框占位文本 */
  placeholder?: string;
  /** 确认按钮文案，默认「确定」 */
  okText?: string;
  /** 是否允许空值确认（默认 false：空值禁用「确定」）。修改注释等需要「清空」语义的场景置 true */
  allowEmpty?: boolean;
}

type Resolver = (v: string | null) => void;

/** 模块级单例转发：promptDialog() 把请求交给已挂载的 Host 渲染 */
let forward: ((opts: PromptOptions, resolve: Resolver) => void) | null = null;

export function promptDialog(opts: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    if (forward) forward(opts, resolve);
    else resolve(null);
  });
}

/** 全局输入弹窗宿主：在应用根部挂载一次 */
export function PromptDialogHost() {
  const [cur, setCur] = useState<{ opts: PromptOptions; resolve: Resolver } | null>(null);
  const [val, setVal] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    forward = (opts, resolve) => {
      setVal(opts.value ?? '');
      setCur({ opts, resolve });
    };
    return () => {
      forward = null;
    };
  }, []);

  // 弹出时聚焦并全选，方便直接输入覆盖
  useEffect(() => {
    if (cur) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [cur]);

  if (!cur) return null;

  const close = (v: string | null) => {
    cur.resolve(v);
    setCur(null);
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40" onMouseDown={() => close(null)}>
      <div
        className="w-[320px] overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-4 pt-3.5 text-[13px] font-medium text-foreground">{cur.opts.title}</div>
        <div className="px-4 pt-2.5">
          <input
            ref={inputRef}
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') close(val.trim());
              if (e.key === 'Escape') close(null);
            }}
            placeholder={cur.opts.placeholder}
            spellCheck={false}
            className="ipt w-full text-[12px] placeholder:text-muted-foreground"
          />
        </div>
        <div className="flex justify-end gap-2 px-4 py-3">
          <button
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-input bg-background px-3 text-[13px] font-medium shadow-sm transition-colors hover:bg-secondary"
            onClick={() => close(null)}
          >
            取消
          </button>
          <button
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-40"
            disabled={!val.trim() && !cur.opts.allowEmpty}
            onClick={() => close(val.trim())}
          >
            {cur.opts.okText ?? '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}

// —— 权限（chmod）九宫格弹窗：所有者/属组/其他 × 读/写/执行 勾选，实时合成八进制值 ——

export interface ChmodOptions {
  /** 弹窗标题（如「修改权限：bin（当前 644）」） */
  title: string;
  /** 初始权限：3~4 位八进制字符串（取后 3 位解析，特殊位不进九宫格） */
  mode: string;
  /** 确认按钮文案，默认「应用」 */
  okText?: string;
}

type ChmodResolver = (v: string | null) => void;

let chmodForward: ((opts: ChmodOptions, resolve: ChmodResolver) => void) | null = null;

/** 九宫格权限弹窗：确认返回 3 位八进制字符串，取消返回 null */
export function chmodDialog(opts: ChmodOptions): Promise<string | null> {
  return new Promise((resolve) => {
    if (chmodForward) chmodForward(opts, resolve);
    else resolve(null);
  });
}

/** 9 位开关状态：[所有者, 属组, 其他] × [读, 写, 执行]，值为 2^bit */
const PERM_BITS = [
  [4, 2, 1],
  [4, 2, 1],
  [4, 2, 1],
];

/** 全局权限弹窗宿主：在应用根部挂载一次（与 PromptDialogHost 并列） */
export function ChmodDialogHost() {
  const [cur, setCur] = useState<{ opts: ChmodOptions; resolve: ChmodResolver } | null>(null);
  // checked[who][bit]：who 0=所有者 1=属组 2=其他；bit 0=读 1=写 2=执行
  const [checked, setChecked] = useState<boolean[][]>(() => PERM_BITS.map(() => [false, false, false]));

  useEffect(() => {
    chmodForward = (opts, resolve) => {
      const n = parseInt((opts.mode.replace(/^0/, '') || '0').slice(-3), 8);
      const m = Number.isNaN(n) ? 0o644 : n;
      setChecked([0, 1, 2].map((who) => [0, 1, 2].map((bit) => (m & PERM_BITS[who][bit]) !== 0)));
      setCur({ opts, resolve });
    };
    return () => {
      chmodForward = null;
    };
  }, []);

  if (!cur) return null;

  const close = (v: string | null) => {
    cur.resolve(v);
    setCur(null);
  };

  const octal = checked.map((row) => row.reduce((acc, on, bit) => acc + (on ? PERM_BITS[0][bit] : 0), 0)).join('');
  const triad = (row: boolean[]) => `${row[0] ? 'r' : '-'}${row[1] ? 'w' : '-'}${row[2] ? 'x' : '-'}`;
  const perms = `${triad(checked[0])} ${triad(checked[1])} ${triad(checked[2])}`;

  const heads = ['读', '写', '执行'];
  const rows = ['所有者', '属组', '其他'];

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40" onMouseDown={() => close(null)}>
      <div
        className="w-[300px] overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-4 pt-3.5 text-[13px] font-medium text-foreground">{cur.opts.title}</div>

        {/* 九宫格：行=身份，列=读/写/执行 */}
        <div className="px-4 pt-3">
          <div className="grid grid-cols-[64px_repeat(3,1fr)] gap-y-1.5">
            <span />
            {heads.map((h) => (
              <span key={h} className="text-center text-[11px] text-muted-foreground">{h}</span>
            ))}
            {rows.map((label, who) => (
              <Fragment key={label}>
                <span className="flex items-center text-[11px] text-muted-foreground">{label}</span>
                {[0, 1, 2].map((bit) => {
                  const on = checked[who][bit];
                  return (
                    <button
                      key={bit}
                      onClick={() => setChecked((c) => c.map((r, i) => (i === who ? r.map((v, j) => (j === bit ? !v : v)) : r)))}
                      className={`mx-auto flex h-7 w-9 items-center justify-center rounded border text-[12px] transition-colors ${
                        on
                          ? 'border-primary bg-primary/15 text-primary'
                          : 'border-border bg-background text-muted-foreground hover:border-border hover:text-muted-foreground'
                      }`}
                      title={`${label}·${heads[bit]}（${PERM_BITS[0][bit]}）`}
                    >
                      {on ? (
                        <Icon name="check" className="h-3.5 w-3.5" strokeWidth={2.5} />
                      ) : (
                        '—'
                      )}
                    </button>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </div>

        {/* 实时预览：rwxrwxrwx (755) */}
        <div className="mt-3 flex items-center justify-center gap-2 border-t border-border/60 px-4 pt-2.5">
          <code className="rounded bg-background px-2 py-0.5 font-mono text-[12px] tracking-wider text-foreground">{perms}</code>
          <code className="font-mono text-[12px] font-semibold text-primary">({octal})</code>
        </div>

        <div className="flex justify-end gap-2 px-4 py-3">
          <button
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-input bg-background px-3 text-[13px] font-medium shadow-sm transition-colors hover:bg-secondary"
            onClick={() => close(null)}
          >
            取消
          </button>
          <button
            className="h-7 rounded bg-primary px-3 text-[12px] text-white hover:opacity-90"
            onClick={() => close(octal)}
          >
            {cur.opts.okText ?? '应用'}
          </button>
        </div>
      </div>
    </div>
  );
}

// —— 应用内确认弹窗（替代 window.confirm）——

export interface ConfirmOptions {
  /** 确认提示（主文案） */
  title: string;
  /** 补充说明（如完整远端路径），等宽小字展示 */
  description?: string;
  /** 确认按钮文案，默认「确定」 */
  okText?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string;
  /** 危险操作：确认按钮使用 destructive 样式 */
  danger?: boolean;
}

type ConfirmResolver = (v: boolean) => void;

/** 模块级单例转发：confirmDialog() 把请求交给已挂载的 Host 渲染 */
let confirmForward: ((opts: ConfirmOptions, resolve: ConfirmResolver) => void) | null = null;

/**
 * 应用内确认弹窗（替代 window.confirm）。
 *
 * 背景：Electron 渲染进程里原生 confirm 弹窗并不可靠——在部分窗口/焦点状态下不显示、
 * 被主窗口遮挡，或直接返回 false，导致删除等破坏性操作的后续逻辑根本不执行，且没有任何
 * 可见反馈。项目里 prompt 已走应用内弹窗，这里把 confirm 也统一为同一套机制。
 *
 * 用法：`if (!(await confirmDialog({ title: '确认删除？', danger: true }))) return;`
 * 也支持字符串简写：`if (!(await confirmDialog('确认删除？'))) return;`
 */
export function confirmDialog(opts: ConfirmOptions | string): Promise<boolean> {
  const options: ConfirmOptions = typeof opts === 'string' ? { title: opts } : opts;
  return new Promise((resolve) => {
    if (confirmForward) confirmForward(options, resolve);
    else resolve(false);
  });
}

/** 全局确认弹窗宿主：在应用根部挂载一次（与 PromptDialogHost / ChmodDialogHost 并列） */
export function ConfirmDialogHost() {
  const [cur, setCur] = useState<{ opts: ConfirmOptions; resolve: ConfirmResolver } | null>(null);

  // 在 render 阶段重挂转发器：Fast Refresh 可能重估模块却不重跑空依赖 effect，
  // 那样 confirmForward 会停在 null，导致 confirmDialog() 静默返回 false。
  confirmForward = (opts, resolve) => setCur({ opts, resolve });

  useEffect(() => {
    confirmForward = (opts, resolve) => setCur({ opts, resolve });
    return () => {
      confirmForward = null;
    };
  }, []);

  const close = (v: boolean) => {
    const c = cur;
    if (!c) return;
    setCur(null);
    c.resolve(v);
  };

  return (
    <Dialog open={!!cur} onOpenChange={(open) => { if (!open) close(false); }}>
      {cur && (
        <DialogContent
          overlayClassName="z-[130] bg-black/60"
          className="z-[130] max-w-[420px] gap-4 p-5"
        >
          <DialogHeader>
            {/* break-all：超长标识符（表名/连接名）必须强制折行，否则等宽字体下会冲出卡片边界 */}
            <DialogTitle className="break-all text-[14px] leading-relaxed">{cur.opts.title}</DialogTitle>
            {cur.opts.description && (
              <DialogDescription className="whitespace-pre-line break-all font-mono text-[11px] leading-relaxed">
                {cur.opts.description}
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={() => close(false)}>
              {cur.opts.cancelText ?? '取消'}
            </Button>
            <Button
              variant={cur.opts.danger ? 'destructive' : 'default'}
              size="sm"
              autoFocus
              onClick={() => close(true)}
            >
              {cur.opts.okText ?? '确定'}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
