import type { ReactNode } from 'react';
import { cn } from '@renderer/utils/cn';

/**
 * 统计概览卡（企业级仪表盘锚点）：图标 + 标签 + 大数字 + 可选辅助说明。
 *
 * 用于全屏工具页顶部的「一眼看清」概览条（审计日志总条数/失败数、
 * 监控的会话数/锁数、全局搜索的命中数等）。统一色调与尺寸，避免各页手搓。
 */
export function StatCard({
  label,
  value,
  icon,
  tone = 'default',
  hint,
  className,
}: {
  label: string;
  value: ReactNode;
  icon?: ReactNode;
  tone?: 'default' | 'success' | 'warning' | 'destructive' | 'info';
  hint?: ReactNode;
  className?: string;
}) {
  const iconTone = {
    default: 'bg-secondary text-muted-foreground',
    success: 'bg-success/15 text-success',
    warning: 'bg-warning/15 text-warning',
    destructive: 'bg-destructive/15 text-destructive',
    info: 'bg-primary/15 text-primary',
  }[tone];

  return (
    <div className={cn('flex min-w-0 flex-1 items-center gap-3 rounded-lg border border-border bg-card px-3 py-2.5', className)}>
      {icon != null && (
        <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', iconTone)}>
          {icon}
        </span>
      )}
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-2xs text-muted-foreground">{label}</span>
        <span className="truncate text-lg font-semibold leading-tight tabular-nums text-foreground">{value}</span>
        {hint != null && <span className="truncate text-2xs text-muted-foreground">{hint}</span>}
      </div>
    </div>
  );
}
