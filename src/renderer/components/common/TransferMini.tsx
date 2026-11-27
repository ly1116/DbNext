import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Broom,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  RotateCw,
  Upload,
  X,
} from 'lucide-react';
import { api } from '@renderer/api';
import type { TransferProgress, TransferTask } from '@shared/types';
import { Button } from '@renderer/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip';
import { cn } from '@renderer/utils/cn';

/**
 * 传输队列面板（底部迷你条 + 展开详情 · 上传/下载共用）。
 *
 * 默认折叠成一行汇总（进行/完成/失败计数 + 首个进行中任务的迷你进度条），
 * 点击整条展开完整任务列表：每项含方向图标、文件名/路径（Tooltip 提示，不用原生 title，
 * 避免遮挡内容）、进度条、百分比、已传/总量、实时速度、预计剩余时间，
 * 并支持取消（进行中）、重试（失败）、一键清除已结束记录。
 *
 * @since 0.1.0
 */

/** 速度采样：上次回调的字节与时间戳 + 平滑速度 */
interface Sample {
  bytes: number;
  ts: number;
  speed: number;
}

/** 完成/失败条目保留时长（ms），超过后从列表移除（计数徽标不受影响） */
const DONE_TTL = 8000;

/** 已结束状态集合 */
const SETTLED = new Set(['done', 'error', 'cancelled']);

