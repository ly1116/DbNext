import { useCallback, useRef } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import type { editor } from 'monaco-editor';
import { usePrefs } from '@renderer/store/prefsStore';
import { monacoLanguageOf, monacoThemeOf, setupMonaco, EDITOR_EXTRAS } from '@renderer/editor/monaco-setup';

// 模块加载即初始化 worker / loader / 语言 / 主题（只执行一次）
setupMonaco();

/**
 * 配置内容编辑器 —— Monaco Editor（VSCode 同款内核）。
 *
 * - 语法高亮按配置类型自动切换（yaml / json / xml / html / properties / toml）；
 * - 支持 Minimap、折叠、括号配对着色、查找替换、多光标等 VSCode 原生能力；
 * - Ctrl/Cmd + S 触发父组件保存（与「保存」按钮一致）；
 * - 主题跟随「设置 → 外观 → 配色方案」，字号跟随全局设置；
 * - 内容由父组件受控，外部切换配置时由 @monaco-editor/react 原地更新 model，保留撤销栈。
 */
export function NacosConfigEditor({ value, type, dataId, readOnly, onChange, onSave }: {
  value: string;
  type: string;
  dataId: string;
  readOnly?: boolean;
  onChange?: (v: string) => void;
  /** Ctrl/Cmd + S 保存回调（不传则只拦截浏览器默认保存框） */
  onSave?: () => void;
}) {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  const theme = usePrefs((s) => s.prefs.theme);
  const fontSize = usePrefs((s) => s.prefs.fontSize);
  const language = monacoLanguageOf(type, dataId);

  const handleMount = useCallback<OnMount>((ed, monaco) => {
    editorRef.current = ed;
    // 覆盖浏览器默认保存对话框，走应用保存流程
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.();
    });
  }, []);

  return (
    <div className="min-h-0 flex-1 overflow-hidden">
      <Editor
        height="100%"
        language={language}
        theme={monacoThemeOf(theme)}
        value={value}
        loading={<div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">加载编辑器…</div>}
        onMount={handleMount}
        onChange={(v) => {
          if (!readOnly) onChangeRef.current?.(v ?? '');
        }}
        options={{
          ...EDITOR_EXTRAS,
          readOnly: !!readOnly,
          domReadOnly: !!readOnly,
          automaticLayout: true,
          fontSize,
          fontFamily: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
          lineHeight: Math.round(fontSize * 1.65),
          tabSize: 2,
          insertSpaces: true,
          detectIndentation: false,
          minimap: { enabled: true, renderCharacters: false, maxColumn: 80 },
          lineNumbers: 'on',
          lineNumbersMinChars: 3,
          glyphMargin: false,
          folding: true,
          showFoldingControls: 'mouseover',
          // 关闭当前行高亮：之前「all」会把高亮铺满整行含行号区，
          // 一旦主题色解析失败就会出现刺眼色块（曾表现为整行红底）。
          renderLineHighlight: 'none',
          // 关闭语言服务校验装饰（红/黄波浪线与行侧标记），配置语法问题
          // 仍由顶部「校验」按钮给出明确提示，避免在只读查看时误判为错误。
          renderValidationDecorations: 'off',
          renderWhitespace: 'selection',
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          cursorBlinking: 'smooth',
          bracketPairColorization: { enabled: true },
          guides: { indentation: true, bracketPairs: false },
          padding: { top: 8, bottom: 8 },
          scrollbar: {
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
            useShadows: false,
          },
          overviewRulerBorder: false,
          wordWrap: 'off',
          contextmenu: true,
          fixedOverflowWidgets: true,
        }}
      />
    </div>
  );
}
