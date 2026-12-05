import { useCallback, useEffect, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import type { editor as MonacoEditor } from 'monaco-editor';
import { usePrefs } from '@renderer/store/prefsStore';
import { api } from '@renderer/api';
import { monacoLanguageOfPath, monacoThemeOf, setupMonaco, EDITOR_EXTRAS } from '@renderer/editor/monaco-setup';
import { Button } from '@renderer/components/ui/button';
import { FileIcon } from '@renderer/components/common/FileIcon';
import { Icon } from '@renderer/components/common/icons';

// 模块级初始化（幂等）：与 NacosConfigEditor 一致，避免渲染期副作用
setupMonaco();

/** 保存状态展示文案 / 配色 / 圆点（与 VSCode 标签页状态语义一致） */
const STATUS = {
  saving: { label: '保存中…', cls: 'text-primary', dot: 'bg-primary animate-pulse' },
  dirty: { label: '未保存', cls: 'text-warning', dot: 'bg-warning' },
  saved: { label: '已同步', cls: 'text-muted-foreground', dot: 'bg-success' },
} as const;

/**
 * 远端文件编辑器（Monaco = VSCode 同款内核）。
 *
 * - 凡 SSH 能打开的文件都走本编辑器：按文件名自动识别语言（nginx.conf / Dockerfile /
 *   shell / yaml / json / sql / 各类源码…），无匹配时纯文本，不影响打开。
 * - 主题跟随「设置 → 外观 → 配色方案」；Ctrl/⌘+S 写回远端。
 * - Monaco 资源全部本地打包（worker 已在 monaco-setup 挂好），离线可用。
 *
 * @since 0.4.0
 */

export function RemoteFileEditor({
  connectionId,
  path,
  onSaved,
}: {
  connectionId: string;
  path: string;
  /** 保存成功后回调（通知父组件刷新 SFTP 列表） */
  onSaved?: (path: string) => void;
}) {
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const onSaveRef = useRef<(() => void) | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [size, setSize] = useState(0);
  /** 原始内容（判断是否改动） */
  const originalRef = useRef('');
  const fileName = path.split('/').filter(Boolean).pop() ?? path;
  const language = monacoLanguageOfPath(path);
  const themeName = usePrefs((s) => s.prefs.theme);
  const fontSize = usePrefs((s) => s.prefs.fontSize);

  // 加载远端内容（切换连接/路径时重建内容；key 也绑定 path 强制新 model）
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .readTextFile(connectionId, path)
      .then((r) => {
        if (!alive) return;
        originalRef.current = r.content;
        setContent(r.content);
        setSize(r.size);
        setDirty(false);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError((e as Error).message);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [connectionId, path]);

  // 保存（Ctrl/⌘+S 或工具条按钮）
  const doSave = useCallback(async () => {
    const ed = editorRef.current;
    if (!ed || saving) return;
    const text = ed.getValue();
    if (text === originalRef.current) {
      setDirty(false);
      return;
    }
    setSaving(true);
    try {
      await api.writeTextFile(connectionId, path, text);
      originalRef.current = text;
      setDirty(false);
      onSavedRef.current?.(path);
    } catch (e) {
      setError(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  }, [connectionId, path, saving]);
  onSaveRef.current = () => void doSave();

  // Monaco 挂载：注册 Ctrl/⌘+S（优先于编辑器默认命令）
  const handleMount = useCallback<OnMount>((ed, monaco) => {
    editorRef.current = ed;
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.();
    });
    ed.onDidChangeModelContent(() => {
      setDirty(ed.getValue() !== originalRef.current);
    });
  }, []);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-[12px] text-muted-foreground">
        <div className="max-w-md text-center">
          <div className="mb-2 text-destructive">无法打开文件</div>
          <div className="text-muted-foreground">{error}</div>
          <div className="mt-3 break-all text-[11px] text-muted-foreground">{path}</div>
        </div>
      </div>
    );
  }

  if (loading) {
    return <div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">正在加载远端文件…</div>;
  }

  return (
    <div className="flex h-full flex-col">
      {/* 工具条：左=文件标识，右=元信息/状态/保存（视觉分层，对齐 VSCode 编辑器头） */}
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-muted/25 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileIcon name={fileName} isDir={false} className="h-4 w-4" />
          <span className="truncate text-[13px] font-medium text-foreground" title={path}>
            {fileName}
          </span>
          <span className="shrink-0 rounded border border-border/70 bg-background px-1.5 py-px font-mono text-[10px] text-muted-foreground">
            {language}
          </span>
        </div>
        {(() => {
          const st = saving ? STATUS.saving : dirty ? STATUS.dirty : STATUS.saved;
          return (
            <div className="flex shrink-0 items-center gap-3">
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {size > 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`}
              </span>
              <span className="h-4 w-px bg-border" />
              <span className={`flex items-center gap-1.5 text-[11px] ${st.cls}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                {st.label}
              </span>
              <Button
                variant={dirty && !saving ? 'default' : 'outline'}
                size="sm"
                onClick={() => void doSave()}
                disabled={!dirty || saving}
                className="h-7 gap-1.5 px-2.5 text-[11px]"
                title="保存回远端（Ctrl/⌘+S）"
              >
                <Icon name="save" className="h-3 w-3" strokeWidth={1.8} />
                保存
              </Button>
            </div>
          );
        })()}
      </div>
      {/* Monaco：key 绑 path，切文件时用新 model，避免撤销栈串台 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Editor
          key={`${connectionId}:${path}`}
          height="100%"
          language={language}
          theme={monacoThemeOf(themeName)}
          value={content}
          onMount={handleMount}
          options={{
            ...EDITOR_EXTRAS,
            fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
            fontSize,
            lineHeight: Math.round(fontSize * 1.45),
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            automaticLayout: true,
            tabSize: 2,
            renderLineHighlight: 'line',
            smoothScrolling: true,
            wordWrap: 'off',
          }}
          loading={<div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">编辑器加载中…</div>}
        />
      </div>
    </div>
  );
}
