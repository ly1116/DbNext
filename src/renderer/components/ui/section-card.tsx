import type { ReactNode } from 'react';
import { cn } from '@renderer/utils/cn';

/**
 * 区块卡片（企业级布局锚点）：统一的卡片容器 + 标题栏 + 右侧操作区。
 *
 * 替代各页面手搓的 `rounded-lg border bg-card p-3` + `<h3 mb-2>` +
 * `<div flex justify-between>` 三件套，保证标题/操作/间距全站一致。
 *
 * 用法：
 *   <SectionCard title="转储配置" actions={<Button>…</Button>}>
 *     …内容…
 *   </SectionCard>
 */
export function SectionCard({
  title,
  subtitle,
  actions,
  children,
  className,
  bodyClassName,
  titleClassName,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  /** 标题栏右侧操作区（如「全选」「刷新」按钮） */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  titleClassName?: string;
}) {
  const hasHeader = title != null || actions != null;
  return (
    <section className={cn('flex min-h-0 flex-col rounded-lg border border-border bg-card', className)}>
      {hasHeader && (
        <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <span className="h-3 w-[3px] shrink-0 rounded-full bg-primary" />
          <div className="flex min-w-0 flex-1 flex-col">
            <h3 className={cn('truncate text-md font-semibold text-foreground', titleClassName)}>{title}</h3>
            {subtitle && <span className="truncate text-2xs text-muted-foreground">{subtitle}</span>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </header>
      )}
      <div className={cn('p-3', bodyClassName)}>{children}</div>
    </section>
  );
}
