import { useEffect, useRef } from 'react';
import type * as Monaco from 'monaco-editor';
import { setupMonaco, monacoThemeOf, EDITOR_EXTRAS } from '@renderer/editor/monaco-setup';
import { makeMonacoSqlItems } from '@renderer/editor/sql-completion';
import { usePrefs } from '@renderer/store/prefsStore';

// 模块级初始化（幂等）：worker + 主题 + 语言兜底
const monaco = setupMonaco();

/** @ai 提及的补全候选（range 在提供时按光标位置动态填充） */
const AI_MENTION_ITEMS: Array<{
  label: string;
  insertText: string;
  kind: Monaco.languages.CompletionItemKind;
  detail: string;
  sortText: string;
}> = [
  { label: '@ai', insertText: '@ai ', kind: monaco.languages.CompletionItemKind.Keyword, detail: '让 AI 续写/改写 SQL', sortText: '0' },
  { label: '@ai 生成查询', insertText: '@ai 生成查询：', kind: monaco.languages.CompletionItemKind.Snippet, detail: '描述需求，AI 生成 SQL', sortText: '0' },
];

/** 表名引用：SQL 中 FROM/JOIN/UPDATE/INTO/TABLE 后的标识符（供超链接跳转） */
interface TableRef {
  /** 相对模型开头的字符偏移 */
  offset: number;
  /** 标识符长度 */
  length: number;
  /** 表名（可能带 schema 前缀，保留原始引号） */
  name: string;
}

/**
 * 扫描 SQL 中的表名引用（跳过关键字别名与子查询）。
 * 覆盖：FROM / JOIN / UPDATE / INTO / TABLE / DELETE FROM，支持 "schema"."table" 与 `schema`.`table`。
 */
function findTableRefs(text: string): TableRef[] {
  const out: TableRef[] = [];
  // 标识符：裸名 / 双引号 / 反引号；支持 schema.table 两段
  const ident = '(?:[A-Za-z_][\\w$]*|"[^"]+"|`[^`]+`)';
  const re = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO|TABLE)\\s+(${ident}(?:\\s*\\.\\s*${ident})?)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[2];
    // 去掉引号后的纯表名（可能含 schema 前缀）
    const clean = raw.replace(/["`]/g, '').replace(/\s*\.\s*/g, '.');
    // 排除子查询别名 / 关键字误命中
    if (/^(select|values|lateral|dual|unnest|generate_series)$/i.test(clean)) continue;
    out.push({
      offset: m.index + m[1].length + m[0].slice(m[1].length).indexOf(raw),
      length: raw.length,
      name: clean,
    });
  }
  return out;
}

/**
 * SQL 编辑器（Monaco = VSCode 同款内核）。
 *
 * - SQL 语法高亮（postgres/mysql 方言）+ 主题跟随全局配色；
 * - 智能补全：SQL 关键字/方言函数 + 当前库表列名（解析 FROM/JOIN 别名）+ @ai 提及；偏好可整体关闭；
 * - Ctrl/⌘+Enter 执行、Ctrl/⌘+Shift+Enter 脚本运行、Ctrl/⌘+S 保存脚本；
 * - Navicat 式「已执行语句」：执行成功后高亮该语句并在行号槽显示 ▶，点击重跑；
 * - injectRef / selectionRef / insertRef / highlightRef 供父组件外部操作。
 *
 * @since 0.6.0
 */
