import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ConnectionStatus } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';
import { Alert } from '@renderer/components/ui/alert';

/**
 * 通用界面状态组件：加载中 / 出错 / 空数据 / 轻提示。
 * 所有真实屏幕统一用它们表达「正在连服务器 / 连不上 / 没数据」，绝不编造内容。
 */

/** 加载中 */
export function Loading({ text = '加载中…' }: { text?: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
      <div className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
      <span className="text-xs">{text}</span>
    </div>
  );
}

/** 出错：长错误（含堆栈/技术细节）折叠，默认显示首句，可展开看全文 */
export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  // 首句作为摘要：取第一个换行或句号为界；技术错误常见「Error invoking...: Forbidden」整段，摘要取冒号前
  const firstLine = message.split('\n')[0] ?? '';
  const colon = firstLine.indexOf(': ');
  const summary = colon > 20 ? firstLine.slice(0, colon) : firstLine;
  const hasMore = message.length > summary.length + 2 || message.includes('\n');
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
        <Icon name="warning" className="h-5 w-5" />
      </div>
      <div className="flex max-w-[480px] flex-col items-center gap-1.5">
        <span className="text-md font-medium text-foreground">{summary || '出错了'}</span>
        {hasMore && (
          <button onClick={() => setExpanded((v) => !v)} className="text-2xs text-muted-foreground hover:text-primary">
            {expanded ? '收起详情' : '查看错误详情'}
          </button>
        )}
        {expanded && (
          <pre className="mt-1 max-h-40 w-full overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/40 p-2 text-left font-mono text-2xs leading-relaxed text-muted-foreground">
            {message}
          </pre>
        )}
      </div>
      {onRetry && (
        <button onClick={onRetry} className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-secondary">
          重试
        </button>
      )}
    </div>
  );
}

/** 空数据 / 提示 */
export function Empty({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <div className="flex h-9 w-9 items-center justify-center rounded-full bg-secondary text-muted-foreground">
        <Icon name="folder" className="h-5 w-5" strokeWidth={1.6} />
      </div>
      <span className="max-w-[420px] text-xs text-muted-foreground">{text}</span>
      {children}
    </div>
  );
}

/** 状态圆点（连接状态）：已连=绿，连接中=黄，未连/失败=红 */
export function StatusDot({ status }: { status: ConnectionStatus }) {
  const color =
    status === 'connected' ? 'bg-success' : status === 'connecting' ? 'bg-warn' : 'bg-destructive';
  return <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${color}`} />;
}

/**
 * 内联错误条（窄栏 / 卡片内嵌场景）。
 * ErrorBox 是「整屏居中大块」，放进 300px 宽的配置栏里会撑爆布局，
 * 这种场景用本组件代替。
 */
export function InlineError({ text, tone = 'warn' }: { text: string; tone?: 'warn' | 'prod' }) {
  return (
    <Alert variant={tone === 'prod' ? 'destructive' : 'warning'} className="shrink-0 rounded-lg">
      <Icon name="warning" className="mt-px h-3.5 w-3.5 shrink-0" />
      <span className="break-all">{text}</span>
    </Alert>
  );
}
