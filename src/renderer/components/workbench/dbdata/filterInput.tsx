import { useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { Input } from '@renderer/components/ui/input';
import { Button } from '@renderer/components/ui/button';

export function FilterInput({
  value,
  onChange,
  onSubmit,
  onClear,
  fields,
  keywords,
  placeholder,
  title,
  className,
  inputRef,
  icon,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  fields: string[];
  keywords: string[];
  placeholder?: string;
  title?: string;
  /** 外层容器类名（决定宽度） */
  className?: string;
  inputRef?: { current: HTMLInputElement | null };
  /** 前缀图标（漏斗=筛选 / 排序箭头） */
  icon: React.ReactNode;
  /** 内嵌标签（where / order by） */
  label: string;
}) {
  /** 补全下拉：候选列表、当前选中项、被替换 token 的 [start, end) 区间 */
  const [sug, setSug] = useState<{ items: string[]; idx: number; start: number; end: number } | null>(null);

  /** 根据光标前的标识符 token 计算候选 */
  const refresh = (el: HTMLInputElement) => {
    const pos = el.selectionStart ?? el.value.length;
    const m = /([A-Za-z_][\w$]*)$/.exec(el.value.slice(0, pos));
    if (!m) {
      setSug(null);
      return;
    }
    const tok = m[1].toLowerCase();
    const pool = [...fields, ...keywords].filter((s) => s.toLowerCase().startsWith(tok) && s.toLowerCase() !== tok);
    if (!pool.length) {
      setSug(null);
      return;
    }
    setSug({ items: pool.slice(0, 8), idx: 0, start: pos - m[1].length, end: pos });
  };

  /** 用候选替换当前 token（补一个空格便于继续输入） */
  const apply = (item: string) => {
    if (!sug) return;
    const caret = sug.start + item.length + 1;
    const next = value.slice(0, sug.start) + item + ' ' + value.slice(sug.end);
    setSug(null);
    onChange(next);
    requestAnimationFrame(() => {
      const el = inputRef?.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
      }
    });
  };

  /** 有值时整卡激活：边框加重、图标与标签点亮蓝色 */
  const active = value.trim().length > 0;

  return (
    <div
      title={title}
      className={`relative group flex h-8 min-w-0 items-center gap-1.5 rounded-lg border bg-background pl-2.5 pr-1.5 transition-all ${
        active
          ? 'border-primary/50 shadow-[0_0_0_1px_hsl(var(--primary)/0.12)]'
          : 'border-border hover:border-border'
      } focus-within:border-primary focus-within:shadow-[0_0_0_3px_hsl(var(--primary)/0.15)] ${className ?? 'flex-1'}`}
    >
      <span className={`shrink-0 transition-colors ${active ? 'text-primary' : 'text-muted-foreground group-focus-within:text-primary'}`}>{icon}</span>
      <span
        className={`shrink-0 select-none font-mono text-[length:calc(var(--pref-fs)*0.714)] leading-4 transition-colors ${
          active ? 'font-medium text-primary' : 'text-muted-foreground group-focus-within:text-foreground'
        }`}
      >
        {label}
      </span>
      <span className="h-4 w-px shrink-0 bg-border" />
      <Input
        ref={inputRef as never}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          refresh(e.currentTarget);
        }}
        onKeyDown={(e) => {
          if (sug) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSug({ ...sug, idx: (sug.idx + 1) % sug.items.length });
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSug({ ...sug, idx: (sug.idx - 1 + sug.items.length) % sug.items.length });
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              apply(sug.items[sug.idx]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setSug(null);
              return;
            }
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            onSubmit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onClear();
          }
        }}
        onBlur={() => setSug(null)}
        spellCheck={false}
        placeholder={placeholder}
        className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 font-mono text-[length:calc(var(--pref-fs)*0.714)] text-foreground shadow-none outline-none placeholder:text-muted-foreground/55 focus-visible:ring-0"
      />
      {active && (
        <Button
          variant="ghost"
          size="icon"
          onClick={() => {
            setSug(null);
            onClear();
          }}
          title="清空并恢复全量"
          className="h-5 w-5 shrink-0 rounded text-muted-foreground transition-colors hover:text-foreground [&_svg]:size-3"
        >
          <Icon name="close-2" className="h-3 w-3"  />
        </Button>
      )}
      {sug && (
        <div className="absolute left-0 top-full z-30 mt-1 max-h-44 min-w-40 overflow-auto rounded-md border border-border bg-muted py-0.5 shadow-lg">
          {sug.items.map((it, i) => (
            <div
              key={it}
              onMouseDown={(e) => {
                e.preventDefault();
                apply(it);
              }}
              className={`cursor-pointer px-2 py-0.5 font-mono text-[length:calc(var(--pref-fs)*0.714)] ${i === sug.idx ? 'bg-secondary text-primary' : 'text-foreground'}`}
            >
              {it}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
