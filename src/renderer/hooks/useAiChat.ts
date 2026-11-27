import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@renderer/api';
import { usePrefs } from '@renderer/store/prefsStore';
import { errMsg } from '@renderer/utils/errMsg';
import type { AiMessage } from '@shared/types';

/** 单会话历史消息上限（防止偏好文件无限膨胀；超出保留最近 N 条） */
const MAX_HISTORY_PER_SESSION = 200;
/** 无连接时的通用会话 key（通用问答历史） */
export const GENERAL_AI_SESSION = '__general__';
/** 深度任务屏幕的固定会话 key（与侧栏按连接的历史隔离） */
export const TASK_AI_SESSION = '__task__';

/**
 * 把 AI 调用抛出的错误转成用户可读、可操作的中文提示。
 * 原始错误形如 `Error invoking remote method 'ai:ask': Error: Connection error.`，
 * 经 errMsg 剥掉 IPC 前缀后，再按已知模式映射为引导性文案，避免把底层技术错误直接暴露给用户。
 */
function friendlyAiError(e: unknown): string {
  const raw = errMsg(e);
  if (/connection error|econn|enotfound|fetch failed|network|timeout/i.test(raw)) {
    return '连接 AI 服务失败：请检查「设置 → AI 助手」中的接口地址（baseURL 是否可达）与网络连通性，并确认 API Key 有效。';
  }
  if (/api key|401|unauthorized|invalid|authentication/i.test(raw)) {
    return 'AI 服务鉴权失败：请检查「设置 → AI 助手」中该模型的 API Key 是否正确。';
  }
  if (/模型|model/i.test(raw)) {
    return `AI 模型配置有误：${raw}`;
  }
  return `AI 请求失败：${raw}`;
}

/** 从持久化偏好读取某会话的历史 */
function loadSession(key: string): AiMessage[] {
  const all = usePrefs.getState().prefs.aiChatHistory;
  return all?.[key] ?? [];
}

/** 写入某会话的历史到持久化偏好（空数组则删除该会话，避免残留空桶） */
function saveSession(key: string, msgs: AiMessage[]): void {
  const all = { ...(usePrefs.getState().prefs.aiChatHistory ?? {}) };
  const trimmed = msgs.length > MAX_HISTORY_PER_SESSION ? msgs.slice(-MAX_HISTORY_PER_SESSION) : msgs;
  if (trimmed.length === 0) delete all[key];
  else all[key] = trimmed;
  usePrefs.getState().patch({ aiChatHistory: all });
}

/**
 * AI 对话共享 hook（真实流式，按会话 key 分桶并持久化）。
 *
 * - 每个 `sessionKey`（通常为连接 id，通用场景用 `__general__`，深度任务用 `__task__`）持有独立历史；
 * - 发送/落盘都写入该会话对应的桶，切换连接即切换显示的历史，互不干扰；
 * - 历史通过 `GeneralPrefs.aiChatHistory` 持久化（与主题/缩放在同一偏好文件，跨重启保留）；
 * - 全局流式事件做了「本侧栏是否正在流式」的守卫，避免被终端 / SQL 编辑器的 AI 询问串扰；
 * - 进行中的回答始终归位到「发起请求的那一会话」，即便期间切换了连接也不会写错桶。
 *
 * @since 0.1.0
 */
export function useAiChat(sessionKey: string = GENERAL_AI_SESSION) {
  const [messages, setMessages] = useState<AiMessage[]>(() => loadSession(sessionKey));
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const draftRef = useRef(''); // 流式累积缓冲（归属发起请求的那一会话）
  const streamingRef = useRef(false); // 镜像 streaming，供全局事件回调判断「是否本侧栏发起」
  const sessionRef = useRef(sessionKey); // 当前正在显示的会话 key
  const activeSessionRef = useRef(sessionKey); // 进行中请求所属会话 key

  // 偏好加载完成后，补一次当前会话的历史（避免启动时偏好尚未就绪导致漏显既有历史）
  const prefsLoaded = usePrefs((s) => s.loaded);
  useEffect(() => {
    if (prefsLoaded) setMessages(loadSession(sessionRef.current));
  }, [prefsLoaded]);

  // 会话切换：立即加载对应历史（流式在后台继续，done 时归位到发起会话）
  useEffect(() => {
    if (sessionKey === sessionRef.current) return;
    sessionRef.current = sessionKey;
    setDraft('');
    setMessages(loadSession(sessionKey));
  }, [sessionKey]);

  // 全局流式事件：仅当本侧栏自身在流式（streamingRef）时处理，避免被终端/编辑器 AI 询问串扰
  useEffect(() => {
    const offChunk = api.onAiChunk((d: string) => {
      if (!streamingRef.current) return;
      draftRef.current += d;
      if (sessionRef.current === activeSessionRef.current) setDraft(draftRef.current);
    });
    const offDone = api.onAiDone(() => {
      if (!streamingRef.current) return;
      const key = activeSessionRef.current;
      const text = draftRef.current;
      draftRef.current = '';
      streamingRef.current = false;
      setStreaming(false);
      setDraft('');
      if (text) {
        const msg: AiMessage = { id: `a-${Date.now().toString(36)}`, role: 'assistant', content: text, ts: Date.now() };
        saveSession(key, [...loadSession(key), msg]);
        if (sessionRef.current === key) setMessages((m) => [...m, msg]);
      }
    });
    return () => {
      offChunk();
      offDone();
    };
  }, []);

  const send = useCallback(
    async (text: string, context?: string[], modelId?: string, conn?: { id: string; label: string; kind?: string }) => {
      if (streamingRef.current) return;
      const t = text.trim();
      if (!t) return;
      const key = sessionRef.current;
      activeSessionRef.current = key;
      streamingRef.current = true;
      const userMsg: AiMessage = { id: `u-${Date.now().toString(36)}`, role: 'user', content: t, ts: Date.now() };
      const history = [...loadSession(key), userMsg];
      saveSession(key, history);
      setMessages(history);
      setStreaming(true);
      draftRef.current = '';
      setDraft('');
      try {
        await api.aiAsk(history, context, modelId, conn);
      } catch (e) {
        streamingRef.current = false;
        setStreaming(false);
        setDraft('');
        const errMsg: AiMessage = { id: `e-${Date.now().toString(36)}`, role: 'assistant', content: friendlyAiError(e), ts: Date.now() };
        saveSession(key, [...loadSession(key), errMsg]);
        if (sessionRef.current === key) setMessages((m) => [...m, errMsg]);
      }
    },
    [],
  );

  /** 清空当前会话对话（同时清空持久化历史）。 */
  const clear = useCallback(() => {
    if (streamingRef.current) return;
    const key = sessionRef.current;
    draftRef.current = '';
    setDraft('');
    saveSession(key, []);
    setMessages([]);
  }, []);

  return { messages, draft, streaming, send, clear };
}