export function TransferMini() {
  const [tasks, setTasks] = useState<Record<string, TransferTask>>({});
  /** 每个任务的速度采样（ref 避免频繁重渲染） */
  const samples = useRef<Record<string, Sample>>({});
  /** 展示用速度（每任务） */
  const [speeds, setSpeeds] = useState<Record<string, number>>({});
  /** 累计完成/失败/取消数（条目被清除后徽标数不丢） */
  const [doneCount, setDoneCount] = useState(0);
  const [failCount, setFailCount] = useState(0);
  const [cancelCount, setCancelCount] = useState(0);
  /** 本地已计数的取消任务：避免 doCancel 本地计数与 IPC 回推事件重复累加 */
  const locallyCancelled = useRef<Set<string>>(new Set());
  /** 展开态 */
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    /** 已结束条目超时清除（计数徽标保留） */
    const pruneLater = (id: string) => {
      window.setTimeout(() => {
        if (!alive) return;
        setTasks((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, DONE_TTL);
    };
    api.listTransfers().then((list) => {
      if (!alive) return;
      setTasks(Object.fromEntries(list.map((t) => [t.id, t])));
      setDoneCount(list.filter((t) => t.status === 'done').length);
      setFailCount(list.filter((t) => t.status === 'error').length);
      setCancelCount(list.filter((t) => t.status === 'cancelled').length);
      for (const t of list) if (SETTLED.has(t.status)) pruneLater(t.id);
    }).catch(() => undefined);
    const off = api.onTransferProgress((p: TransferProgress) => {
      if (!alive) return;
      // 本地已取消的任务：忽略残留的 active 进度推送，防止状态被覆盖回「上传中」
      if (locallyCancelled.current.has(p.id) && p.status === 'active') return;
      setTasks((prev) => ({
        ...prev,
        [p.id]: {
          ...(prev[p.id] ?? {
            id: p.id,
            remotePath: p.remotePath ?? '',
            localPath: p.localPath ?? '',
            direction: p.direction ?? 'upload',
            total: 0,
            transferred: 0,
            status: p.status,
          }),
          ...p,
        },
      }));
      if (p.status === 'done') {
        setDoneCount((c) => c + 1);
        pruneLater(p.id);
      }
      if (p.status === 'error') setFailCount((c) => c + 1);
      if (p.status === 'cancelled' && !locallyCancelled.current.has(p.id)) {
        locallyCancelled.current.add(p.id);
        setCancelCount((c) => c + 1);
      }
      // 速度：差值 / 时间差，EMA 平滑（alpha=0.3）；已结束清零
      const now = Date.now();
      const last = samples.current[p.id];
      if (SETTLED.has(p.status)) {
        delete samples.current[p.id];
        setSpeeds((s) => ({ ...s, [p.id]: 0 }));
        return;
      }
      if (last && now > last.ts) {
        const inst = Math.max(0, (p.transferred - last.bytes) / ((now - last.ts) / 1000));
        const speed = last.speed ? last.speed * 0.7 + inst * 0.3 : inst;
        samples.current[p.id] = { bytes: p.transferred, ts: now, speed };
        setSpeeds((s) => ({ ...s, [p.id]: speed }));
      } else {
        samples.current[p.id] = { bytes: p.transferred, ts: now, speed: last?.speed ?? 0 };
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const list = useMemo(() => Object.values(tasks), [tasks]);
  const active = useMemo(() => list.filter((t) => t.status === 'active' || t.status === 'queued'), [list]);
  const failed = useMemo(() => list.filter((t) => t.status === 'error'), [list]);
  const cancelled = useMemo(() => list.filter((t) => t.status === 'cancelled'), [list]);
  const done = useMemo(() => list.filter((t) => t.status === 'done'), [list]);
  const settledCount = done.length + failed.length + cancelled.length;

  /**
   * 取消任务：UI 立即本地标记为已取消，不依赖主进程回推事件。
   *
   * 背景：应用崩溃/重载后遗留的僵尸任务，主进程的 cancel state 已丢失，点 X 若只发 IPC
   * 等回推，用户看到的就是「点了没反应」。本地先落地状态，IPC 照发（主进程侧另有兜底），
   * 二者通过 locallyCancelled 去重计数。
   */
  const doCancel = useCallback((id: string) => {
    setTasks((prev) => {
      const t = prev[id];
      if (!t || t.status === 'cancelled' || SETTLED.has(t.status)) return prev;
      if (!locallyCancelled.current.has(id)) {
        locallyCancelled.current.add(id);
        setCancelCount((c) => c + 1);
      }
      return { ...prev, [id]: { ...t, status: 'cancelled' } };
    });
    void api.cancelTransfer(id).catch(() => undefined);
  }, []);

  /** 重试失败/取消任务：按方向与是否目录重新发起（沿用原 connId / 路径） */
  const doRetry = useCallback((t: TransferTask) => {
    if (!t.connId) return;
    const { localPath, remotePath, direction, isDir, connId } = t;
    const run = isDir
      ? direction === 'upload'
        ? api.uploadDir(connId, localPath, remotePath)
        : api.downloadDir(connId, remotePath, localPath)
      : direction === 'upload'
        ? api.upload(connId, localPath, remotePath)
        : api.download(connId, remotePath, localPath);
    void run.catch(() => undefined);
  }, []);

  /** 清除已结束记录（后端 + 前端同步） */
  const doClear = useCallback(() => {
    void api.clearTransfers().then(() => {
      setTasks((prev) => Object.fromEntries(Object.entries(prev).filter(([, t]) => !SETTLED.has(t.status))));
    }).catch(() => undefined);
  }, []);

  /** 折叠态展示的首个进行中任务 */
  const lead = active[0];
  const leadPct = lead ? pctOf(lead) : 0;
  /** 是否值得展开：有任务、或有可清理的历史计数。全空时点击不展开，避免撑出空面板 */
  const canExpand = list.length > 0 || doneCount > 0 || failCount > 0 || cancelCount > 0;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="shrink-0 border-t border-border bg-muted/30">
        {/* 折叠条：整条可点击展开/收起 */}
        <button
          type="button"
          onClick={() => { if (canExpand) setExpanded((v) => !v); }}
          className={cn(
            'flex h-8 w-full items-center gap-2 px-3 text-left transition-colors',
            canExpand ? 'cursor-pointer hover:bg-secondary/60' : 'cursor-default',
          )}
          aria-expanded={expanded}
        >
          {canExpand && (expanded
            ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={2} />
            : <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={2} />)}
          <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.8} />
          <span className="text-[11px] font-medium text-foreground">传输队列</span>
          <div className="flex items-center gap-1.5">
            {active.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-medium text-primary">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
                {active.length} 进行中
              </span>
            )}
            {doneCount > 0 && active.length === 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                <Check className="h-2.5 w-2.5" strokeWidth={2.2} />
                本次 {doneCount} 项
              </span>
            )}
            {doneCount > 0 && active.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-success/12 px-2 py-0.5 text-[10px] font-medium text-success">
                <Check className="h-2.5 w-2.5" strokeWidth={2.2} />
                {doneCount} 完成
              </span>
            )}
            {failCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-destructive/12 px-2 py-0.5 text-[10px] font-medium text-destructive">
                <AlertTriangle className="h-2.5 w-2.5" strokeWidth={2} />
                {failCount} 失败
              </span>
            )}
            {cancelCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {cancelCount} 已取消
              </span>
            )}
          </div>
          {/* 折叠态：首个进行中任务的迷你进度（不占额外高度） */}
          {!expanded && lead && (
            <div className="ml-auto flex min-w-0 items-center gap-2">
              <span className="max-w-[120px] truncate text-[10px] text-muted-foreground">
                {pathLeaf(lead.direction === 'upload' ? lead.localPath : lead.remotePath)}
              </span>
              <div className="h-1 w-16 overflow-hidden rounded-full bg-secondary">
                <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${leadPct}%` }} />
              </div>
              <span className="shrink-0 text-[10px] font-semibold tabular-nums text-primary">{leadPct}%</span>
            </div>
          )}
          {!expanded && !lead && <span className="ml-auto" />}
        </button>

        {/* 展开态：有任务才占高度；空态只留一行摘要，不再撑出大片空白 */}
        {expanded && canExpand && (
          <div className={cn('border-t border-border/60 px-2', list.length > 0 ? 'max-h-52 overflow-y-auto py-1.5' : 'py-1')}>
            {list.length === 0 ? (
              <div className="flex items-center gap-2 px-1 py-0.5 text-[10px] text-muted-foreground">
                <CheckCircle2 className="h-3 w-3 shrink-0 text-success/60" strokeWidth={2} />
                <span className="truncate">
                  {doneCount > 0
                    ? `本次会话已完成 ${doneCount} 项，任务记录已自动清理`
                    : '暂无传输任务'}
                </span>
                {doneCount > 0 && (
                  <Button variant="ghost" size="sm" className="ml-auto h-5 shrink-0 gap-1 px-1.5 text-[10px]" onClick={doClear}>
                    <Broom className="h-3 w-3" strokeWidth={1.9} />
                    清除计数
                  </Button>
                )}
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  {list.map((t) => (
                    <TransferRow
                      key={t.id}
                      task={t}
                      speed={speeds[t.id] ?? 0}
                      onCancel={doCancel}
                      onRetry={doRetry}
                    />
                  ))}
                </div>
                {settledCount > 0 && (
                  <div className="mt-1.5 flex justify-end">
                    <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-[10px] text-muted-foreground" onClick={doClear}>
                      <Broom className="h-3 w-3" strokeWidth={1.9} />
                      清除已结束
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}

/** 单个任务行：状态色标 + 文件名/路径 + 进度 + 速度/ETA + 操作按钮 */
function TransferRow({
  task,
  speed,
  onCancel,
  onRetry,
}: {
  task: TransferTask;
  speed: number;
  onCancel: (id: string) => void;
  onRetry: (t: TransferTask) => void;
}) {
  const { id, direction, status } = task;
  const up = direction === 'upload';
  const src = up ? task.localPath : task.remotePath;
  const dst = up ? task.remotePath : task.localPath;
  const pct = pctOf(task);
  const isActive = status === 'active' || status === 'queued';
  const isError = status === 'error';
  const isCancelled = status === 'cancelled';

  /** 状态行的图标与文案（图标用 lucide 组件，避免 Icon 注册表名不匹配） */
  const statusMeta = isActive
    ? { Icon: Loader2, text: up ? '上传中' : '下载中', cls: 'text-primary' }
    : status === 'done'
      ? { Icon: CheckCircle2, text: '完成', cls: 'text-success' }
      : isError
        ? { Icon: AlertTriangle, text: '失败', cls: 'text-destructive' }
        : isCancelled
          ? { Icon: X, text: '已取消', cls: 'text-muted-foreground' }
          : { Icon: ArrowLeftRight, text: '排队中', cls: 'text-muted-foreground' };
  const StatusIcon = statusMeta.Icon;

  return (
    <div
      className={cn(
        'rounded-lg border px-2.5 py-1.5',
        isError ? 'border-destructive/30 bg-destructive/5' : 'border-border/70 bg-card',
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded-md',
            up ? 'bg-primary/10 text-primary' : 'bg-success/10 text-success',
          )}
        >
          {up ? <Upload className="h-3.5 w-3.5" strokeWidth={1.9} /> : <Download className="h-3.5 w-3.5" strokeWidth={1.9} />}
        </span>
        <div className="min-w-0 flex-1">
          {/* 文件名：Tooltip 显示完整路径（替代原生 title，不遮挡其它内容） */}
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="block truncate text-[11px] font-medium leading-tight text-foreground">
                {pathLeaf(src)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[420px] text-[10px]">
              <div className="break-all">{src}</div>
              <div className="mt-0.5 text-muted-foreground">→ {dst}</div>
            </TooltipContent>
          </Tooltip>
          <span className={cn('flex items-center gap-1 text-[10px] leading-tight', statusMeta.cls)}>
            <StatusIcon className={cn('h-2.5 w-2.5', isActive && 'animate-spin')} strokeWidth={2} />
            {statusMeta.text}
          </span>
        </div>
        <span className="shrink-0 text-[12px] font-semibold tabular-nums text-primary">{pct}%</span>
        {/* 操作：进行中=取消；失败/取消=重试 */}
        {isActive && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => onCancel(id)} aria-label="取消传输">
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-[10px]">取消传输</TooltipContent>
          </Tooltip>
        )}
        {(isError || isCancelled) && task.connId && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => onRetry(task)} aria-label="重试">
                <RotateCw className="h-3.5 w-3.5" strokeWidth={2} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-[10px]">重试</TooltipContent>
          </Tooltip>
        )}
      </div>
      {/* 进度条：失败红色、取消灰色、其它主题色 */}
      {!isError && !isCancelled && (
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-secondary">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-200"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {/* 详情行：大小 / 速度 / 剩余时间；失败显示原因 */}
      <div className="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-muted-foreground">
        {isError ? (
          <span className="min-w-0 flex-1 truncate text-destructive" title={task.error}>
            {task.error ?? '传输失败'}
          </span>
        ) : (
          <span className="truncate">
            {formatSize(task.transferred)} / {formatSize(task.total)}
          </span>
        )}
        {isActive && (
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {speed > 0 && <span className="font-medium text-foreground/80">{up ? '↑' : '↓'} {formatSize(speed)}/s</span>}
            {speed > 0 && task.total > task.transferred && (
              <span>剩余 {formatDuration((task.total - task.transferred) / speed)}</span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/** 取路径最后一段（过滤尾部斜杠产生的空段）。macOS 拖入的文件夹路径常以 / 结尾。 */
function pathLeaf(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

function pctOf(t: TransferTask): number {
  return t.total ? Math.min(100, Math.round((t.transferred / t.total) * 100)) : 0;
}

function formatSize(n: number): string {
  if (!n) return '0B';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}M`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)}G`;
}

/** 秒数转可读剩余时间 */
function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  if (seconds < 60) return `${Math.ceil(seconds)}秒`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)}分`;
  return `${Math.floor(seconds / 3600)}时${Math.ceil((seconds % 3600) / 60)}分`;
}
