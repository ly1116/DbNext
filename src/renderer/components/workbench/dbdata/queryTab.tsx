import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { ContextMenu } from '@renderer/components/common/ContextMenu';
import { api } from '@renderer/api';
import { useConnections } from '@renderer/store/connectionStore';
import { useScriptStore } from '@renderer/store/scriptStore';
import { usePrefs } from '@renderer/store/prefsStore';
import { useAppStore } from '@renderer/store/appStore';
import { useTabVisible } from '@renderer/utils/useTabVisible';
import { Markdown } from '@renderer/components/common/Markdown';
import { SqlEditor } from '@renderer/components/workbench/SqlEditor';
import { ExplainPanel } from './ExplainPanel';
import { extractPlanText, parseExplainTree, parseMysqlTable, type ExplainNode } from './explainParser';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@renderer/components/ui/select";
import { errMsg } from '@renderer/utils/errMsg';
import { format as formatSqlText } from 'sql-formatter';
import { confirmDialog } from '@renderer/components/common/PromptDialog';
import type { QueryColumn, ScriptResult } from '@shared/types';
import { sqlSourceTable, EMPTY_SET_NUM, EMPTY_SET_STR, downloadFile, buildChangeStatements } from './shared';
import { fmtNow, LIMITS, cellCopyText } from './tableTab.utils';
import { FilterInput } from './filterInput';
import { EditableGrid } from './tableTab.grid';
import { ResultChart } from './resultChart';
import { QueryHistoryPanel } from './QueryHistoryPanel';
import { SnippetPanel } from './SnippetPanel';

/** 自动刷新间隔（毫秒），同时用于按钮提示文案 */
const AUTO_REFRESH_MS = 5000;

