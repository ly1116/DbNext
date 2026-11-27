import { useEffect, useMemo, useRef, useState } from 'react';
import { useAiChat } from '@renderer/hooks/useAiChat';
import { useAiModels } from '@renderer/hooks/useAiModels';
import { useConnections } from '@renderer/store/connectionStore';
import { useAppStore } from '@renderer/store/appStore';
import { ModelPicker } from '@renderer/components/common/ModelPicker';
import { Markdown } from '@renderer/components/common/Markdown';
import { Button } from '@renderer/components/ui/button';
import type { AiMessage } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';

/**
 * AI 助手侧栏（真实实现）。
 *
 * 顶部显示上下文（当前选中的连接），中部为对话流（流式），底部为输入框。
 * 发送时把历史交给 `useAiChat` → 主进程 OpenAI 兼容接口流式返回，全部真实，无 mock。
 *
 * 宽度由外层传入（工作台的分隔线可拖拽调整），默认 320px。
 *
 * @since 0.1.0
 */
export function AiSidebar({ width = 320 }: { width?: number }) {
  const [input, setInput] = useState('');
  const { models, defaultId, enabled } = useAiModels();
  const [modelId, setModelId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 当前连接：以「当前实际聚焦的面板」为准 —— 远端文件编辑 > 数据库标签 > 终端标签 > 连接树选中。
  // 这样切到某个连接的表/终端/文件时，AI 上下文随之切换到该连接（而非停留在遗留的 SSH 终端）。
  const activeTerm = useAppStore((s) => s.activeTerm);
  const termTabs = useAppStore((s) => s.termTabs);
  const activeDbTab = useAppStore((s) => s.activeDbTab);
  const dbTabs = useAppStore((s) => s.dbTabs);
  const activeEditor = useAppStore((s) => s.activeEditor);
  const editorTabs = useAppStore((s) => s.editorTabs);
  const selectedId = useConnections((s) => s.selectedId);
  const connections = useConnections((s) => s.connections);
  const ctxConnId =
    (activeEditor ? editorTabs.find((t) => t.id === activeEditor)?.connId : undefined) ??
    (activeDbTab ? dbTabs.find((t) => t.id === activeDbTab)?.connId : undefined) ??
    (activeTerm ? termTabs.find((t) => t.id === activeTerm)?.connId : undefined) ??
    selectedId ??
    null;
  const conn = connections.find((c) => c.id === ctxConnId) ?? null;
  // 会话 key：有连接则用其 id（不同连接各自独立历史），否则通用问答历史
  const sessionKey = conn?.id ?? '__general__';
  const { messages, draft, streaming, send, clear } = useAiChat(sessionKey);
  const isSshConn = conn?.kind === 'ssh' || conn?.kind === 'bastion';
  const isDbConn = conn?.kind === 'mysql' || conn?.kind === 'postgres' || conn?.kind === 'oracle';
  // 数据库连接仅在已连接时开放只读 SQL 工具（未连接无真实会话可执行）
  const dbReady = isDbConn && conn?.status === 'connected';

  // 上下文 + 工具可用的连接（SSH 可执行命令 / 数据库可执行只读 SQL）
  const ctx = conn
    ? [
        `连接: ${conn.kind} ${conn.name}`,
        `主机: ${conn.host}:${conn.port ?? ''}  用户: ${conn.username ?? ''}`,
        `状态: ${conn.status}  环境: ${conn.environment ?? ''}`,
        isSshConn
          ? `可在该 SSH 主机执行命令（df -h / free -m 等）`
          : dbReady
            ? `可对该数据库执行只读 SQL 获取真实数据（SELECT / WITH / SHOW）`
            : isDbConn
              ? '该数据库连接未建立，无法查询真实数据'
              : '该连接非 SSH，无法在主机上执行命令',
      ].filter(Boolean)
    : undefined;
  const aiConn =
    conn && (isSshConn || dbReady)
      ? { id: conn.id, label: `${conn.host}${conn.username ? ` (${conn.username})` : ''}`, kind: conn.kind }
      : undefined;

  // 根据上下文动态生成「建议提问」（空状态点选，预填输入框）
  const suggestions = useMemo(() => {
    if (dbReady) {
      return [
        '解释这张表的结构与字段含义',
        '帮我写一条分页查询',
        '分析这条慢 SQL 并给出优化建议',
      ];
    }
    if (isSshConn) {
      return [
        '查看磁盘与内存使用情况',
        '列出占用 CPU 最高的进程',
        '检查系统日志里的错误',
      ];
    }
    return [
      '如何为 PostgreSQL 大表建索引',
      '解释 SQL 事务的隔离级别',
      '写一段带注释的建表 SQL',
    ];
  }, [dbReady, isSshConn]);

  // 初次拿到模型列表时，默认选中「默认模型」
  useEffect(() => {
    if (modelId === null && defaultId) setModelId(defaultId);
  }, [defaultId, modelId]);

  // 菜单「生成 SQL / 解释这条 SQL / 优化建议」触发的预填提示词，消费后清空
  const aiPrefill = useAppStore((s) => s.aiPrefill);
  const setAiPrefill = useAppStore((s) => s.setAiPrefill);
  useEffect(() => {
    if (aiPrefill) {
      setInput(aiPrefill);
      setAiPrefill(null);
      inputRef.current?.focus();
    }
  }, [aiPrefill, setAiPrefill]);

  const submit = () => {
    const t = input.trim();
    if (!t) return;
    void send(t, ctx, modelId ?? undefined, aiConn);
    setInput('');
  };

  // 点选建议：预填输入框并聚焦，方便用户补充细节点击发送
  const pickSuggestion = (text: string) => {
    setInput(text);
    inputRef.current?.focus();
  };

  const atBottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    atBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, draft, streaming]);

  return (
    <div className="flex shrink-0 flex-col bg-background" style={{ width }}>
      {/* 头部（统一 flex h-10 shrink-0 items-center gap-2 border-b border-border px-4 规范） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/10">
          <SparkIcon />
        </div>
        <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-foreground">AI 助手</span>
        <span className="shrink-0 whitespace-nowrap rounded bg-secondary px-1.5 py-0.5 text-[10px] leading-4 text-muted-foreground">流式</span>
        <div className="min-w-0 flex-1" />
        {messages.length > 0 && !streaming && (
          <button
            onClick={clear}
            className="flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-[10px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            title="清空对话"
          >
            <Icon name="trash" className="h-3 w-3" strokeWidth={1.8} />
            <span className="whitespace-nowrap">清空</span>
          </button>
        )}
        <button
          onClick={() => useAppStore.getState().openOverlay({ kind: 'aitask' })}
          className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-secondary hover:text-foreground"
          title="打开 AI 深度任务（审查 / 生成 / 优化）"
        >
          <span className="whitespace-nowrap">深度任务</span>
        </button>
        <button
          onClick={() => useAppStore.getState().toggleAiSidebar(false)}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
          title="关闭 AI 助手"
          aria-label="关闭 AI 助手"
        >
          <Icon name="close" className="h-3 w-3" strokeWidth={1.8} />
        </button>
      </div>

      {/* 上下文：卡片化，状态点 + 名称 + 主机/用户 + 能力徽标 */}
      <div className="shrink-0 border-b border-border bg-muted/50 px-3 py-2">
        <div className="mb-1 flex items-center gap-1 text-[10px] text-muted-foreground">
          <Icon name="database" className="h-3 w-3" strokeWidth={1.8} />
          <span>上下文</span>
          {(isSshConn || dbReady) && (
            <span className="ml-auto rounded bg-success/15 px-1.5 py-0.5 text-[9px] font-medium text-success">
              {isDbConn ? '可查询数据' : '可操作主机'}
            </span>
          )}
        </div>
        {conn ? (
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${conn.status === 'connected' ? 'bg-success' : 'bg-destructive'}`}
              title={conn.status}
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11px] font-medium text-foreground">{conn.name}</div>
              <div className="truncate text-[10px] text-muted-foreground">
                {conn.host}
                {conn.port ? `:${conn.port}` : ''}
                {conn.username ? ` · ${conn.username}` : ''}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            <Icon name="info" className="h-3 w-3" strokeWidth={1.8} />
            <span>未选中连接，可询问通用问题（选中数据库连接可查询真实数据）</span>
          </div>
        )}
      </div>

      {/* 对话流 */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3 text-[12px]">
        {messages.length === 0 && !draft && (
          <div className="flex flex-col items-center px-2 pt-6 text-center">
            <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-full bg-primary/10">
              <SparkIcon className="h-4 w-4" />
            </div>
            <div className="mb-1 text-[12px] font-medium text-foreground">开始与 AI 助手对话</div>
            <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
              问我任何问题，或先选中一个连接以带入上下文
              {isSshConn || dbReady ? '（已带入当前连接，可查询真实数据）' : '（选中数据库连接可查询真实数据）'}。
            </p>
            <div className="mb-3 rounded-md bg-secondary/60 px-2.5 py-1.5 text-[10px] leading-relaxed text-muted-foreground">
              对话按当前连接分别保存，切换连接即加载对应历史，并已本地留存（重启不丢）。
            </div>
            <div className="flex w-full flex-col gap-1.5">
              {suggestions.map((s) => (
                <button
                  key={s}
                  onClick={() => pickSuggestion(s)}
                  className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-[11px] text-foreground transition-colors hover:border-primary/50 hover:bg-secondary"
                >
                  <Icon name="sparkles" className="h-3 w-3 shrink-0 text-primary" strokeWidth={1.8} />
                  <span className="truncate">{s}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) => (
          <Bubble key={m.id} msg={m} />
        ))}
        {/* 生成中、尚未收到首个 token 时，在对话区内显示「正在思考」气泡（替代原输入框下方的小字） */}
        {streaming && !draft && <ThinkingBubble />}
        {draft && <StreamingBubble text={draft} />}
        <div ref={atBottomRef} />
      </div>

      {/* 输入区 */}
      <div className="shrink-0 border-t border-border p-2.5">
        <div className="rounded-lg border border-border bg-background transition-all focus-within:border-primary">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={3}
            placeholder="问我任何问题…（Enter 发送，Shift+Enter 换行）"
            className="w-full resize-none bg-transparent px-3 py-2 text-[12px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
          />
          <div className="flex items-center gap-2 px-2 pb-2">
            {enabled ? (
              <div className="min-w-0 flex-1">
                <ModelPicker models={models} value={modelId} onChange={setModelId} />
              </div>
            ) : (
              <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">未配置模型</span>
            )}
            <Button
              onClick={submit}
              disabled={streaming || !input.trim()}
              size="icon"
              className="h-7 w-7 shrink-0 rounded-full"
              title={streaming ? '正在生成…' : '发送'}
            >
              <Icon name="arrowUp-2" className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Bubble({ msg }: { msg: AiMessage }) {
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg rounded-tr-sm border border-primary/30 bg-primary/20 px-3 py-2 text-foreground">
          {msg.content}
        </div>
      </div>
    );
  }
  return (
    <div className="group/msg flex gap-2">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
        <SparkIcon className="h-3 w-3" />
      </div>
      <div className="relative flex-1">
        <div className="whitespace-pre-wrap break-words rounded-lg rounded-tl-sm border border-border bg-muted px-3 py-2.5 leading-relaxed text-foreground">
          <Markdown text={msg.content} />
        </div>
        <CopyButton text={msg.content} />
      </div>
    </div>
  );
}

function StreamingBubble({ text }: { text: string }) {
  return (
    <div className="group/msg flex gap-2">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
        <SparkIcon className="h-3 w-3" />
      </div>
      <div className="relative flex-1">
        <div className="whitespace-pre-wrap break-words rounded-lg rounded-tl-sm border border-border bg-muted px-3 py-2.5 leading-relaxed text-foreground">
          <Markdown text={text} />
          <span className="ml-0.5 inline-block animate-pulse">▌</span>
        </div>
        <CopyButton text={text} />
      </div>
    </div>
  );
}

/** 生成中、尚未收到首个 token 时的占位气泡（出现在对话区内，而非输入框下方）。 */
function ThinkingBubble() {
  return (
    <div className="flex gap-2">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-muted">
        <SparkIcon className="h-3 w-3" />
      </div>
      <div className="flex items-center gap-1.5 rounded-lg rounded-tl-sm border border-border bg-muted px-3 py-2.5 text-muted-foreground">
        <span className="inline-flex gap-0.5">
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.3s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.15s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground" />
        </span>
        <span className="text-[11px]">AI 正在思考…</span>
      </div>
    </div>
  );
}

function SparkIcon({ className = 'h-3 w-3' }: { className?: string }) {
  return <Icon name="sparkles" className={`${className} text-primary`} strokeWidth={1.8} />;
}

/** 将文本写入剪贴板：优先 navigator.clipboard（需安全上下文），降级到临时 textarea + execCommand。返回是否成功。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 降级到下面的方案 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** 气泡右上角的复制按钮：点击复制消息原文，复制成功后短暂显示对勾。hover 气泡时显现。 */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const onCopy = async () => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      onClick={onCopy}
      title={copied ? '已复制到剪贴板' : '复制'}
      aria-label={copied ? '已复制' : '复制'}
      className="absolute -top-2.5 right-1 z-10 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground group-hover/msg:opacity-100"
    >
      {copied ? (
        <Icon name="check" className="h-3 w-3 text-success" strokeWidth={2} />
      ) : (
        <Icon name="copy" className="h-3 w-3" strokeWidth={1.8} />
      )}
    </button>
  );
}