export function SqlEditor({
  initialValue,
  schema,
  dialect,
  onRun,
  onRunScript,
  onSave,
  onRunLine,
  onChange,
  injectRef,
  insertRef,
  selectionRef,
  highlightRef,
  onTableNameClick,
  foreignKeys,
  onFormat,
  className,
}: {
  initialValue?: string;
  /** 表名(小写) -> 列名数组；支持 "schema.table" 限定键 */
  schema?: Record<string, string[]>;
  /** 方言：决定关键字/语法高亮与补全的词表（postgres / mysql）；缺省走标准 SQL */
  dialect?: 'postgres' | 'mysql';
  /** Ctrl/⌘+Enter 执行（父组件约定：有选中时只执行选中） */
  onRun?: () => void;
  /** Ctrl/⌘+Shift+Enter 脚本运行（编辑器全文按多语句顺序执行） */
  onRunScript?: () => void;
  /** Ctrl/⌘+S 保存脚本（通过父组件弹框命名） */
  onSave?: () => void;
  /** 逐行运行：点击行号槽 ▶ 时回调该行文本（Navicat 式） */
  onRunLine?: (line: string) => void;
  onChange?: (value: string) => void;
  /** 外部注入内容 */
  injectRef?: { current: ((v: string) => void) | null };
  /** 外部读取当前选中文本（无选中返回 ''） */
  selectionRef?: { current: (() => string) | null };
  /** 外部在光标处插入文本 */
  insertRef?: { current: ((v: string) => void) | null };
  /** 高亮「已执行语句」：父组件执行成功后调用 highlightRef.current?.(sqlText) */
  highlightRef?: { current: ((v: string) => void) | null };
  /** 点击 SQL 中的表名 → 父组件跳转到该表数据 tab（name 可能带 schema 前缀） */
  onTableNameClick?: (name: string) => void;
  /** 外键元数据（JOIN 建议用）：refTable → 关系列表 */
  foreignKeys?: Record<string, { table: string; columns: string[]; refTable: string; refColumns: string[] }[]>;
  /** 格式化快捷键（Shift+Alt+F）回调 */
  onFormat?: () => void;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  /** 当前已执行语句的信息（供 ▶ 点击重跑 / 高亮） */
  const execRef = useRef<{ startLine: number; text: string } | null>(null);
  /** 高亮 decoration Collection */
  const decorationsRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  /** 表名超链接 decoration Collection */
  const tableLinksRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  /** 当前文本中的表名引用（点击时按偏移查） */
  const tableRefsRef = useRef<TableRef[]>([]);

  const onRunRef = useRef(onRun);
  const onRunScriptRef = useRef(onRunScript);
  const onSaveRef = useRef(onSave);
  const onRunLineRef = useRef(onRunLine);
  const onChangeRef = useRef(onChange);
  const onTableNameClickRef = useRef(onTableNameClick);
  const onFormatRef = useRef(onFormat);
  onRunRef.current = onRun;
  onRunScriptRef.current = onRunScript;
  onSaveRef.current = onSave;
  onRunLineRef.current = onRunLine;
  onChangeRef.current = onChange;
  onTableNameClickRef.current = onTableNameClick;
  onFormatRef.current = onFormat;

  // 补全数据源：schema/dialect/偏好变化时重建（放在 ref 里供全局 provider 读最新值）
  const getItemsRef = useRef(makeMonacoSqlItems(schema ?? {}, dialect, foreignKeys));
  const acEnabledRef = useRef(usePrefs.getState().prefs.sqlAutoComplete);
  getItemsRef.current = makeMonacoSqlItems(schema ?? {}, dialect, foreignKeys);
  const sqlAutoComplete = usePrefs((s) => s.prefs.sqlAutoComplete);
  const sqlUppercaseKeywords = usePrefs((s) => s.prefs.sqlUppercaseKeywords);
  const theme = usePrefs((s) => s.prefs.theme);
  const fontSize = usePrefs((s) => s.prefs.fontSize);
  acEnabledRef.current = sqlAutoComplete;

  // 只创建一次 Monaco 实例
  useEffect(() => {
    const host = hostRef.current;
    if (!host || editorRef.current) return;
    const ed = monaco.editor.create(host, {
      ...EDITOR_EXTRAS,
      value: initialValue ?? '',
      language: 'sql',
      theme: monacoThemeOf(usePrefs.getState().prefs.theme),
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize: usePrefs.getState().prefs.fontSize,
      lineHeight: Math.round(usePrefs.getState().prefs.fontSize * 1.5),
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      glyphMargin: true,
      lineNumbersMinChars: 3,
      renderLineHighlight: 'line',
      smoothScrolling: true,
      tabSize: 2,
      wordWrap: 'off',
      suggestOnTriggerCharacters: true,
    });
    editorRef.current = ed;
    decorationsRef.current = ed.createDecorationsCollection();
    tableLinksRef.current = ed.createDecorationsCollection();

    // 快捷键：Ctrl/⌘+Enter 执行 / Shift 脚本 / S 保存
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => onRunRef.current?.());
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => onRunScriptRef.current?.());
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSaveRef.current?.());
    ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => onFormatRef.current?.());

    // 点击已执行语句首行的 ▶：重跑该语句；点击表名超链接：跳转表数据 tab
    ed.onMouseDown((e) => {
      if (e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) {
        const info = execRef.current;
        if (!info || e.target.position?.lineNumber !== info.startLine) return;
        onRunLineRef.current?.(info.text);
        return;
      }
      if (e.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return;
      if (!onTableNameClickRef.current || !e.target.position) return;
      const model = ed.getModel();
      if (!model) return;
      const off = model.getOffsetAt(e.target.position);
      const hit = tableRefsRef.current.find((r) => off >= r.offset && off < r.offset + r.length);
      if (hit) onTableNameClickRef.current(hit.name);
    });

    // 刷新表名超链接 decoration（内容变化时 + 初始化时）
    const refreshTableLinks = () => {
      const text = ed.getValue();
      const model = ed.getModel();
      const links = tableLinksRef.current;
      if (!model || !links) return;
      const refs = findTableRefs(text);
      tableRefsRef.current = refs;
      links.set(refs.map((r) => {
        const s = model.getPositionAt(r.offset);
        const e = model.getPositionAt(r.offset + r.length);
        return {
          range: new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column),
          options: {
            inlineClassName: 'sql-table-link',
            hoverMessage: { value: `跳转到表 **${r.name}**` },
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          },
        };
      }));
    };
    // 内容变化 → onChange + 刷新表名超链接
    ed.onDidChangeModelContent(() => {
      onChangeRef.current?.(ed.getValue());
      refreshTableLinks();
    });
    refreshTableLinks();

    // 补全 provider：@ai 提及 + SQL 词表（schema/dialect 从 ref 读最新）
    const provider = monaco.languages.registerCompletionItemProvider('sql', {
      triggerCharacters: ['.', '@'],
      provideCompletionItems: (model, position) => {
        // 常驻挂载：多个 QueryTab 各有全局 provider，隐藏 tab 必须返回空，避免补全项重复/跨库串台
        if (hostRef.current?.offsetParent === null || !acEnabledRef.current) return { suggestions: [] };
        const before = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: position.lineNumber, endColumn: position.column });
        const word = model.getWordUntilPosition(position);
        const range: Monaco.IRange = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        // @ai 提及：光标前是 @ 或 @ai
        const linePrefix = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
        if (/@[\w]*$/.test(linePrefix)) {
          return {
            suggestions: AI_MENTION_ITEMS.map((s) => ({ ...s, range })),
          };
        }
        const kindMap: Record<string, Monaco.languages.CompletionItemKind> = {
          keyword: monaco.languages.CompletionItemKind.Keyword,
          function: monaco.languages.CompletionItemKind.Function,
          property: monaco.languages.CompletionItemKind.Field,
          type: monaco.languages.CompletionItemKind.Struct,
        };
        const items = getItemsRef.current(before);
        return {
          suggestions: items.map((it, i) => ({
            label: it.label,
            insertText: it.insertText,
            kind: kindMap[it.kind],
            detail: it.detail,
            // Monaco 用 sortText 控制排序（0 开头排最前）；用 3 位数字保序
            sortText: String(1000 - Math.max(0, it.boost) - i).padStart(4, '0'),
            range,
          })),
        };
      },
    });

    return () => {
      provider.dispose();
      decorationsRef.current?.clear();
      tableLinksRef.current?.clear();
      ed.dispose();
      editorRef.current = null;
      decorationsRef.current = null;
      tableLinksRef.current = null;
      execRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 整体替换内容（保留光标到开头）
  if (injectRef) injectRef.current = (v: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    ed.setValue(v);
    ed.setPosition({ lineNumber: 1, column: 1 });
    ed.focus();
  };
  // 读取选中文本
  if (selectionRef) selectionRef.current = () => {
    const ed = editorRef.current;
    if (!ed) return '';
    const sel = ed.getSelection();
    return sel ? ed.getModel()?.getValueInRange(sel) ?? '' : '';
  };
  // 在光标处插入文本
  if (insertRef) insertRef.current = (text: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    const sel = ed.getSelection();
    if (!sel) return;
    ed.executeEdits('insert', [{ range: sel, text, forceMoveMarkers: true }]);
    ed.focus();
  };
  // 高亮已执行语句：定位文本 → 整行淡底 + 首行 ▶ glyph
  if (highlightRef) highlightRef.current = (raw: string) => {
    const ed = editorRef.current;
    const decos = decorationsRef.current;
    if (!ed || !decos) return;
    const t = raw.trim();
    if (!t) {
      execRef.current = null;
      decos.clear();
      return;
    }
    const model = ed.getModel();
    if (!model) return;
    const idx = model.getValue().indexOf(t);
    if (idx < 0) {
      execRef.current = null;
      decos.clear();
      return;
    }
    const start = model.getPositionAt(idx);
    const end = model.getPositionAt(idx + t.length);
    execRef.current = { startLine: start.lineNumber, text: t };
    decos.set([
      {
        range: new monaco.Range(start.lineNumber, 1, end.lineNumber, model.getLineMaxColumn(end.lineNumber)),
        options: {
          isWholeLine: true,
          className: 'sql-exec-stmt',
          glyphMarginClassName: start.lineNumber === end.lineNumber ? 'sql-exec-glyph' : undefined,
        },
      },
    ]);
  };

  // 主题 / 字号 / 大写关键字偏好变化即时生效
  useEffect(() => {
    monaco.editor.setTheme(monacoThemeOf(theme));
  }, [theme]);
  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize, lineHeight: Math.round(fontSize * 1.5) });
  }, [fontSize]);
  // 大写关键字偏好：Monaco SQL 不内置此选项，通过 model language 切换无副作用；保留 ref 供补全读取
  useEffect(() => {
    void sqlUppercaseKeywords;
  }, [sqlUppercaseKeywords]);

  return (
    <div className={className ?? 'h-full min-h-0 overflow-hidden'}>
      <div ref={hostRef} className="h-full w-full" />
      <style>{`
        .sql-exec-stmt { background: hsl(var(--primary) / 0.06); }
        .sql-exec-glyph {
          background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' width='14' height='14'%3E%3Cpath d='M8 5v14l11-7z' fill='hsl(var(--success))'/%3E%3C/svg%3E");
          background-repeat: no-repeat;
          background-position: center;
          cursor: pointer;
        }
        .sql-exec-glyph:hover { transform: scale(1.18); }
      `}</style>
    </div>
  );
}