function QResTab({ label, badge, active, onClick }: { label: string; badge?: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex h-full items-center gap-1.5 border-b-2 px-3 transition-colors ${active ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
    >
      <span>{label}</span>
      {badge && <span className={`rounded-full px-1.5 text-2xs leading-4 ${badge === '!' ? 'bg-destructive/15 text-destructive' : 'bg-secondary text-muted-foreground'}`}>{badge}</span>}
    </button>
  );
}

/**
 * 脚本多结果集的只读网格（DataGrip 式多结果标签）。
 *
 * 复用 EditableGrid 的虚拟滚动/列宽/复制能力，但 editable=false，
 * 且所有编辑相关 props 传空值——脚本结果不支持回写。
 */
function MultiResultGrid({ columns, rows }: { columns: QueryColumn[]; rows: Record<string, unknown>[] }) {
  const displayRows = useMemo(() => rows.map((row, ri) => ({ ri, row })), [rows]);
  return (
    <EditableGrid
      columns={columns}
      pkCols={[]}
      displayRows={displayRows}
      newRows={[]}
      newRowAnchors={[]}
      edits={{}}
      deleted={EMPTY_SET_NUM}
      editing={null}
      selected={null}
      curCol={null}
      selRows={EMPTY_SET_NUM}
      selCols={EMPTY_SET_STR}
      editable={false}
      sort={null}
      onCellDblClick={() => {}}
      onCellChange={() => {}}
      onEditEnd={() => {}}
      onCommitShortcut={() => {}}
      onNewChange={() => {}}
      onCellMouseDown={() => {}}
      onCellMouseEnter={() => {}}
      onHeaderMouseDown={() => {}}
      onHeaderMouseEnter={() => {}}
      onGutterMouseDown={() => {}}
      onGutterMouseEnter={() => {}}
      onSort={() => {}}
      isPg={false}
    />
  );
}

export function QueryTab({ connId, tabId, initialSql, initialDb }: { connId: string; tabId: string; initialSql?: string; /** 初始库/模式（树中选中节点新建查询时携带）：MySQL=库 / PG=库 / Oracle=模式 */ initialDb?: string }) {
  const conn = useConnections((s) => s.connections.find((c) => c.id === connId));
  const openDbTab = useAppStore((s) => s.openDbTab);
  /** 点击 SQL 中的表名 → 打开该表数据 tab */
  const jumpToTable = (raw: string) => {
    const dot = raw.indexOf('.');
    const schemaPart = dot >= 0 ? raw.slice(0, dot) : (activeDbRef.current ?? currentDb ?? '');
    const table = dot >= 0 ? raw.slice(dot + 1) : raw;
    openDbTab({
      id: `t:${connId}:${activeDbRef.current ?? ''}:${schemaPart}:${table}`,
      connId,
      type: 'table',
      db: schemaPart || undefined,
      pgDb: activeDbRef.current ?? undefined,
      table,
      title: table,
    });
  };
  // 常驻挂载：隐藏 tab 的自动刷新/快捷键必须跳过，见 useTabVisible
  const { ref: rootRef, isHidden } = useTabVisible();
  // SQL 持久化：脚本打开带 initialSql > 按标签 ID 恢复本标签内容 > 新标签回退到该连接上次的 SQL
  const lastSqlKey = `dataroost.qsql.conn.${connId}`;
  const tabSqlKey = `dataroost.qsql.tab.${tabId}`;
  const [initSql] = useState(() => {
    try {
      return initialSql ?? localStorage.getItem(tabSqlKey) ?? localStorage.getItem(lastSqlKey) ?? 'SELECT 1;';
    } catch {
      return initialSql ?? 'SELECT 1;';
    }
  });
  const sqlRef = useRef(initSql);
  /** 查询历史条数（完整记录落主进程，这里只留计数用于工具栏徽标） */
  const [historyCount, setHistoryCount] = useState(0);
  /** 历史面板开关 */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 片段面板开关 */
  const [snippetOpen, setSnippetOpen] = useState(false);
  /** 手动事务状态（连接级） */
  const [tx, setTx] = useState<{ active: boolean; kind?: string; db?: string; startedAt?: number }>({ active: false });
  const [txMsg, setTxMsg] = useState<string | null>(null);
  /** run 是 useCallback，tx 用 ref 读最新值避免闭包过期 */
  const txRef = useRef(false);
  useEffect(() => { txRef.current = tx.active; }, [tx.active]);

  /** 连接切换时同步事务状态 */
  useEffect(() => {
    void api.txStatus(connId).then((s) => { setTx(s); txRef.current = s.active; }).catch(() => { setTx({ active: false }); txRef.current = false; });
  }, [connId]);

  const doTxBegin = async () => {
    setTxMsg(null);
    try {
      const s = await api.txBegin(connId, activeDbRef.current ?? undefined);
      setTx(s);
      txRef.current = s.active;
    } catch (e) { setTxMsg(`开启失败：${(e as Error).message}`); }
  };
  const doTxEnd = async (commit: boolean) => {
    setTxMsg(null);
    try {
      if (commit) await api.txCommit(connId);
      else await api.txRollback(connId);
      setTx({ active: false });
      txRef.current = false;
      setTxMsg(commit ? '已提交' : '已回滚');
      setTimeout(() => setTxMsg(null), 2000);
    } catch (e) { setTxMsg(`${commit ? '提交' : '回滚'}失败：${(e as Error).message}`); }
  };
  /** 事务中执行 SQL：走独立 client，结果处理与 runText 对齐 */
  const runInTransaction = async (text: string) => {
    const r = await api.txRun(connId, text);
    setColumns(r.columns);
    setRows(r.rows);
    setHasMore(false);
    setElapsedMs(r.elapsedMs);
    setFetchedAt(fmtNow());
    setIsDml(r.affectedRows !== undefined);
    setLastAffected(r.affectedRows);
    setEdits({});
    setDeleted(new Set());
    setNewRows([]);
    setNewRowAnchors([]);
    setCommitMsg(null);
    setHasRun(true);
    lastSqlRef.current = text;
    setQresTab(r.columns.length > 0 ? 'data' : 'summary');
    setError(null);
    pushHistory(text, true, r.elapsedMs);
    highlightRef.current?.(text);
  };
  /** 打开面板时刷新计数 */
  useEffect(() => {
    void api.listHistory(connId).then((h) => setHistoryCount(h.length)).catch(() => {});
  }, [connId, historyOpen]);
  /** 编辑器内容注入（历史回填） */
  const injectRef = useRef<((v: string) => void) | null>(null);
  /** 编辑器选中文本读取（运行选中）：selectionRef.current?.() 取当前选中，无选中返回 '' */
  const selectionRef = useRef<(() => string) | null>(null);
  /** 高亮「已执行语句」：执行成功后调 highlightRef.current?.(sql)，编辑器给该语句加 ▶ + 圆角盒 */
  const highlightRef = useRef<((v: string) => void) | null>(null);
  /** 编辑器右键菜单位置（运行 / 运行选中） */
  const [sqlMenu, setSqlMenu] = useState<{ x: number; y: number } | null>(null);
  /* —— Ctrl+S 保存脚本：弹框命名 → 存入左侧连接树「脚本」节点 —— */
  const saveScript = useScriptStore((s) => s.save);
  const [saveDlg, setSaveDlg] = useState(false);
  const [scriptName, setScriptName] = useState('');
  const submitSaveScript = () => {
    const name = scriptName.trim();
    if (!name) return;
    saveScript(connId, name, sqlRef.current);
    setSaveDlg(false);
    setScriptName('');
  };
  /** 防抖持久化定时器 */
  const saveTimerRef = useRef<number | null>(null);
  const persistSql = (v: string) => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      try {
        localStorage.setItem(tabSqlKey, v);
        localStorage.setItem(lastSqlKey, v);
      } catch {
        /* 存储满等异常忽略 */
      }
    }, 300);
  };
  /** 历史回填：替换编辑器内容并立即持久化 */
  const setEditorSql = (v: string) => {
    sqlRef.current = v;
    injectRef.current?.(v);
    try {
      localStorage.setItem(tabSqlKey, v);
      localStorage.setItem(lastSqlKey, v);
    } catch {
      /* 忽略 */
    }
  };
  /** 执行成功后记入历史（落盘主进程，按 sql 去重、上限 200 条） */
  const pushHistory = (text: string, ok = true, elapsedMs?: number) => {
    void api.addHistory(connId, text, { ok, elapsedMs })
      .then((h) => setHistoryCount(h.length))
      .catch(() => {});
  };
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [columns, setColumns] = useState<QueryColumn[] | null>(null);
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [isDml, setIsDml] = useState(false);
  /** 当前页码（0 起，真分页；run/筛选/行数限制变更时归零） */
  const [resPage, setResPage] = useState(0);
  /** 当前查询结果总行数（用于「最后一页」精确跳转；null 表示未知） */
  const resTotalRef = useRef<number | null>(null);
  /** 本次结果获取完成时间（状态栏展示，DBeaver 同款） */
  const [fetchedAt, setFetchedAt] = useState('');
  /** 结果集编辑态（单表 SELECT 可编辑，复用表数据页提交逻辑）：edits 以 `${ri}::${col}` 为键 */
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [deleted, setDeleted] = useState<Set<number>>(new Set());
  const [newRows, setNewRows] = useState<Record<string, string>[]>([]);
  /** 新增行锚点：每条新增行对应一个 anchor —— 插入到哪个已存在行（ri）之下；null = 末尾追加 */
  const [newRowAnchors, setNewRowAnchors] = useState<(number | null)[]>([]);
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState<string | null>(null);
  /** 结果集主键列（单表 SELECT 且查到主键时填充，决定结果网格可编辑；多表/JOIN 为空 → 只读） */
  const [pkCols, setPkCols] = useState<string[]>([]);
  /** 脚本运行结果（多语句逐条日志；单条语句仍走普通 run 的网格展示） */
  const [scriptResult, setScriptResult] = useState<ScriptResult | null>(null);
  /** 多结果集：脚本运行中 SELECT 语句的结果网格索引（对应 scriptResult.statements 的下标） */
  const [multiSel, setMultiSel] = useState<number | null>(null);
  /** 脚本产生的多结果集（只包含有 result 的 SELECT 语句） */
  const multiResults = useMemo(
    () => (scriptResult?.statements ?? []).map((s, i) => ({ s, i })).filter((x) => x.s.result),
    [scriptResult],
  );
  /** 结果区页签（Navicat 式）：数据表（网格/语句数据）/ 结果（逐条语句执行表 + 进度条）/ 图表 / 消息 */
  const [qresTab, setQresTab] = useState<'data' | 'summary' | 'chart' | 'message' | 'explain'>('data');
  /** 执行计划可视化：解析后的节点树 + 原文 */
  const [explainNodes, setExplainNodes] = useState<ExplainNode[]>([]);
  const [explainRaw, setExplainRaw] = useState('');
  /** 「结果」页选中的语句序号（点击行 → 「数据表」页展示该语句返回的数据） */
  const [sumSel, setSumSel] = useState<number | null>(null);
  /** 单语句运行的影响行数（DML 时作为「结果」页的返回行展示） */
  const [lastAffected, setLastAffected] = useState<number | undefined>(undefined);
  /** @ai 命令：提问内容与流式回答 */
  const [aiAsked, setAiAsked] = useState<string | null>(null);
  const [aiAnswer, setAiAnswer] = useState('');
  const [aiStreaming, setAiStreaming] = useState(false);
  /** 是否已执行过查询：未执行前隐藏结果区，编辑器占满 */
  const [hasRun, setHasRun] = useState(false);
  const lastSqlRef = useRef('');
  const busyRef = useRef(false);
  /** 结果筛选的包装基准 SQL（用户点「运行」时更新；筛选 = SELECT * FROM (基准) q WHERE 条件，走真实查询） */
  const baseSqlRef = useRef('');
  /** 结果筛选/排序（对齐表数据页筛选卡）：回车 = 包装基准 SQL 走真实查询 */
  const [resWhere, setResWhere] = useState('');
  const [resOrderBy, setResOrderBy] = useState('');
  /** 结果客户端排序（点击表头 asc → desc → 取消） */
  const [resSort, setResSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  /** 导出下拉展开状态（底部状态栏） */
  const [exportOpen, setExportOpen] = useState(false);
  /** 结果行数上限（DBeaver 同款：结果集行数上限，修改后立即重新查询） */
  const [resLimit, setResLimit] = useState<number>(200);
  /** 字段筛选面板展开（结果顶部条「字段筛选」按钮切换；展开后在内容区顶部显示 where/order by 卡） */
  const [showFilter, setShowFilter] = useState(false);
  /** 自动刷新（结果操作栏「自动」按钮切换，定时重跑当前结果页） */
  const [autoRefresh, setAutoRefresh] = useState(false);
  /** 当前选中单元格（只读结果也可点选高亮并显示坐标，对齐表数据页状态栏） */
  const [selCell, setSelCell] = useState<{ ri: number; col: string } | null>(null);
  // 智能提示数据源：表名(小写) -> 列名数组（进入标签页后异步加载一次）
  const [schema, setSchema] = useState<Record<string, string[]> | undefined>(undefined);
  /** JOIN 建议用的外键元数据（schema 就绪后异步拉取，限前 40 张表） */
  const [fkMap, setFkMap] = useState<Record<string, { table: string; columns: string[]; refTable: string; refColumns: string[] }[]> | undefined>(undefined);
  /** 当前库 / 模式下拉：可选项与当前选中项（查询内切换库；MySQL/PG 按库路由连接池，Oracle 用会话语句） */
  const [dbOptions, setDbOptions] = useState<string[]>([]);
  const [currentDb, setCurrentDb] = useState<string | null>(null);
  /** 切库后的实际执行上下文（ref 保证 run/loadMore 拿到最新值；MySQL/PG 路由连接池，Oracle 仍走会话） */
  const activeDbRef = useRef<string | undefined>(undefined);

  /** 外键元数据：JOIN 建议。schema 就绪后拉前 40 张表的外键，失败静默退化 */
  useEffect(() => {
    if (!connId || !schema || Object.keys(schema).length === 0) return;
    let alive = true;
    const names = Object.keys(schema).slice(0, 40);
    void Promise.all(names.map(async (t) => {
      try {
        const fks = await api.listForeignKeys(connId, activeDbRef.current ?? 'public', t, activeDbRef.current ?? undefined);
        return [t.toLowerCase(), fks] as const;
      } catch { return [t.toLowerCase(), []] as const; }
    })).then((pairs) => {
      if (!alive) return;
      const map: Record<string, { table: string; columns: string[]; refTable: string; refColumns: string[] }[]> = {};
      for (const [t, fks] of pairs) {
        if (!fks.length) continue;
        map[t] = fks.map((f) => ({ table: t, columns: f.columns, refTable: f.refTable, refColumns: f.refColumns }));
      }
      if (Object.keys(map).length) setFkMap(map);
    });
    return () => { alive = false; };
  }, [connId, schema]);

  useEffect(() => {
    let alive = true;
    // 携带初始库（树中选中节点 → 新建查询）：直接落到该库/模式，跳过会话当前库探测
    if (initialDb) {
      if (conn?.kind === 'oracle') {
        setCurrentDb(initialDb);
        void api
          .runSql(connId, `ALTER SESSION SET CURRENT_SCHEMA = "${initialDb.replace(/"/g, '""')}"`)
          .catch(() => undefined);
      } else {
        setCurrentDb(initialDb);
        activeDbRef.current = initialDb;
      }
      void api
        .listSchemaColumns(connId, conn?.kind === 'oracle' ? undefined : initialDb)
        .then((m) => {
          if (alive && Object.keys(m).length > 0) setSchema(m);
        })
        .catch(() => undefined);
      api
        .listDatabases(connId)
        .then((opts) => alive && setDbOptions(opts))
        .catch(() => undefined);
      return () => {
        alive = false;
      };
    }
    api
      .listSchemaColumns(connId)
      .then((m) => {
        if (alive && Object.keys(m).length > 0) setSchema(m);
      })
      .catch(() => {
        /* 拉取失败则退化为纯关键字提示 */
      });
    // 库列表（各方言统一 listDatabases：MySQL=库、PG=有 CONNECT 权限的库、Oracle=模式）
    let optsRef: string[] = [];
    api
      .listDatabases(connId)
      .then((opts) => {
        if (!alive) return;
        optsRef = opts;
        setDbOptions(opts);
        // 默认选中当前库 / 模式
        const curSql = conn?.kind === 'mysql'
          ? 'SELECT DATABASE() AS db'
          : conn?.kind === 'postgres'
            ? 'SELECT current_database() AS db'
            : "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS db FROM dual";
        return api.runSql(connId, curSql);
      })
      .then((r) => {
        if (!alive) return;
        // 当前库：会话当前值 → 连接配置里的库 → 下拉第一项（MySQL 未选库时 SELECT DATABASE() 为 null）
        const v = (r && r.rows[0]?.db ? String(r.rows[0].db) : undefined)
          ?? conn?.database ?? optsRef[0] ?? undefined;
        if (v) {
          setCurrentDb(v);
          if (conn?.kind === 'mysql' || conn?.kind === 'postgres') {
            activeDbRef.current = v;
            // 按解析出的库重拉提示数据（初始那次拉的是连接自身库的上下文）
            if (conn.kind === 'postgres' || conn.kind === 'mysql') {
              void api
                .listSchemaColumns(connId, v)
                .then((m2) => {
                  if (alive && Object.keys(m2).length > 0) setSchema(m2);
                })
                .catch(() => {});
            }
          }
        }
      })
      .catch(() => {
        /* 忽略：下拉仍可使用 */
      });
    return () => {
      alive = false;
    };
  }, [connId, conn?.kind, initialDb]);

  /** 切换当前库 / 模式：MySQL/PG 按库路由连接池（无需会话 USE）；Oracle=ALTER SESSION。切换后仅重载提示，不自动执行编辑器内容 */
  const switchDb = async (db: string) => {
    setCurrentDb(db);
    try {
      if (conn?.kind === 'oracle') {
        await api.runSql(connId, `ALTER SESSION SET CURRENT_SCHEMA = "${db.replace(/"/g, '""')}"`);
        activeDbRef.current = undefined;
      } else {
        // MySQL / PostgreSQL：跨库连接池按库名路由（USE 在连接池下只作用于单个连接，不可靠）
        activeDbRef.current = db;
        const m = await api.listSchemaColumns(connId, db);
        if (Object.keys(m).length > 0) setSchema(m);
      }
    } catch (e) {
      setError(errMsg(e));
    }
  };

  /** 取运行文本：编辑器有选中时只跑选中，否则全文 */
  const pickRunText = () => {
    const sel = (selectionRef.current?.() ?? '').trim();
    return sel || (sqlRef.current || '').trim();
  };

  /** 提取 AI 回答中的 SQL：```sql 代码块优先（多个拼接），无代码块退化为整段文本 */
  const extractSql = (text: string) => {
    const blocks = [...text.matchAll(/```(?:sql)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1].trim());
    return blocks.length ? blocks.join('\n\n') : text.trim();
  };

  /** 执行前安全检查（设置 → 数据库）：只读模式拦截 + 危险 SQL 确认；返回 null 表示放行，返回字符串表示被拦截/取消 */
  const safetyGate = async (text: string): Promise<string | null> => {
    const prefs = usePrefs.getState().prefs;
    if (prefs.readOnlyMode && !/^\s*(select|with|show|desc|describe|explain|use|set)\b/i.test(text)) {
      return '只读模式已开启：禁止执行非查询语句（可在 设置 → 数据库 中关闭）。';
    }
    if (prefs.dangerousSqlConfirm) {
      const noWhere = /^\s*(update|delete)\b/i.test(text) && !/\bwhere\b/i.test(text);
      const destructive = /^\s*(drop|truncate)\b/i.test(text);
      if (noWhere || destructive) {
        if (!(await confirmDialog({
          title: '检测到高危 SQL',
          description: '无 WHERE 的 UPDATE/DELETE 或 DROP/TRUNCATE，确定执行吗？',
          okText: '执行',
          danger: true,
        }))) {
          return '已取消执行。';
        }
      }
    }
    return null;
  };

  /** 查询超时包装（设置 → 数据库 → 查询超时；0 = 不限制）；onTimeout 用于触发底层查询取消 */
  const withTimeout = <T,>(p: Promise<T>, sec: number, onTimeout?: () => void): Promise<T> => {
    if (sec <= 0) return p;
    let h!: ReturnType<typeof setTimeout>;
    return Promise.race([
      p,
      new Promise<never>((_, rej) => {
        h = setTimeout(() => {
          try { onTimeout?.(); } catch { /* 忽略取消失败 */ }
          rej(new Error(`查询超时（${sec} 秒）`));
        }, sec * 1000);
      }),
    ]).finally(() => clearTimeout(h)) as Promise<T>;
  };

  /** 一键格式化当前 SQL（优先格式化选中文本，否则整段编辑器内容；语法非法时静默忽略，不破坏原内容） */
  const formatSql = () => {
    const raw = (selectionRef.current?.().trim() || sqlRef.current || '').trim();
    if (!raw) return;
    const lang = conn?.kind === 'postgres' ? 'postgresql' : conn?.kind === 'mysql' ? 'mysql' : 'sql';
    try {
      const pretty = formatSqlText(raw, { language: lang, keywordCase: 'upper', tabWidth: 2 });
      injectRef.current?.(pretty);
    } catch {
      /* 语法不合法时保持原样 */
    }
  };

  /**
   * 识别文本中的 @ai 提及（不再要求全文开头，SQL 与 @ai 混写、@ai 独占一行均可触发）。
   * 返回剔除 @ai 记号后的指令文本；无 @ai 或剔完为空返回 null。
   */
  const extractAiInstruction = (text: string): string | null => {
    if (!/@ai\b/i.test(text)) return null;
    const instruction = text.replace(/@ai\b/gi, ' ').trim();
    return instruction || null;
  };

  /** @ai 命令：指令交给 AI（带连接上下文，模型可调用 run_sql_query 查真实数据），流式回答展示在结果区 */
  const runAi = async (instruction: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setLoading(true);
    setError(null);
    setScriptResult(null);
    setMultiSel(null);
    setAiAsked(instruction);
    setAiAnswer('');
    setAiStreaming(true);
    let answer = '';
    const offChunk = api.onAiChunk((d) => {
      answer += d;
      setAiAnswer(answer);
    });
    const offDone = api.onAiDone(() => {
      offChunk();
      offDone();
      setAiStreaming(false);
      busyRef.current = false;
      setLoading(false);
    });
    try {
      // AI 上下文表清单数量由偏好控制（token 消耗）
      const limit = Math.max(1, usePrefs.getState().prefs.aiContextTables);
      const tableKeys = schema ? Object.keys(schema).slice(0, limit) : [];
      const dbLine = conn?.kind === 'oracle' ? undefined : activeDbRef.current;
      const context = tableKeys.length
        ? [`当前${dbLine ? `库「${dbLine}」` : ''}包含的表：${tableKeys.join('、')}`]
        : undefined;
      await api.aiAsk(
        [{ id: `u-${Date.now().toString(36)}`, role: 'user', content: instruction, ts: Date.now() }],
        context,
        undefined,
        conn ? { id: connId, label: `${conn.name}（${conn.host}）`, kind: conn.kind, db: dbLine } : undefined,
      );
    } catch (e) {
      offChunk();
      offDone();
      setAiStreaming(false);
      busyRef.current = false;
      setLoading(false);
      setAiAnswer((prev) => prev || `错误：${errMsg(e)}`);
    }
  };

  /** 执行指定 SQL 文本（运行 / 运行选中 / 解释计划 共用链路：@ai / 安全检查 / 超时取消 / 结果网格 / 历史） */
  const runText = async (text: string, opts?: { noHistory?: boolean; lim?: number }) => {
    if (busyRef.current) return;
    // @ai 命令：交给 AI 生成 / 解答（Ctrl+Enter 同样触发；@ai 可出现在文本任意位置）
    const ai1 = extractAiInstruction(text);
    if (ai1) {
      await runAi(ai1);
      return;
    }
    // 只读模式 / 危险 SQL 确认（设置 → 数据库）
    const blocked = await safetyGate(text);
    if (blocked) {
      setError(blocked);
      return;
    }
    busyRef.current = true;
    setLoading(true);
    setError(null);
    setScriptResult(null);
    setMultiSel(null);
    setAiAsked(null);
    setHasRun(true);
    lastSqlRef.current = text;
    setResPage(0);
    setSelCell(null);
    try {
      const prefs = usePrefs.getState().prefs;
      const lim = opts?.lim ?? resLimit;
      // 手动事务模式：走独立 client 执行，不走分页（事务内数据量可控）
      if (txRef.current) {
        await runInTransaction(text);
        return;
      }
      const r = await withTimeout(
        api.runSqlPaged(connId, text, 0, lim, conn?.kind === 'oracle' ? undefined : activeDbRef.current),
        prefs.queryTimeoutSec,
        () => { void api.cancelQuery(connId, conn?.kind === 'oracle' ? undefined : activeDbRef.current).catch(() => {}); },
      );
      // 结果集行数上限：超出截断并停止继续分页加载
      const max = prefs.maxResultRows;
      const rows = max > 0 && r.result.rows.length > max ? r.result.rows.slice(0, max) : r.result.rows;
      setColumns(r.result.columns);
      setRows(rows);
      // 行数上限：仅当已显示行数达到上限（截断生效）时停止继续分页加载
      setHasMore(max > 0 && rows.length >= max ? false : r.hasMore);
      setElapsedMs(r.result.elapsedMs);
      setFetchedAt(fmtNow());
      setIsDml(r.result.affectedRows !== undefined);
      setLastAffected(r.result.affectedRows);
      // 结果集可编辑判定：单表 SELECT（非写操作、无 JOIN/UNION/多表）且能取到主键 → 可编辑；否则只读
      setEdits({});
      setDeleted(new Set());
      setNewRows([]);
      setNewRowAnchors([]);
      setCommitMsg(null);
      const srcTbl = sqlSourceTable(text);
      const isWrite = r.result.affectedRows !== undefined;
      const singleSelect =
        !isWrite &&
        /^\s*select/i.test(text.trim()) &&
        !/(join|union|from\s+\S+\s*,\s*\S+)/i.test(text) &&
        srcTbl !== 'query_result';
      if (singleSelect) {
        const dot = srcTbl.indexOf('.');
        const schemaPart = dot >= 0 ? srcTbl.slice(0, dot) : (activeDbRef.current ?? currentDb ?? '');
        const tblPart = dot >= 0 ? srcTbl.slice(dot + 1) : srcTbl;
        try {
          const cols = await api.listColumns(connId, schemaPart, tblPart);
          setPkCols(cols.filter((c) => c.key === 'PRI').map((c) => c.name));
        } catch {
          setPkCols([]);
        }
      } else {
        setPkCols([]);
      }
      setSumSel(null);
      // 有数据行 → 「数据表」页；写操作/空结果 → 「结果」页（语句执行表，Navicat 式）
      setQresTab(r.result.rows.length > 0 ? 'data' : 'summary');
      if (!opts?.noHistory) { pushHistory(text, true, r.result.elapsedMs); highlightRef.current?.(text); }
    } catch (e) {
      setError(errMsg(e));
      setColumns(null);
      setRows([]);
      setHasMore(false);
      setSumSel(null);
      setQresTab('summary');
      if (!opts?.noHistory) pushHistory(text, false);
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /** 运行（工具栏 / Ctrl+Enter）：编辑器有选中时只跑选中，否则全文 */
  const run = async () => {
    if (busyRef.current) return;
    const text = pickRunText();
    if (text) {
      baseSqlRef.current = text; // 结果筛选的包装基准（用户手动运行 = 重置筛选基准）
      setResWhere('');
      setResOrderBy('');
      setResSort(null);
      await runText(text);
    }
  };

  /** 运行选中的 SQL（编辑器右键菜单）：只执行当前选中文本，无选中不动作 */
  const runSelection = async () => {
    const sel = (selectionRef.current?.() ?? '').trim();
    if (sel) {
      baseSqlRef.current = sel;
      setResWhere('');
      setResOrderBy('');
      setResSort(null);
      await runText(sel);
    }
  };

  /** 执行计划可视化：EXPLAIN (ANALYZE) → 解析文本 → 树形展示；Vastbase/PG 不保证 FORMAT JSON，走文本兼容 */
  const runExplain = async () => {
    if (busyRef.current) return;
    const text = pickRunText();
    if (!text) return;
    if (conn?.kind === 'oracle') { setError('Oracle 执行计划请用 EXPLAIN PLAN + DBMS_XPLAN 在 SQL 编辑器执行'); setQresTab('message'); return; }
    const stripped = text.replace(/;\s*$/, '').trim();
    const isMy = conn?.kind === 'mysql';
    const explainSql = isMy ? `EXPLAIN ${stripped}` : `EXPLAIN (ANALYZE, COSTS, BUFFERS) ${stripped}`;
    busyRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const r = await withTimeout(
        api.runSql(connId, explainSql, activeDbRef.current),
        usePrefs.getState().prefs.queryTimeoutSec,
        () => { void api.cancelQuery(connId, activeDbRef.current).catch(() => {}); },
      );
      const raw = extractPlanText(r.rows, r.columns);
      setExplainRaw(raw);
      setExplainNodes(isMy ? parseMysqlTable(r.rows) : parseExplainTree(raw));
      setHasRun(true);
      setQresTab('explain');
    } catch (e) {
      // ANALYZE/COSTS 选项不被支持（如 Vastbase 老版本）→ 降级为纯 EXPLAIN 再试
      if (!isMy) {
        try {
          const r = await api.runSql(connId, `EXPLAIN ${stripped}`, activeDbRef.current);
          const raw = extractPlanText(r.rows, r.columns);
          setExplainRaw(raw);
          setExplainNodes(parseExplainTree(raw));
          setHasRun(true);
          setQresTab('explain');
        } catch (e2) { setError(`执行计划失败：${(e2 as Error).message}`); setQresTab('message'); }
      } else { setError(`执行计划失败：${(e as Error).message}`); setQresTab('message'); }
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /** 脚本运行：编辑器全文按语句切分（识别字符串/注释/$$ 引用）逐条顺序执行，遇错停止；结果区显示逐条日志 */
  const runScriptAll = async () => {
    if (busyRef.current) return;
    const text = (sqlRef.current || '').trim();
    if (!text) return;
    const ai2 = extractAiInstruction(text);
    if (ai2) {
      await runAi(ai2);
      return;
    }
    // 脚本同样过只读/危险确认闸门（按全文判断）
    const blocked = await safetyGate(text);
    if (blocked) {
      setError(blocked);
      return;
    }
    busyRef.current = true;
    setLoading(true);
    setError(null);
    setAiAsked(null);
    setHasRun(true);
    setScriptResult(null);
    setMultiSel(null);
    try {
      const prefs = usePrefs.getState().prefs;
      const r = await withTimeout(api.runScript(connId, text, conn?.kind === 'oracle' ? undefined : activeDbRef.current), prefs.queryTimeoutSec, () => { void api.cancelQuery(connId, conn?.kind === 'oracle' ? undefined : activeDbRef.current).catch(() => {}); });
      setScriptResult(r);
      setSumSel(null);
      // 多结果集：默认选中第一个 SELECT 的结果网格并切到数据表页；没有 SELECT 就保持结果日志页
      const firstData = r.statements.findIndex((s) => !!s.result);
      setMultiSel(firstData >= 0 ? firstData : null);
      setQresTab(firstData >= 0 ? 'data' : 'summary');
      pushHistory(text.replace(/\s+/g, ' ').slice(0, 200), true, r.totalMs);
    } catch (e) {
      setError(errMsg(e));
      setSumSel(null);
      setQresTab('summary');
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /** 导入 SQL 文件：系统对话框选择 .sql → 读取并整体替换编辑器内容（导入后手动运行/脚本运行） */
  const importSqlFile = async () => {
    const p = await api.openDialog({ kind: 'file', title: '导入 SQL 文件' });
    if (!p) return;
    try {
      const content = await api.readFile(p);
      setEditorSql(content);
    } catch (e) {
      setError(`导入失败：${errMsg(e)}`);
    }
  };

  /** 结果筛选/排序应用（对齐表数据页）：SELECT * FROM (基准SQL) q_result WHERE … ORDER BY …，走真实查询；两项可只填其一 */
  const rerunRes = async (w: string, o: string) => {
    const base = baseSqlRef.current.trim();
    if (!base) return;
    await runText(`SELECT * FROM (\n${base}\n) q_result${w ? ` WHERE ${w}` : ''}${o ? ` ORDER BY ${o}` : ''}`, { noHistory: true });
  };

  /** 结果表头点击排序：客户端对已载入行排序（asc → desc → 取消；NULL 恒沉底） */
  const onResSort = (col: string) => {
    setResSort((s) => (s?.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null));
  };

  /** 结果展示行（ri=原始行索引；应用表头排序后的顺序） */
  const resDisplayRows = useMemo(() => {
    const list = rows.map((row, ri) => ({ ri, row }));
    if (!resSort) return list;
    const { col, dir } = resSort;
    const mul = dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const va = a.row[col];
      const vb = b.row[col];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mul;
      return String(va).localeCompare(String(vb), undefined, { numeric: true }) * mul;
    });
  }, [rows, resSort]);

  /** 「结果」页逐条语句执行表：脚本运行 = 每条语句一行；单语句运行 = 一行；失败语句也展示（含错误信息） */
  type SumRow = { index: number; sql: string; ok: boolean; rows?: number; isAffected?: boolean; ms: number; error?: string };
  const summaryRows = useMemo<SumRow[]>(() => {
    if (scriptResult) {
      return scriptResult.statements.map((s) => ({
        index: s.index,
        sql: s.sql,
        ok: s.ok,
        rows: s.rowCount ?? s.affectedRows,
        isAffected: s.rowCount === undefined && s.affectedRows !== undefined,
        ms: s.elapsedMs,
        error: s.error,
      }));
    }
    if (error && lastSqlRef.current) return [{ index: 1, sql: lastSqlRef.current, ok: false, ms: 0, error }];
    if (columns) {
      return [{ index: 1, sql: lastSqlRef.current, ok: true, rows: isDml ? lastAffected : rows.length, isAffected: isDml, ms: elapsedMs }];
    }
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scriptResult, error, columns, isDml, lastAffected, elapsedMs, rows.length]);

  /** 导出当前结果集（CSV / JSON / INSERT / Markdown，均基于已取回行本地生成下载） */
  const exportResult = (kindArg: 'csv' | 'json' | 'insert' | 'md') => {
    setExportOpen(false);
    if (!columns || rows.length === 0) return;
    const tableName = sqlSourceTable(baseSqlRef.current);
    if (kindArg === 'csv') {
      const esc = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
      const lines = [columns.map((c) => esc(c.name)).join(',')];
      for (const r of rows) lines.push(columns.map((c) => { const v = r[c.name]; return v === null || v === undefined ? '' : esc(String(v)); }).join(','));
      downloadFile(`${tableName}.csv`, 'text/csv;charset=utf-8', '\uFEFF' + lines.join('\r\n'));
    } else if (kindArg === 'json') {
      const data = rows.map((r) => {
        const o: Record<string, unknown> = {};
        for (const c of columns) o[c.name] = r[c.name] === undefined ? null : r[c.name];
        return o;
      });
      downloadFile(`${tableName}.json`, 'application/json', JSON.stringify(data, null, 2));
    } else if (kindArg === 'insert') {
      const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
      const lit = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
      const colList = columns.map((c) => q(c.name)).join(', ');
      const stmts = rows.map((r) => `INSERT INTO ${tableName} (${colList}) VALUES (${columns.map((c) => lit(r[c.name])).join(', ')});`);
      downloadFile(`${tableName}_insert.sql`, 'text/sql', stmts.join('\n'));
    } else {
      const row1 = `| ${columns.map((c) => c.name).join(' | ')} |`;
      const sep = `| ${columns.map(() => '---').join(' | ')} |`;
      const body = rows.map((r) => `| ${columns.map((c) => { const v = r[c.name]; return cellCopyText(v, c.dataType); }).join(' | ')} |`);
      downloadFile(`${tableName}.md`, 'text/markdown', [row1, sep, ...body].join('\n'));
    }
  };

  /** 真分页翻页（DBeaver 同款）：按页码整页替换结果集（offset = 页码 × 行数限制） */
  const gotoResPage = async (p: number) => {
    if (busyRef.current || p < 0 || !lastSqlRef.current) return;
    busyRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const prefs = usePrefs.getState().prefs;
      const lim = resLimit;
      const r = await withTimeout(
        api.runSqlPaged(connId, lastSqlRef.current, p * lim, lim, conn?.kind === 'oracle' ? undefined : activeDbRef.current),
        prefs.queryTimeoutSec,
        () => { void api.cancelQuery(connId, conn?.kind === 'oracle' ? undefined : activeDbRef.current).catch(() => {}); },
      );
      const max = prefs.maxResultRows;
      const next = max > 0 && r.result.rows.length > max ? r.result.rows.slice(0, max) : r.result.rows;
      setColumns(r.result.columns);
      setRows(next);
      setHasMore(max > 0 && next.length >= max ? false : r.hasMore);
      setElapsedMs(r.result.elapsedMs);
      setIsDml(r.result.affectedRows !== undefined);
      resTotalRef.current = r.total;
      setResPage(p);
      setSelCell(null);
      setFetchedAt(fmtNow());
    } catch (e) {
      setError(errMsg(e));
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /** 提交结果集编辑（单表 SELECT）：生成并执行 UPDATE/INSERT/DELETE，成功后重查 */
  const commitChanges = async () => {
    if (committing) return;
    const isPg = conn?.kind === 'postgres';
    const isOracle = conn?.kind === 'oracle';
    const q = (id: string) =>
      isPg || isOracle
        ? `"${id.replace(/"/g, '""')}"`
        : `\`${id.replace(/`/g, '``')}\``;
    const baseSql = lastSqlRef.current;
    if (!baseSql || pkCols.length === 0) {
      setCommitMsg('当前结果集不可编辑（非单表或无主键）');
      return;
    }
    const srcTbl = sqlSourceTable(baseSql);
    const dot = srcTbl.indexOf('.');
    const qTable = dot >= 0 ? `${q(srcTbl.slice(0, dot))}.${q(srcTbl.slice(dot + 1))}` : q(srcTbl);
    const stmts = buildChangeStatements({
      q,
      qTable,
      columns: columns ?? [],
      pkCols,
      baseRows: resDisplayRows,
      edits,
      deleted,
      newRows,
      isOracle,
    });
    if (stmts.length === 0) {
      setCommitMsg('没有待提交的改动');
      return;
    }
    setCommitting(true);
    setCommitMsg(null);
    try {
      for (const sql of stmts) {
        await api.runSql(connId, sql, isOracle ? undefined : isPg ? activeDbRef.current ?? undefined : undefined);
      }
      setEdits({});
      setDeleted(new Set());
      setNewRows([]);
      setNewRowAnchors([]);
      setCommitMsg(`已提交 ${stmts.length} 条语句`);
      await runText(baseSql, { noHistory: true });
    } catch (e) {
      setCommitMsg(`提交失败：${errMsg(e)}`);
    } finally {
      setCommitting(false);
    }
  };

  /** 回滚：丢弃所有未提交的编辑/新增/删除 */
  const rollbackChanges = () => {
    setEdits({});
    setDeleted(new Set());
    setNewRows([]);
    setNewRowAnchors([]);
    setCommitMsg(null);
  };

  /** 编辑器高度（可拖拽分隔条调整，默认 45% 面板高、至少 160px） */
  const [editorH, setEditorH] = useState(() => Math.max(160, Math.round(window.innerHeight * 0.45)));
  const editorDragRef = useRef<{ startY: number; startH: number } | null>(null);
  const onSplitMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    editorDragRef.current = { startY: e.clientY, startH: editorH };
    const move = (ev: MouseEvent) => {
      if (!editorDragRef.current) return;
      const max = Math.max(200, window.innerHeight - 320);
      const next = Math.min(max, Math.max(100, editorDragRef.current.startH + (ev.clientY - editorDragRef.current.startY)));
      setEditorH(next);
    };
    const up = () => {
      editorDragRef.current = null;
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const connKindLabel = conn?.kind === 'mysql' ? 'MySQL' : conn?.kind === 'postgres' ? 'PostgreSQL' : conn?.kind === 'oracle' ? 'Oracle' : conn?.kind ?? '';

  // 自动刷新：开启后每 5 秒重跑当前结果页（有查询时）。用 ref 取最新回调/页码，避免每次渲染重建定时器
  const gotoResPageRef = useRef(gotoResPage);
  gotoResPageRef.current = gotoResPage;
  const resPageRef = useRef(resPage);
  resPageRef.current = resPage;
  useEffect(() => {
    if (!autoRefresh) return;
    if (!lastSqlRef.current) return;
    const h = window.setInterval(() => {
      // 常驻挂载：隐藏 tab 继续自动刷新会真实查库并改写隐藏 tab 状态
      if (isHidden()) return;
      void gotoResPageRef.current(resPageRef.current);
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(h);
  }, [autoRefresh]);

  // 关闭 tab 时清理未执行的 SQL 持久化定时器
  useEffect(() => () => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
  }, []);

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col bg-background">
      {/* 顶部工具栏（Navicat 图标式）：左=运行/脚本/格式化/解释/历史/保存；右=连接信息 */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2 text-[length:calc(var(--pref-fs)*0.9)]">
        <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-success" onClick={() => void run()} disabled={loading} title="运行（Ctrl/⌘+Enter）：有选中只跑选中，否则全文">
          <Icon name="play" className="h-3.5 w-3.5" strokeWidth={2.4} />运行
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void runScriptAll()} disabled={loading} title="脚本运行（Ctrl/⌘+Shift+Enter）：全文按语句切分逐条执行">脚本运行</Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={formatSql} disabled={loading} title="格式化 SQL（有选中只格式化选中）">格式化</Button>
        {conn?.kind !== 'oracle' && (
          <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void runExplain()} disabled={loading}>解释计划</Button>
        )}
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => setHistoryOpen(true)} title="查询历史（落盘、可收藏、可回放）">
          历史{historyCount > 0 ? ` (${historyCount})` : ''}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => setSnippetOpen(true)} title="SQL 片段库（变量占位、插入编辑器）">片段</Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => setSaveDlg(true)} title="保存脚本（Ctrl/⌘+S）">保存</Button>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void importSqlFile()} title="导入 SQL 文件">导入</Button>
        <span className="mx-1 h-4 w-px shrink-0 bg-border" />
        {/* 手动事务控制（PG/MySQL）：关闭=自动提交；开启后所有运行走独立事务 client */}
        {conn?.kind !== 'oracle' && (
          <>
            {tx.active ? (
              <>
                <span className="flex shrink-0 items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning" title={`事务开启于 ${tx.startedAt ? new Date(tx.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) : ''}`}>
                  <span className="h-1.5 w-1.5 rounded-full bg-warning" />事务中
                </span>
                <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-success" onClick={() => void doTxEnd(true)} disabled={loading} title="COMMIT：提交事务中的所有改动">提交</Button>
                <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-destructive" onClick={() => void doTxEnd(false)} disabled={loading} title="ROLLBACK：回滚事务中的所有改动">回滚</Button>
              </>
            ) : (
              <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground" onClick={() => void doTxBegin()} disabled={!connId} title="开启手动事务（BEGIN）：之后的 SQL 需显式提交或回滚">开启事务</Button>
            )}
            {txMsg && <span className={`shrink-0 text-2xs ${txMsg.includes('失败') ? 'text-destructive' : 'text-success'}`}>{txMsg}</span>}
          </>
        )}
        <span className="flex-1" />
        {/* 右侧连接信息（Navicat 式） */}
        {conn && (
          <div className="flex shrink-0 items-center gap-2 text-[length:calc(var(--pref-fs)*0.9)]">
            <span className="flex items-center gap-1 rounded border border-border bg-secondary px-1.5 py-0.5 text-foreground">
              <Icon name="database" className="h-3.5 w-3.5" strokeWidth={1.8} />{conn.name}
            </span>
            {dbOptions.length > 0 ? (
              <span className="flex items-center gap-1 rounded border border-border bg-secondary px-1.5 py-0.5 text-foreground">
                <Icon name="database" className="h-3.5 w-3.5" strokeWidth={1.8} />
                <Select value={currentDb ?? undefined} onValueChange={(v) => void switchDb(v)}>
                  <SelectTrigger className="h-6 w-24 border-0 bg-transparent px-1 text-[length:calc(var(--pref-fs)*0.9)]" title="切换当前库 / 模式">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {dbOptions.map((d) => (<SelectItem key={d} value={d}>{d}</SelectItem>))}
                  </SelectContent>
                </Select>
              </span>
            ) : (
              <span className="flex items-center gap-1 text-muted-foreground"><Icon name="database" className="h-3.5 w-3.5" strokeWidth={1.8} />{connKindLabel}</span>
            )}
          </div>
        )}
      </div>

      {/* 编辑器（上块）：行号槽 ▶ = 逐行运行；未执行查询前占满高度 */}
      <div className={`${!hasRun && aiAsked === null ? 'min-h-0 flex-1' : 'shrink-0'} overflow-hidden border-b border-border`} style={!hasRun && aiAsked === null ? undefined : { height: editorH }} onContextMenu={(e) => { e.preventDefault(); setSqlMenu({ x: e.clientX, y: e.clientY }); }}>
        <SqlEditor initialValue={initSql} schema={schema} dialect={conn?.kind === 'postgres' ? 'postgres' : conn?.kind === 'mysql' ? 'mysql' : undefined} onRun={() => void run()} onRunScript={() => void runScriptAll()} onSave={() => setSaveDlg(true)} injectRef={injectRef} selectionRef={selectionRef} highlightRef={highlightRef} onChange={(v) => { sqlRef.current = v; persistSql(v); }} onRunLine={(line) => { const t = line.trim(); if (!t) return; baseSqlRef.current = t; setResWhere(''); setResOrderBy(''); setResSort(null); void runText(t); }} onTableNameClick={jumpToTable} foreignKeys={fkMap} onFormat={formatSql} />
      </div>

      {/* 可拖拽分隔 + 结果区：未执行查询（且无 AI 回答）前整体隐藏，编辑器占满 */}
      {(hasRun || aiAsked !== null) && (
        <>
          {/* 可拖拽分隔（细线，hover 高亮） */}
          <div onMouseDown={onSplitMouseDown} className="group h-1 shrink-0 cursor-row-resize bg-border transition-colors hover:bg-primary" title="拖动调整编辑器高度" />

          {aiAsked !== null ? (
            /* @ai 回答面板 */
            <div className="min-h-0 flex-1 overflow-auto bg-background">
              <div className="p-3">
                <div className="mb-2 flex items-center gap-2 text-[length:calc(var(--pref-fs)*0.9)]">
                  <span className="rounded-md border border-border bg-secondary px-1.5 py-px text-2xs text-secondary-foreground">AI</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={aiAsked}>{aiAsked}</span>
                  {!aiStreaming && aiAnswer && (<>
                    <Button variant="outline" size="sm" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.82)]" onClick={() => setEditorSql(extractSql(aiAnswer))} title="提取回答中的 SQL 替换编辑器内容">填入编辑器</Button>
                    <Button variant="outline" size="sm" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.82)]" onClick={() => { setAiAsked(null); setAiAnswer(''); }}>关闭</Button>
                  </>)}
                </div>
                {aiAnswer ? <Markdown text={aiAnswer} /> : <pre className="whitespace-pre-wrap rounded border border-border bg-background p-2 font-mono text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">{aiStreaming ? '思考中…' : ''}</pre>}
              </div>
            </div>
          ) : (
            /* 结果区（下块，单栏） */
            <div className="flex min-h-0 flex-1 flex-col">
              {/* 结果顶部条：结果标签 + 字段筛选 / DDL */}
              <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2 text-[length:calc(var(--pref-fs)*0.9)]">
                <span className="max-w-[240px] shrink-0 truncate rounded bg-foreground px-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.9)] text-background" title={lastSqlRef.current}>{sqlSourceTable(lastSqlRef.current) !== 'query_result' ? sqlSourceTable(lastSqlRef.current) : '结果'}</span>
                <span className="flex-1" />
                <button className={`rounded px-1.5 py-0.5 transition-colors hover:bg-secondary hover:text-foreground ${showFilter ? 'text-primary' : 'text-muted-foreground'}`} onClick={() => setShowFilter((v) => !v)} title="字段筛选（WHERE / ORDER BY）">字段筛选</button>
                <button className="rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground" onClick={() => { const t = sqlSourceTable(lastSqlRef.current); if (t !== 'query_result') { const ddl = `SHOW CREATE TABLE ${t}`; baseSqlRef.current = ddl; void runText(ddl); } }} title="查看建表 DDL">DDL</button>
                <span className="text-muted-foreground">∨</span>
              </div>

              {/* 结果标签栏 + 右侧操作栏 */}
              <div className="flex h-9 shrink-0 items-center border-b border-border text-[length:calc(var(--pref-fs)*0.9)]">
                <div className="flex h-full">
                  <QResTab label="数据表" badge={scriptResult ? undefined : columns ? String(rows.length) : undefined} active={qresTab === 'data'} onClick={() => setQresTab('data')} />
                  <QResTab label="结果" active={qresTab === 'summary'} onClick={() => setQresTab('summary')} />
                  <QResTab label="图表" active={qresTab === 'chart'} onClick={() => setQresTab('chart')} />
                  <QResTab label="执行计划" active={qresTab === 'explain'} onClick={() => setQresTab('explain')} />
                  <QResTab label="消息" badge={error ? '!' : undefined} active={qresTab === 'message'} onClick={() => setQresTab('message')} />
                  <Select value={String(resLimit)} onValueChange={(v) => { const lim = Number(v); setResLimit(lim); if (lastSqlRef.current) void runText(lastSqlRef.current, { lim }); }}>
                    <SelectTrigger className="h-7 w-20 self-center border-transparent bg-transparent px-1 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground hover:border-border">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {LIMITS.map((l: number) => (<SelectItem key={l} value={String(l)}>{l === 0 ? '全部行' : `${l} 行`}</SelectItem>))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="relative ml-auto flex h-full items-center gap-1 border-l border-border pl-2 pr-2">
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void runExplain()} disabled={loading}>执行计划</Button>
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => setExportOpen((o) => !o)} disabled={!columns || rows.length === 0}>保存结果</Button>
                  {exportOpen && (
                    <div className="absolute left-0 top-full z-50 mt-1 min-w-[150px] rounded-md border border-border bg-background p-1 shadow-xl">
                      {([['csv', 'CSV（Excel 可开）'], ['json', 'JSON 数据'], ['insert', 'INSERT 语句'], ['md', 'Markdown 表格']] as const).map(([k, label]) => (
                        <Button key={k} variant="ghost" size="sm" className="h-7 w-full justify-start px-2.5 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => exportResult(k)}>{label}</Button>
                      ))}
                    </div>
                  )}
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => { if (lastSqlRef.current) void runText(lastSqlRef.current); }} disabled={loading} title="刷新（重跑当前查询）">刷新</Button>
                  <Button size="sm" variant="ghost" className={`h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)] ${autoRefresh ? 'text-primary' : ''}`} onClick={() => setAutoRefresh((v) => !v)} title={`自动刷新（每 ${AUTO_REFRESH_MS / 1000} 秒重跑当前页）`}>自动</Button>
                  <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-success" onClick={() => { setNewRows((a) => [...a, {}]); setNewRowAnchors((an) => [...an, selCell?.ri ?? null]); }} title="新增一行（提交时生成 INSERT，插入到选中行下方）"><Icon name="plus" className="h-3 w-3" strokeWidth={2.4} />新建行</Button>
                  <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-[length:calc(var(--pref-fs)*0.9)] text-destructive" onClick={() => selCell && setDeleted((s) => { const n = new Set(s); n.add(selCell.ri); return n; })} disabled={!selCell} title="删除选中行（提交时生成 DELETE）"><Icon name="trash" className="h-3 w-3" strokeWidth={2} />删除行</Button>
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void commitChanges()} disabled={committing || pkCols.length === 0}>提交</Button>
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={rollbackChanges} title="回滚：丢弃所有未提交改动">回滚</Button>
                  {commitMsg && <span className={`ml-1 shrink-0 text-[length:calc(var(--pref-fs)*0.9)] ${commitMsg.startsWith('提交失败') ? 'text-destructive' : 'text-success'}`}>{commitMsg}</span>}
                </div>
              </div>

              {/* 内容区 */}
              <div className="min-h-0 flex-1 overflow-auto">
                {showFilter && columns && (
                  <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
                    <FilterInput className="flex-[3]" value={resWhere} onChange={setResWhere} onSubmit={() => void rerunRes(resWhere.trim(), resOrderBy.trim())} onClear={() => { setResWhere(''); void rerunRes('', resOrderBy.trim()); }} fields={columns.map((c) => c.name)} keywords={['and', 'or', 'not', 'like', 'in', 'is null', 'is not null', 'between']} placeholder="条件，如 id = 1 and name like '%a%'" title="回车对当前结果追加 WHERE 条件（包装子查询走真实查询）；Esc 或 ✕ 清空恢复全量" label="where" icon={<Icon name="filter" className="h-3.5 w-3.5" strokeWidth={1.8} />} />
                    <FilterInput className="flex-[2]" value={resOrderBy} onChange={setResOrderBy} onSubmit={() => void rerunRes(resWhere.trim(), resOrderBy.trim())} onClear={() => { setResOrderBy(''); void rerunRes(resWhere.trim(), ''); }} fields={columns.map((c) => c.name)} keywords={['asc', 'desc']} placeholder="如 created_at desc, id asc" title="回车对当前结果追加 ORDER BY；Esc 或 ✕ 清空" label="order by" icon={<Icon name="sort" className="h-3.5 w-3.5" strokeWidth={1.8} />} />
                  </div>
                )}
                {qresTab === 'explain' ? (
                  <ExplainPanel nodes={explainNodes} rawText={explainRaw} onClose={() => setQresTab('data')} />
                ) : qresTab === 'chart' ? (
                  columns && rows.length > 0 ? (
                    <ResultChart columns={columns.map((c) => c.name)} rows={rows} />
                  ) : (
                    <div className="p-6 text-center text-[length:calc(var(--pref-fs)*0.95)] text-muted-foreground">执行查询后在此生成图表</div>
                  )
                ) : qresTab === 'message' ? (
                  <div className="p-3 font-mono text-[length:calc(var(--pref-fs)*0.9)]">
                    {error ? <div className="whitespace-pre-wrap text-destructive">{error}</div> : <div className="text-muted-foreground">无消息{elapsedMs > 0 ? ` · 上次执行耗时 ${elapsedMs} ms${fetchedAt ? ` · ${fetchedAt}` : ''}` : ''}</div>}
                  </div>
                ) : qresTab === 'summary' ? (
                  <div className="min-h-0 flex-1 overflow-auto p-3">
                    {summaryRows.length === 0 ? (
                      <div className="text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">执行 SQL 后在此查看逐条语句执行结果</div>
                    ) : (
                      <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]">
                        <thead>
                          <tr className="border-b border-border text-left text-muted-foreground">
                            <th className="w-10 px-2 py-1 font-medium">#</th>
                            <th className="px-2 py-1 font-medium">语句</th>
                            <th className="w-20 px-2 py-1 font-medium">状态</th>
                            <th className="w-16 px-2 py-1 text-right font-medium">行数</th>
                            <th className="w-20 px-2 py-1 text-right font-medium">耗时</th>
                          </tr>
                        </thead>
                        <tbody>
                          {summaryRows.map((s) => (
                            <Fragment key={s.index}>
                              <tr className={`cursor-pointer border-b border-border/50 transition-colors hover:bg-secondary/60 ${sumSel === s.index ? 'bg-secondary' : ''}`} onClick={() => {
                                setSumSel(s.index);
                                // 脚本模式：点有结果集的 SELECT 行 → 跳到多结果集标签；单语句模式 → 普通数据页
                                const si = scriptResult?.statements.findIndex((x) => x.index === s.index) ?? -1;
                                if (scriptResult && si >= 0 && scriptResult.statements[si].result) {
                                  setMultiSel(si);
                                  setQresTab('data');
                                } else if (s.ok && !scriptResult) setQresTab('data');
                              }}>
                                <td className="px-2 py-1 tabular-nums text-muted-foreground">{s.index}</td>
                                <td className="max-w-[420px] truncate px-2 py-1 font-mono" title={s.sql}>{s.sql.replace(/\s+/g, ' ').slice(0, 90)}</td>
                                <td className="px-2 py-1">{s.ok ? <span className="text-success">成功</span> : <span className="text-destructive">失败</span>}</td>
                                <td className="px-2 py-1 text-right tabular-nums">{s.rows ?? '-'}</td>
                                <td className="px-2 py-1 text-right tabular-nums">{s.ms} ms</td>
                              </tr>
                              {!s.ok && s.error && (
                                <tr className="border-b border-border/50 bg-destructive/5">
                                  <td colSpan={5} className="px-2 py-1.5 font-mono text-[length:calc(var(--pref-fs)*0.95)] leading-relaxed text-destructive">
                                    <span className="mr-1 select-none opacity-60">↳</span>{s.error}
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                ) : multiResults.length > 0 && multiSel != null ? (
                  /* 脚本多结果集（DataGrip 式）：顶部结果标签条 + 对应只读网格 */
                  <div className="flex min-h-0 flex-1 flex-col">
                    <div className="flex h-8 shrink-0 items-stretch gap-0.5 overflow-x-auto border-b border-border bg-muted/30 px-1.5">
                      {multiResults.map(({ s, i }) => (
                        <button
                          key={s.index}
                          onClick={() => setMultiSel(i)}
                          title={`第 ${s.index} 条：${s.sql.replace(/\s+/g, ' ').slice(0, 120)}`}
                          className={`flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-[length:calc(var(--pref-fs)*0.9)] transition-colors ${
                            multiSel === i ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          <span>结果 {s.index}</span>
                          <span className="tabular-nums text-muted-foreground">{s.result?.rows.length ?? 0}</span>
                          {s.result?.truncated && <span className="text-warning" title="结果超过 5000 行，仅显示前 5000 行">ⓘ</span>}
                        </button>
                      ))}
                    </div>
                    <div className="min-h-0 flex-1">
                      {multiResults.find((x) => x.i === multiSel)?.s.result ? (
                        <MultiResultGrid
                          columns={multiResults.find((x) => x.i === multiSel)!.s.result!.columns}
                          rows={multiResults.find((x) => x.i === multiSel)!.s.result!.rows}
                        />
                      ) : (
                        <div className="p-3 text-muted-foreground">该语句无结果集</div>
                      )}
                    </div>
                  </div>
                ) : columns ? (
                  /* 数据表页：结果网格，复用表数据页的 EditableGrid */
                  <EditableGrid
                    columns={columns}
                    pkCols={pkCols}
                    displayRows={resDisplayRows}
                    newRows={newRows}
                    newRowAnchors={newRowAnchors}
                    edits={edits}
                    deleted={deleted}
                    editing={null}
                    selected={selCell?.ri ?? null}
                    curCol={selCell?.col ?? null}
                    selRows={EMPTY_SET_NUM}
                    selCols={EMPTY_SET_STR}
                    editable={pkCols.length > 0 && !isDml}
                    sort={resSort}
                    onCellDblClick={() => {}}
                    onCellChange={(ri, col, val) => setEdits((m) => ({ ...m, [`${ri}::${col}`]: val }))}
                    onEditEnd={() => {}}
                    onCommitShortcut={() => { void commitChanges(); }}
                    onNewChange={(i, col, val) => setNewRows((arr) => arr.map((r, idx) => (idx === i ? { ...r, [col]: val } : r)))}
                    onCellMouseDown={(ri, col) => setSelCell({ ri, col })}
                    onCellMouseEnter={() => {}}
                    onHeaderMouseDown={() => {}}
                    onHeaderMouseEnter={() => {}}
                    onGutterMouseDown={() => {}}
                    onGutterMouseEnter={() => {}}
                    onSort={onResSort}
                    isPg={conn?.kind === 'postgres'}
                  />
                ) : (
                  <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">执行 SQL 查看结果（Ctrl/⌘+Enter 运行 · 有选中只跑选中 · Ctrl/⌘+Shift+Enter 脚本运行 · 输入 @ai 提问让 AI 生成或查询）</div>
                )}
              </div>

              {/* 底部状态栏（结果页脚：行数/耗时/SQL/分页/导出） */}
              <div className="flex h-7 shrink-0 items-center gap-3 border-t border-border px-3 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">
                {multiResults.length > 0 && multiSel != null && qresTab === 'data' ? (
                  <>
                    <span className="shrink-0 tabular-nums">共 {multiResults.find((x) => x.i === multiSel)?.s.result?.rows.length ?? 0} 行{multiResults.find((x) => x.i === multiSel)?.s.result?.truncated ? '+（截断）' : ''}</span>
                    <span className="shrink-0 tabular-nums">第 {multiSel + 1} 条 · {multiResults.find((x) => x.i === multiSel)?.s.elapsedMs ?? 0} ms</span>
                  </>
                ) : (
                  <>
                    <span className="shrink-0 tabular-nums">共 {rows.length} 行{hasMore ? '+' : ''}</span>
                    {elapsedMs > 0 && <span className="shrink-0 tabular-nums">{elapsedMs} ms</span>}
                  </>
                )}
                {lastSqlRef.current && <span className="min-w-0 flex-1 truncate font-mono" title={lastSqlRef.current}>{lastSqlRef.current.replace(/\s+/g, ' ').slice(0, 120)}</span>}
                <span className="flex-1" />
                {selCell && <span className="shrink-0 tabular-nums">1 个单元 1 行</span>}
                <span className="shrink-0 tabular-nums">{resLimit === 0 ? '全部行' : `${resLimit} 行/页`}</span>
                <button className="px-1 disabled:opacity-40" onClick={() => void gotoResPage(0)} disabled={loading || resPage === 0} title="第一页">«</button>
                <button className="px-1 disabled:opacity-40" onClick={() => void gotoResPage(resPage - 1)} disabled={loading || resPage === 0} title="上一页">‹</button>
                <span className="min-w-[1.8rem] rounded border border-border bg-background px-1 text-center tabular-nums">{resPage + 1}</span>
                <button className="px-1 disabled:opacity-40" onClick={() => void gotoResPage(resPage + 1)} disabled={loading || !hasMore} title="下一页">›</button>
                <button className="px-1 disabled:opacity-40" onClick={() => void gotoResPage(resTotalRef.current != null ? Math.max(0, Math.floor(resTotalRef.current / Math.max(1, resLimit))) : resPage + 1)} disabled={loading || !hasMore} title="最后一页">»</button>
                <button className="px-1 transition-colors hover:text-foreground disabled:opacity-40" onClick={() => setExportOpen((o) => !o)} disabled={!columns || rows.length === 0}>导出 ⤓</button>
              </div>
            </div>
          )}
        </>
      )}

      {/* 编辑器右键菜单：运行 / 运行选中 / 脚本运行 / 格式化 / 导入 SQL */}
      {sqlMenu && (
        <ContextMenu x={sqlMenu.x} y={sqlMenu.y} onClose={() => setSqlMenu(null)} items={[
          { label: '运行', onClick: () => void run(), disabled: loading },
          { label: '运行选中', onClick: () => void runSelection(), disabled: loading || !(selectionRef.current?.() ?? '').trim() },
          { label: '脚本运行', onClick: () => void runScriptAll(), disabled: loading },
          { separator: true, label: '' },
          { label: '格式化', onClick: formatSql },
          { separator: true, label: '' },
          { label: '导入 SQL', onClick: () => void importSqlFile(), disabled: loading },
        ]} />
      )}

      {/* Ctrl+S 保存脚本弹框 */}
      {saveDlg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={() => setSaveDlg(false)}>
          <div className="w-72 rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <div className="mb-2 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">保存脚本</div>
            <Input autoFocus value={scriptName} onChange={(e) => setScriptName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submitSaveScript(); if (e.key === 'Escape') setSaveDlg(false); }} placeholder="输入脚本名称" className="h-8 bg-background text-[length:calc(var(--pref-fs)*0.9)]" />
            <div className="mt-2 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">同名脚本将覆盖内容 · 保存到左侧连接树「脚本」节点</div>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setSaveDlg(false)}>取消</Button>
              <Button variant="default" size="sm" onClick={() => submitSaveScript()}>保存</Button>
            </div>
          </div>
        </div>
      )}

      <QueryHistoryPanel
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        connId={connId}
        onPick={(sql) => setEditorSql(sql)}
      />
      <SnippetPanel open={snippetOpen} onOpenChange={setSnippetOpen} onInsert={(sql) => setEditorSql(sql)} />
    </div>
  );
}

// downloadFile 已迁移至 ./shared（见 shared.tsx）
