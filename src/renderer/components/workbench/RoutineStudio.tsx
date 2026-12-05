import { Fragment, useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import { setupMonaco, monacoThemeOf, EDITOR_EXTRAS } from '@renderer/editor/monaco-setup';
import { usePrefs } from '@renderer/store/prefsStore';
import { api } from '@renderer/api';
import { ErrorBox } from '@renderer/components/common/States';
import type { DbObjectDef, QueryResult, RoutineDebugState, RoutineParam } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';
import { Button } from '@renderer/components/ui/button';

/**
 * 存储过程 / 函数设计器（对标 DBeaver「过程」页 + PL/SQL Developer 调试）。
 *
 * 三块能力：
 * 1. 定义编辑：CodeMirror + **PL/SQL 自定义语法高亮**（关键字/字符串/注释/绑定变量/数字），
 *    主题跟随配色方案，Ctrl/⌘+S 保存（执行 DDL 重建对象）。
 * 2. 参数化执行：读 ALL_ARGUMENTS 得到形参，按 IN/OUT/INOUT 生成输入表单，
 *    执行后展示 OUT/INOUT 回填值与过程内 DBMS_OUTPUT 的输出。
 * 3. 调试（Oracle DBMS_DEBUG）：单步 / 继续，实时显示**当前行号**与**作用域内变量值**。
 */

// Monaco（VSCode 同款内核）：PL/SQL 语言与主题已在 monaco-setup 注册，模块级初始化幂等
const monaco = setupMonaco();

/* ---------------- 主组件 ---------------- */

export function RoutineStudio({
  connId,
  pgDb,
  schema,
  name,
  kind,
  embedded = false,
}: {
  connId: string;
  pgDb?: string;
  schema: string;
  name: string;
  kind: 'function' | 'procedure' | 'view' | 'mview';
  /** 内嵌在函数浏览器右栏时去掉外层 p-3（由宿主控制留白） */
  embedded?: boolean;
}) {
  const isRoutine = kind === 'function' || kind === 'procedure';
  const isView = kind === 'view' || kind === 'mview';

  const [def, setDef] = useState<DbObjectDef | null>(null);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // 执行
  const [params, setParams] = useState<RoutineParam[]>([]);
  const [args, setArgs] = useState<Record<string, string>>({});
  const [execOut, setExecOut] = useState<{ outputs: Record<string, string | null>; elapsedMs: number; message?: string } | null>(null);
  const [execErr, setExecErr] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  // 调试
  const [debugId, setDebugId] = useState<string | null>(null);
  const [dbg, setDbg] = useState<RoutineDebugState | null>(null);
  const [dbgBusy, setDbgBusy] = useState(false);
  const [dbgErr, setDbgErr] = useState<string | null>(null);

  // 视图预览
  const [preview, setPreview] = useState<QueryResult | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const debugDecosRef = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null);
  const debugLineRef = useRef(0);
  const saveRef = useRef<(() => void) | null>(null);
  const execRef = useRef<(() => void) | null>(null);
  const dbgStartRef = useRef<(() => void) | null>(null);
  const dbgStepRef = useRef<((a: 'step' | 'continue') => void) | null>(null);
  const dbgStopRef = useRef<(() => void) | null>(null);
  const insertTextRef = useRef<((v: string) => void) | null>(null);

  const themeName = usePrefs((s) => s.prefs.theme);
  const fontSize = usePrefs((s) => s.prefs.fontSize);

  /* —— 加载定义 —— */
  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const d = isView ? await api.getViewDefinition(connId, kind, schema, name, pgDb) : await api.getFunctionDefinition(connId, schema, name, pgDb);
      setDef(d);
      setText(d.ddl);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, kind, schema, name, pgDb]);

  /* —— 加载参数元数据 —— */
  useEffect(() => {
    if (!isRoutine) return;
    let alive = true;
    api
      .getRoutineParams(connId, schema, name, pgDb)
      .then((ps) => {
        if (!alive) return;
        setParams(ps.filter((p) => p.mode !== 'RETURN'));
        const init: Record<string, string> = {};
        for (const p of ps) if (p.mode === 'IN' || p.mode === 'INOUT') init[p.name] = '';
        setArgs(init);
      })
      .catch(() => {
        /* 非 Oracle 或无权限：参数表单留空 */
      });
    return () => {
      alive = false;
    };
  }, [connId, schema, name, pgDb, isRoutine, def?.ddl]);

  /* —— Monaco 编辑器实例 —— */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || editorRef.current || loading || error) return;
    const { theme, fontSize } = usePrefs.getState().prefs;
    const ed = monaco.editor.create(host, {
      ...EDITOR_EXTRAS,
      value: text,
      // 视图/物化视图定义是 SQL，过程/函数是 PL/SQL
      language: isRoutine ? 'plsql' : 'sql',
      theme: monacoThemeOf(theme),
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize,
      lineHeight: Math.round(fontSize * 1.5),
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbersMinChars: 3,
      renderLineHighlight: 'line',
      smoothScrolling: true,
      tabSize: 2,
      wordWrap: 'off',
    });
    editorRef.current = ed;
    debugDecosRef.current = ed.createDecorationsCollection();
    ed.onDidChangeModelContent(() => setText(ed.getValue()));

    // 快捷键：Ctrl/⌘+S 保存；F8 启动调试、F10 单步、Shift+F8 继续、Shift+F5 结束
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current?.());
    ed.addCommand(monaco.KeyCode.F8, () => dbgStartRef.current?.());
    ed.addCommand(monaco.KeyCode.F10, () => dbgStepRef.current?.('step'));
    ed.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F8, () => dbgStepRef.current?.('continue'));
    ed.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F5, () => dbgStopRef.current?.());

    insertTextRef.current = (v: string) => {
      const e = editorRef.current;
      if (!e) return;
      const sel = e.getSelection();
      if (!sel) return;
      e.executeEdits('insert', [{ range: sel, text: v, forceMoveMarkers: true }]);
      e.focus();
    };
    return () => {
      debugDecosRef.current?.clear();
      ed.dispose();
      editorRef.current = null;
      debugDecosRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, error, isRoutine]);

  // 主题 / 字号热切换
  useEffect(() => {
    monaco.editor.setTheme(monacoThemeOf(themeName));
  }, [themeName]);
  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize, lineHeight: Math.round(fontSize * 1.5) });
  }, [fontSize]);

  /* —— 操作 —— */
  const save = async () => {
    if (!text.trim() || saving) return;
    setSaving(true);
    setMsg(null);
    try {
      if (isView) {
        // PG 的 OR REPLACE VIEW 不支持改列名 → 走事务性 DROP+CREATE 重建。
        // 先查依赖：有视图/对象依赖本视图时 DROP 会失败，提前明确提示，避免用户困惑。
        let deps: string[] = [];
        try { deps = await api.objectDependents(connId, kind as 'view' | 'mview', schema, name, pgDb || undefined); } catch { /* 查询失败不阻断 */ }
        if (deps.length) {
          throw new Error(`该视图被 ${deps.length} 个对象依赖，重建（DROP+CREATE）会被数据库拒绝：\n${deps.slice(0, 5).join('\n')}${deps.length > 5 ? '\n…' : ''}\n\n请先处理依赖对象再保存。`);
        }
        await api.saveViewDefinition(connId, kind as 'view' | 'mview', schema, name, text, pgDb || undefined);
      } else {
        await api.runSql(connId, text, pgDb || undefined);
      }
      setMsg({ kind: 'ok', text: '已保存（DDL 执行成功，对象已重建）' });
    } catch (e) {
      setMsg({ kind: 'err', text: `保存失败：${(e as Error).message}` });
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = () => void save();

  const exec = async () => {
    if (running) return;
    setRunning(true);
    setExecErr(null);
    setExecOut(null);
    try {
      const r = await api.execRoutine({ connectionId: connId, schema, name, args });
      setExecOut({ outputs: r.outputs, elapsedMs: r.elapsedMs, message: r.message });
    } catch (e) {
      setExecErr((e as Error).message);
    } finally {
      setRunning(false);
    }
  };
  execRef.current = () => void exec();

  const dbgStart = async () => {
    if (dbgBusy || debugId) return;
    setDbgBusy(true);
    setDbgErr(null);
    try {
      const r = await api.debugStart(connId, schema, name, args);
      setDebugId(r.debugId);
      setDbg(r.state);
      applyDebugLine(r.state.line);
    } catch (e) {
      setDbgErr((e as Error).message);
    } finally {
      setDbgBusy(false);
    }
  };
  dbgStartRef.current = () => void dbgStart();

  const dbgStep = async (action: 'step' | 'continue') => {
    if (!debugId || dbgBusy) return;
    setDbgBusy(true);
    setDbgErr(null);
    try {
      const r = await api.debugStep(debugId, action);
      setDbg(r);
      applyDebugLine(r.line);
      if (r.finished) {
        setDebugId(null);
        debugLineRef.current = 0;
      }
    } catch (e) {
      setDbgErr((e as Error).message);
    } finally {
      setDbgBusy(false);
    }
  };
  dbgStepRef.current = (a) => void dbgStep(a);

  const dbgStop = async () => {
    if (!debugId) return;
    try {
      await api.debugStop(debugId);
    } catch {
      /* ignore */
    }
    setDebugId(null);
    setDbg(null);
    debugLineRef.current = 0;
    forceRedraw();
  };
  dbgStopRef.current = () => void dbgStop();

  /** 设置当前执行行：淡黄底 + 左侧强调条，并滚动到可见 */
  const applyDebugLine = (line: number) => {
    debugLineRef.current = line;
    const ed = editorRef.current;
    const decos = debugDecosRef.current;
    if (!ed || !decos) return;
    if (!line || line < 1) {
      decos.clear();
      return;
    }
    const model = ed.getModel();
    if (!model || line > model.getLineCount()) return;
    decos.set([{
      range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
      options: { isWholeLine: true, className: 'plsql-debug-line', linesDecorationsClassName: 'plsql-debug-bar' },
    }]);
    ed.revealLineInCenter(line);
  };
  /** 调试状态变化后强制重绘装饰 */
  const forceRedraw = () => {
    applyDebugLine(debugLineRef.current);
  };

  // 调试会话销毁时释放连接
  useEffect(
    () => () => {
      if (debugIdRef.current) void api.debugStop(debugIdRef.current).catch(() => undefined);
    },
    [],
  );
  const debugIdRef = useRef<string | null>(null);
  debugIdRef.current = debugId;

  const previewData = async () => {
    setPreviewErr(null);
    try {
      setPreview(await api.runSql(connId, `SELECT * FROM "${schema}"."${name}" LIMIT 200`, pgDb || undefined));
    } catch (e) {
      setPreviewErr((e as Error).message);
    }
  };

  const kindLabel = kind === 'function' ? '函数' : kind === 'procedure' ? '存储过程' : kind === 'mview' ? '物化视图' : '视图';
  /** 未保存标记：编辑文本与库内定义不一致 */
  const dirty = !!def && text !== def.ddl;
  /** 代码卡头部签名提示：DDL 首个非空行 */
  const sig = text.split('\n').find((l) => l.trim()) ?? '';
  /** 从 DDL 文本解析展示用元数据（语言/返回类型/易变性/并行），解析不到就不显示 */
  const lang = def?.ddl.match(/\bLANGUAGE\s+['"]?([A-Za-z_][\w$]*)/i)?.[1];
  const retType = def
    ?.ddl.split('\n')
    .find((l) => /\bRETURNS\b/i.test(l))
    ?.replace(/^.*?\bRETURNS\s+(?:SETOF\s+)?/i, '')
    .trim()
    .replace(/\s+(LANGUAGE|PARALLEL|COST|STABLE|IMMUTABLE|VOLATILE|STRICT|SECURITY|NOT|AS)\b.*$/i, '');
  const volat = def?.ddl.match(/\b(VOLATILE|STABLE|IMMUTABLE)\b/i)?.[1];
  const paral = def?.ddl.match(/\bPARALLEL\s+(SAFE|RESTRICTED|UNSAFE)\b/i)?.[1];
  const isSetof = def ? /\bRETURNS\s+SETOF\b/i.test(def.ddl) : false;
  const strict = def?.ddl.match(/\bSTRICT\b|\bRETURNS NULL ON NULL INPUT\b/i)?.[1];
  const security = def?.ddl.match(/\bSECURITY\s+(INVOKER|DEFINER)\b/i)?.[1];

  /** 工具条内容：对象身份 + 属性 + 操作。独立页横贯顶部；内嵌浏览器时收进代码卡头部（三栏顶底对齐等高） */
  const toolbarBody = (
    <>
        <h1 className="text-[length:calc(var(--pref-fs)*0.929)] font-semibold text-foreground">
          <span className="font-medium text-muted-foreground">{schema}.</span>
          {name}
        </h1>
        <span className="rounded-md border border-border px-1.5 py-px text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">{kindLabel}</span>
        <span className="min-w-4 flex-1" />
        {msg && <span className={`shrink-0 text-[length:calc(var(--pref-fs)*0.786)] ${msg.kind === 'err' ? 'text-destructive' : 'text-success'}`}>{msg.text}</span>}
        {dirty && <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.786)] text-warning">● 未保存</span>}
        <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void load()} title="还原为数据库中的当前定义（放弃本地修改）">
          <Icon name="refresh-4" className="h-3.5 w-3.5"  />
          还原
        </Button>
        <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void api.clipboardWrite(text).catch(() => undefined)} title="复制定义文本">
          复制
        </Button>
        {isView && (
          <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void previewData()}>
            预览数据
          </Button>
        )}
        {isRoutine && !debugId && (
          <>
            <Button size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void exec()} disabled={running} title="按右侧参数执行一次">
              ▶ 执行
            </Button>
            <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void dbgStart()} disabled={dbgBusy} title="启动 DBMS_DEBUG 调试（F8）">
              调试
            </Button>
          </>
        )}
        {isRoutine && debugId && (
          <>
            <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] text-warning">● 调试中 第 {dbg?.line ?? 0} 行</span>
            <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void dbgStep('step')} disabled={dbgBusy} title="单步执行一行（F10）">
              单步
            </Button>
            <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void dbgStep('continue')} disabled={dbgBusy} title="运行到下一个断点（Shift+F8）">
              继续
            </Button>
            <Button variant="outline" size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void dbgStop()} title="结束调试并释放连接（Shift+F5）">
              结束
            </Button>
          </>
        )}
        <Button size="sm" className="h-7 shrink-0 text-[12px]" onClick={() => void save()} disabled={saving} title="执行 DDL 重建对象（Ctrl/⌘+S）">
          {saving ? '保存中…' : '执行（保存定义）'}
        </Button>
    </>
  );

  /** 编辑器宿主：加载/错误态占位，就绪后挂 CodeMirror */
  const editorHost = error ? (
    <div className="p-3">
      <ErrorBox message={error} onRetry={() => void load()} />
    </div>
  ) : loading ? (
    <div className="p-3 text-[length:calc(var(--pref-fs)*0.857)] text-muted-foreground">加载定义…</div>
  ) : (
    <>
      <div ref={hostRef} className="min-h-0 flex-1" />
      <style>{`
        .plsql-debug-line { background: rgba(234, 179, 8, 0.16); }
        .plsql-debug-bar { background: hsl(var(--warn)); width: 3px !important; margin-left: 3px; }
      `}</style>
    </>
  );

  /** 右信息卡：过程 = 参数 + 执行结果 + 调试变量；视图 = 数据预览 */
  const infoCard = (isRoutine || preview || previewErr) && (
    <div className="flex min-w-[330px] max-w-[430px] flex-1 flex-col overflow-hidden rounded-[10px] border border-border bg-background shadow-sm">
      <div className="min-h-0 flex-1 overflow-y-auto">
            {/* 参数：表格版（名称 / 类型 / 方向 / 默认），IN 参数行下附执行输入框 */}
            {isRoutine && (
              <div className="border-b border-border px-3.5 py-2.5">
                <div className="mb-1.5 flex items-baseline gap-2">
                  <span className="text-[length:calc(var(--pref-fs)*0.786)] font-medium text-foreground">参数</span>
                  <span className="text-[10px] tabular-nums text-muted-foreground">{params.length} 个</span>
                  <span className="ml-auto text-[10px] text-muted-foreground">留空 = NULL</span>
                </div>
                {params.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground">无参数（或该连接不支持参数元数据）</div>
                ) : (
                  <table className="w-full table-fixed">
                    <thead>
                      <tr className="border-b border-border text-left text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">
                        <th className="w-[32%] py-1 pr-2 font-normal">名称</th>
                        <th className="w-[38%] py-1 pr-2 font-normal">类型</th>
                        <th className="py-1 font-normal">方向 / 默认</th>
                      </tr>
                    </thead>
                    <tbody>
                      {params.map((p) => (
                        <Fragment key={p.name}>
                          <tr className="border-b border-border/50 align-middle">
                            <td className="max-w-0 truncate py-1 pr-2 font-mono text-[12px] font-medium text-foreground" title={p.name}>
                              {p.name}
                            </td>
                            <td className="max-w-0 truncate py-1 pr-2 font-mono text-[11px] text-muted-foreground" title={p.dataType}>
                              {p.dataType}
                            </td>
                            <td className="py-1">
                              <span className="rounded border border-border px-1 text-[9.5px] font-semibold leading-[14px] text-muted-foreground" title={p.mode}>
                                {p.mode}
                              </span>
                              {p.hasDefault && <span className="ml-1 text-[9.5px] text-muted-foreground">DEFAULT</span>}
                            </td>
                          </tr>
                          {p.mode === 'OUT' ? (
                            <tr className="border-b border-border/50">
                              <td colSpan={3} className="py-1 text-[10px] text-muted-foreground">
                                输出参数，执行后回填
                              </td>
                            </tr>
                          ) : (
                            <tr className="border-b border-border/50">
                              <td colSpan={3} className="py-1">
                                <input
                                  value={args[p.name] ?? ''}
                                  onChange={(e) => setArgs((a) => ({ ...a, [p.name]: e.target.value }))}
                                  onFocus={() => insertTextRef.current?.(p.name)}
                                  placeholder={p.required ? '必填' : '留空 = NULL'}
                                  className="w-full rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground outline-none focus:border-primary"
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 返回 */}
            {isRoutine && retType && (
              <div className="border-b border-border px-3.5 py-2.5">
                <div className="mb-1.5 text-[length:calc(var(--pref-fs)*0.786)] font-medium text-foreground">返回</div>
                <div className="space-y-1">
                  <div className="flex gap-2 text-[11px]">
                    <span className="w-14 shrink-0 text-muted-foreground">类型</span>
                    <span className="min-w-0 break-all font-mono text-foreground">{retType}</span>
                  </div>
                  <div className="flex gap-2 text-[11px]">
                    <span className="w-14 shrink-0 text-muted-foreground">结果集</span>
                    <span className="min-w-0 text-foreground">{isSetof ? '是（返回集合）' : '否（标量函数）'}</span>
                  </div>
                </div>
              </div>
            )}

            {/* 属性：语言 / 易变性 / 并行 / NULL 处理 / 安全声明（从 DDL 解析，解析不到就不显示） */}
            {isRoutine && (lang || volat || paral || strict || security) && (
              <div className="border-b border-border px-3.5 py-2.5">
                <div className="mb-1.5 text-[length:calc(var(--pref-fs)*0.786)] font-medium text-foreground">属性</div>
                <div className="space-y-1">
                  {[
                    ['语言', lang, false],
                    ['易变性', volat?.toUpperCase(), false],
                    ['并行', paral?.toUpperCase(), false],
                    ['NULL 处理', strict ? 'STRICT（入参为 NULL 直接返回 NULL）' : undefined, false],
                    ['安全声明', security?.toUpperCase(), false],
                  ]
                    .filter(([, v]) => !!v)
                    .map(([label, v]) => (
                      <div key={label as string} className="flex gap-2 text-[11px]">
                        <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
                        <span className="min-w-0 break-all font-mono text-foreground">{v as string}</span>
                      </div>
                    ))}
                </div>
              </div>
            )}

            {/* 执行结果：OUT 回填 + DBMS_OUTPUT */}
            {isRoutine && (execErr || execOut) && (
              <div className="border-b border-border px-3.5 py-2.5">
                {execErr && <div className="rounded border border-prod/40 bg-destructive/10 p-1.5 text-[11px] text-destructive">执行失败：{execErr}</div>}
                {execOut && (
                  <div className="rounded border border-ok/30 bg-success/5 p-1.5 text-[11px]">
                    <div className="mb-1 text-success">✓ 执行成功（{execOut.elapsedMs} ms）</div>
                    {Object.keys(execOut.outputs).length > 0 && (
                      <table className="w-full">
                        <tbody>
                          {Object.entries(execOut.outputs).map(([k, v]) => (
                            <tr key={k} className="align-top">
                              <td className="pr-2 font-mono text-muted-foreground">{k}</td>
                              <td className="max-w-[150px] break-all font-mono text-foreground">{v === null ? <i className="text-muted-foreground">NULL</i> : v}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {execOut.message && (
                      <div className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-background/60 p-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">{execOut.message}</div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 调试变量面板 */}
            {isRoutine && (
              <div className="border-b border-border px-3.5 py-2.5">
                <div className="mb-1.5 flex items-baseline gap-2 text-[length:calc(var(--pref-fs)*0.786)]">
                  <span className="font-medium text-foreground">调试 · 变量</span>
                  {debugId && <span className="rounded bg-warn/15 px-1 text-[10px] text-warning">第 {dbg?.line ?? 0} 行</span>}
                </div>
                {dbgErr && <div className="rounded border border-prod/40 bg-destructive/10 p-1.5 text-[11px] text-destructive">调试出错：{dbgErr}</div>}
                {!debugId && !dbgErr && (
                  <div className="text-[11px] leading-relaxed text-muted-foreground">
                    点击「🐛 调试」启动 DBMS_DEBUG 会话，单步执行时可看到每个变量的当前值。
                    <div className="mt-1.5 rounded bg-warn/10 p-1.5 text-[10px] text-warning">
                      提示：过程需以调试权限编译 —— <code className="font-mono">alter {schema}.{name} debug</code>
                    </div>
                  </div>
                )}
                {debugId && dbg && (
                  <>
                    {dbg.finished ? (
                      <div className="rounded border border-ok/30 bg-success/10 p-1.5 text-[11px] text-success">调试已结束（过程执行完毕）</div>
                    ) : dbg.variables.length === 0 ? (
                      <div className="text-[11px] text-muted-foreground">当前作用域无可见变量</div>
                    ) : (
                      <table className="w-full">
                        <tbody>
                          {dbg.variables.map((v) => (
                            <tr key={v.name} className="align-top">
                              <td className="w-[42%] break-all pr-1.5 font-mono text-[11px] text-primary">{v.name}</td>
                              <td className="break-all font-mono text-[11px] text-foreground">
                                {v.value === null ? <i className="text-muted-foreground">NULL</i> : v.value === '' ? <i className="text-muted-foreground">('')</i> : v.value}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    <div className="mt-2 flex gap-1.5 text-[10px] text-muted-foreground">
                      <kbd className="rounded border border-border px-1">F8</kbd> 调试
                      <kbd className="rounded border border-border px-1">F10</kbd> 单步
                      <kbd className="rounded border border-border px-1">Shift+F8</kbd> 继续
                      <kbd className="rounded border border-border px-1">Shift+F5</kbd> 结束
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 视图数据预览 */}
            {(preview || previewErr) && (
              <div className="px-3.5 py-2.5">
                <div className="mb-1.5 text-[length:calc(var(--pref-fs)*0.786)] font-medium text-foreground">数据预览（最多 200 行）</div>
                {previewErr ? <div className="text-[11px] text-destructive">{previewErr}</div> : preview ? <MiniGrid r={preview} /> : null}
              </div>
            )}
      </div>
    </div>
  );

  if (embedded) {
    /* 内嵌浏览器：工具条收进代码卡头部 → 左清单 / 代码卡 / 信息卡 三栏顶底对齐、等高 */
    return (
      <div className="flex min-h-0 min-w-0 flex-1 gap-2.5 overflow-hidden">
        <div className="flex min-w-0 flex-[1.9] flex-col overflow-hidden rounded-[10px] border border-border bg-background shadow-sm">
          <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted px-2.5 py-1.5">{toolbarBody}</div>
          {editorHost}
        </div>
        {infoCard}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden p-3">
      {/* ===== 工具条：对象身份 + 属性 + 操作 ===== */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">{toolbarBody}</div>

      {/* ===== 主体：左定义代码卡 / 右信息卡 ===== */}
      <div className="flex min-h-0 flex-1 gap-2.5">
        {/* 左：定义代码（签名提示条 + 编辑器，收进圆角卡片） */}
        <div className="flex min-w-0 flex-[1.9] flex-col overflow-hidden rounded-[10px] border border-border bg-background shadow-sm">
          {error || loading ? (
            editorHost
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-2.5 border-b border-border bg-muted px-3 py-1.5 text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">
                <span className="truncate font-mono" title={sig}>
                  {sig}
                </span>
              </div>
              {editorHost}
            </>
          )}
        </div>
        {infoCard}
      </div>
    </div>
  );
}

/** 极简结果网格（侧栏窄，列自适应 + 横向滚动） */
function MiniGrid({ r }: { r: QueryResult }) {
  return (
    <div className="overflow-x-auto text-[11px]">
      <table className="w-full border-collapse">
        <thead>
          <tr>
            {r.columns.map((c) => (
              <th key={c.name} className="border-b border-border px-1.5 py-1 text-left font-medium text-muted-foreground" title={c.dataType}>
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {r.rows.slice(0, 200).map((row, i) => (
            <tr key={i} className="odd:bg-secondary/40">
              {r.columns.map((c) => (
                <td key={c.name} className="max-w-[140px] truncate border-b border-border px-1.5 py-0.5 font-mono text-foreground" title={String(row[c.name] ?? '')}>
                  {row[c.name] === null ? <i className="text-muted-foreground">NULL</i> : String(row[c.name])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {r.rowCount > 200 && <div className="mt-1 text-[10px] text-muted-foreground">共 {r.rowCount} 行，仅显示前 200 行</div>}
    </div>
  );
}
