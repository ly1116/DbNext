import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { ContextMenu } from '@renderer/components/common/ContextMenu';
import { confirmDialog } from '@renderer/components/common/PromptDialog';
import type { MenuItem } from '@renderer/components/common/ContextMenu';
import { api } from '@renderer/api';
import { useConnections } from '@renderer/store/connectionStore';
import { usePrefs } from '@renderer/store/prefsStore';
import { ErrorBox } from '@renderer/components/common/States';
import { errMsg } from '@renderer/utils/errMsg';
import { downloadFile } from './shared';
import { TBtn } from './usersTab';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import type { DbColumn, DbForeignKey, DbIndex, DbTrigger, QueryColumn, QueryResult } from '@shared/types';
import { LIMITS, cellCopyText, quoteWhereValues, tsvCell, tsvParse, SUB_TABS, buildTableDdl, fmt, sqlVal } from './tableTab.utils';
import type { TableSubTab } from './tableTab.utils';
import {
  ConditionBuilder,
  SortBuilder,
  matchesClientConditions,
  type BuilderField,
  type CondRow,
  type FilterScope,
} from './filterBuilder';
import { parseTableFile } from './importData';
import { EditableGrid, RecordDetailView } from './tableTab.grid';
import { BlobViewer } from './BlobViewer';
import { TableInfoPanel } from './TableInfoPanel';
import { MockDataDialog } from './MockDataDialog';
import { ColumnsView } from './tableTab.columns';
import { IndexListView, ForeignKeyListView, TriggerListView, DdlView, AddIndexDialog, AddForeignKeyDialog, AddTriggerDialog } from './tableTab.schema';

/** 子页签图标映射（v7 精致风：数据/列/索引/外键/触发器/SQL/信息） */
const SUB_TAB_ICONS: Record<string, string> = {
  data: 'table', columns: 'list', indexes: 'key', foreign: 'link',
  triggers: 'bolt', ddl: 'code', info: 'info',
};

export function TableTab({ connId, db, pgDb, table, objectKind }: { connId: string; db?: string; pgDb?: string; table: string; objectKind?: 'table' | 'view' | 'mview' }) {
  const conn = useConnections((s) => s.connections.find((c) => c.id === connId));
  /** 只读模式来自「设置 → 数据库」的全局保护开关，是权限语义；主键有无只影响定位策略 */
  const readOnlyMode = usePrefs((s) => s.prefs.readOnlyMode);
  const isPg = conn?.kind === 'postgres';
  const isOracle = conn?.kind === 'oracle';
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  /** 列属性元数据（属性子页展示：类型/默认值/注释/自增等） */
  const [colMeta, setColMeta] = useState<DbColumn[]>([]);
  /** 表注释（DDL 预览合成 CREATE TABLE 时带上） */
  const [tableComment, setTableComment] = useState<string>('');
  /** 子页切换（Navicat 表设计器：数据 / 列 / 索引 / 外键 / 触发器 / SQL 预览） */
  const [subTab, setSubTab] = useState<TableSubTab>('data');
  /** 行数限制档位 */
  const [limit, setLimit] = useState<number>(200);
  /** 本次获取时间（状态栏展示） */
  const [fetchedAt, setFetchedAt] = useState<string>('');
  /** 主键列名（决定编辑时用什么列定位行，不决定是否只读） */
  const [pkCols, setPkCols] = useState<string[]>([]);
  /** 内联编辑：key=`${行索引}::${列名}` → 用户输入字符串（行索引为原始结果集索引） */
  const [edits, setEdits] = useState<Record<string, string>>({});
  /** 新增行 */
  const [newRows, setNewRows] = useState<Record<string, string>[]>([]);
  /** 新增行锚点：每条新增行对应一个 anchor —— 应插入到哪个已存在行（ri）之下；null = 末尾追加（兼容复制行/粘贴场景） */
  const [newRowAnchors, setNewRowAnchors] = useState<(number | null)[]>([]);
  /** 最新值快照（事件回调里同步读写两数组，保证 newRows 与 newRowAnchors 长度一致） */
  const newRowsRef = useRef(newRows);
  newRowsRef.current = newRows;
  const newRowAnchorsRef = useRef(newRowAnchors);
  newRowAnchorsRef.current = newRowAnchors;
  /** 待删除的基础行索引 */
  const [deleted, setDeleted] = useState<Set<number>>(new Set());
  /** 当前正在编辑的单元格 */
  const [editing, setEditing] = useState<{ ri: number; col: string } | null>(null);
  /** 选中的基础行索引 */
  const [selected, setSelected] = useState<number | null>(null);
  /** 记录视图（选中行后按 Tab 切换：该行竖排为 字段/值 两列） */
  const [detail, setDetail] = useState(false);
  /** 数据网格值单元格右键菜单（{ x, y, 行索引, 列名, 当前值是否为 NULL }） */
  const [gridCellMenu, setGridCellMenu] = useState<{ x: number; y: number; ri: number; col: string; isNull: boolean } | null>(null);
  /** 新增行单元格右键菜单：{ ni = 新增行序号, col = 列名 } */
  const [newCellMenu, setNewCellMenu] = useState<{ x: number; y: number; ni: number; col: string } | null>(null);
  /** 当前单元格所在列（Navicat 风格整列高亮） */
  const [curCol, setCurCol] = useState<string | null>(null);
  /** 多选：拖拽/Shift 选中的基础行集合（矩形选区行范围） */
  const [selRows, setSelRows] = useState<Set<number>>(new Set());
  /** 多选列集合（矩形选区列范围）；与 selRows 共同决定选中矩形块 */
  const [selCols, setSelCols] = useState<Set<string>>(new Set());
  /**
   * 选区是否来自「点表头选整列」。整列选区的 selRows 覆盖所有行仅用于高亮/复制，
   * 不代表用户要删除这些行；删除按钮据此忽略该选区，避免误删整表。
   * 任何单元格框选、整行选择、Ctrl+A 全选都会把它重置为 false。
   */
  const [colOnlySelection, setColOnlySelection] = useState(false);
  /** 拖拽锚点行 / 锚点列 / 拖拽模式（cell 单元格行列矩形、col 整列、row 整行）/ 拖拽中标记 / 多行批量输入缓冲 */
  const anchorRef = useRef<number | null>(null);
  const anchorColRef = useRef<string | null>(null);
  const dragModeRef = useRef<'cell' | 'col' | 'row' | null>(null);
  const draggingRef = useRef(false);
  const bulkTypeBufRef = useRef('');
  const [committing, setCommitting] = useState(false);
  const [commitMsg, setCommitMsg] = useState<string | null>(null);
  /** 筛选栏：WHERE 条件与 ORDER BY。条件统一由可视化构建器生成，应用后显示为可点 chip */
  const [whereCl, setWhereCl] = useState('');
  const [orderByCl, setOrderByCl] = useState('');
  /** 筛选作用域：server=下发数据库重查 / client=只过滤当前已载入行 */
  const [filterScope, setFilterScope] = useState<FilterScope>('server');
  /** 结构化的筛选条件（chip 点击重新编辑时回填；客户端过滤也用它求值） */
  const [whereConds, setWhereConds] = useState<CondRow[]>([]);
  /** 客户端过滤用的条件（与 whereConds 分离：切换作用域后各自保留） */
  const [clientConds, setClientConds] = useState<CondRow[]>([]);
  /** 工具条快捷搜索：在当前结果里全文关键词过滤（独立于结构化条件，可叠加） */
  const [qf, setQf] = useState('');
  /** reload/loadMore 读取最新筛选值（避免闭包拿到旧 state） */
  const filterRef = useRef<{ where: string; orderBy: string }>({ where: '', orderBy: '' });
  /** 排序：点击表头 asc → desc → 取消（与 orderByCl 同步） */
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);
  /** 工具条 chip 显示：是否有生效的条件/排序 */
  const hasWhere = !!(whereCl.trim() || clientConds.length);
  const hasOrder = !!orderByCl.trim();
  /** chip 上显示的简短条件/排序摘要 */
  const whereLabel = filterScope === 'client'
    ? clientConds.map((c) => `${c.field}=${c.value}`).join(' ').slice(0, 40)
    : whereCl.slice(0, 40);
  const orderLabel = orderByCl.slice(0, 40);
  /** 新增索引对话框开关（索引子页） */
  const [addIdxOpen, setAddIdxOpen] = useState(false);
  /** 新增外键对话框开关（外键子页） */
  const [addFkOpen, setAddFkOpen] = useState(false);
  /** 新建触发器对话框开关（触发器子页） */
  const [addTrigOpen, setAddTrigOpen] = useState(false);
  /** 属性子页：结构操作（新增/删除字段）结果提示 */
  const [ddlMsg, setDdlMsg] = useState<string | null>(null);
  /** 视图/物化视图的真实定义（SQL 预览页显示 CREATE VIEW，而非合成 CREATE TABLE） */
  const [viewDdl, setViewDdl] = useState<string | null>(null);
  /** BLOB 查看器：当前查看的单元格值 */
  const [blobCell, setBlobCell] = useState<{ value: unknown; column: string } | null>(null);
  /** 模拟数据生成对话框 */
  const [mockOpen, setMockOpen] = useState(false);
  /**
   * 实际对象类型：优先用 tab 里带的 objectKind；旧 tab（HMR 前打开、没存 objectKind）则探测一次。
   * 探测让旧 tab 也能在 SQL 预览页显示 CREATE VIEW 并提供编辑保存，无需关闭重开。
   */
  const [detectedKind, setDetectedKind] = useState<'table' | 'view' | 'mview' | null>(objectKind ?? null);
  const effKind = objectKind ?? detectedKind;
  /** 设计子页元数据（索引/外键/触发器，懒加载） */
  const [indexes, setIndexes] = useState<DbIndex[]>([]);
  const [fks, setFks] = useState<DbForeignKey[]>([]);
  const [trigs, setTrigs] = useState<DbTrigger[]>([]);
  /** 已懒加载的设计元数据类别（避免重复请求） */
  const [designLoaded, setDesignLoaded] = useState<Set<string>>(new Set());
  const [designLoading, setDesignLoading] = useState(false);
  const [designErr, setDesignErr] = useState<string | null>(null);
  /** 数据网格容器（Ctrl+F 聚焦 where 输入框用） */
  const gridWrapRef = useRef<HTMLDivElement>(null);
  /** 筛选栏 where 输入框（Ctrl+F 聚焦） */
  const whereInputRef = useRef<HTMLInputElement>(null);
  /** 是否还有更多行（翻页「下一页」可用性） */
  const [hasMore, setHasMore] = useState(false);
  /** 当前页码（0 起，真分页；重查/筛选/档位变更时归零） */
  const [tbPage, setTbPage] = useState(0);
  /** 上拉加载进行中（滚动到底自动追加下一页；ref 同步守卫防滚动事件连发重复请求） */
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);

  const baseRows = result?.rows ?? [];
  const columns = result?.columns ?? [];
  /** 可编辑 = 未开启全局只读模式。权限判断与主键无关；数据库会做最终权限校验 */
  const editable = !readOnlyMode;
  /**
   * 定位行的列：有主键用主键；无主键退化为「值稳定的列」。
   * 必须排除 date/time/float/json 等列——它们的驱动原始值可能是 ISO 字符串或带精度差异，
   * 用显示字符串拼 WHERE 会匹配不到行（表现为「改了提交后值变回原样」）。
   * 注意：无主键且所有列都是不稳定类型时只能全用，仍有重复行一并修改的风险（界面已提示）。
   */
  const locatorCols = pkCols.length
    ? pkCols
    : (() => {
        const stable = columns.filter((c) => !/date|time|float|double|numeric|decimal|real|json|blob|text/i.test((c.dataType ?? '').trim())).map((c) => c.name);
        return stable.length ? stable : columns.map((c) => c.name);
      })();
  /** 字段注释映射（来自 listColumns 元数据；网格表头 / 记录视图 hover 展示，无注释的列不在映射内） */
  const colComments = useMemo(
    () => Object.fromEntries(colMeta.filter((c) => c.comment).map((c) => [c.name, c.comment as string])),
    [colMeta],
  );
  /** 可视化筛选/排序构建器的字段清单：结果列 + 元数据里的注释/类型 */
  const builderFields = useMemo<BuilderField[]>(
    () => columns.map((c) => ({
      name: c.name,
      dataType: c.dataType ?? colMeta.find((m) => m.name === c.name)?.dataType,
      comment: colComments[c.name],
    })),
    [columns, colMeta, colComments],
  );
  /** 列名 -> 顺序下标（矩形选区按列序计算 min/max） */
  const colOrder = (name: string) => columns.findIndex((c) => c.name === name);
  /** 当前选区列名（按列序，Tab 分隔，供右键「复制字段名」） */
  const selectorColNames = () => columns.filter((c) => selCols.has(c.name)).map((c) => c.name).join('\t');

  /**
   * 「删除行」的实际目标行：优先取矩形/整行选区 selRows 的全部基础行（选中的是多行时全部解析），
   * 选区为空才回退到单个 selected；已标记删除的不重复加入。
   */
  const deleteRowTargets = useMemo(() => {
    // 纯「选整列」状态：selRows 覆盖所有行只是为高亮/复制，不能当作删除目标，否则一点表头就误删整表。
    if (colOnlySelection) return [];
    const pool = selRows.size > 0 ? [...selRows] : selected != null ? [selected] : [];
    return pool.filter((ri) => baseRows[ri] != null && !deleted.has(ri)).sort((a, b) => a - b);
  }, [colOnlySelection, selRows, selected, baseRows, deleted]);
  const deleteRowLabel = deleteRowTargets.length > 1 ? `删除行 (${deleteRowTargets.length})` : '删除行';

  /** 脏数据计数（编辑 + 新增 + 删除） */
  const dirtyCount = Object.keys(edits).length + newRows.length + deleted.size;

  /** 重查时默认保留当前已加载的行数（避免编辑/提交后把已滚动加载的多页数据截断导致"那一行丢了"）；显式传参（如切换档位）仍用传入值 */
  const reload = async (lim = limit): Promise<QueryResult | null> => {
    setLoading(true);
    setError(null);
    try {
      const { where, orderBy } = filterRef.current;
      const fl = {
        where: quoteWhereValues(where, colMeta) || undefined,
        orderBy: orderBy.trim() || undefined,
      };
      const [res, cols, metas] = await Promise.all([
        // 多取 1 行用于精确判定「是否还有下一页」（避免末页恰好满 limit 行时误判 hasMore）
        api.tableData(connId, db, table, lim + 1, pgDb, 0, fl),
        api.listColumns(connId, db ?? '', table, pgDb),
        api.listObjectsMeta(connId, 'table', db ?? '', pgDb).catch(() => []),
      ]);
      const more = res.rows.length > lim;
      const rows = more ? res.rows.slice(0, lim) : res.rows;
      const trimmed: QueryResult = { ...res, rows, rowCount: rows.length };
      setResult(trimmed);
      setColMeta(cols);
      setTableComment(metas.find((m) => m.name === table)?.comment ?? '');
      setFetchedAt(new Date().toLocaleString('zh-CN', { hour12: false }));
      setPkCols(cols.filter((c) => c.key === 'PRI').map((c) => c.name));
      setHasMore(more);
      setTbPage(0);
      return trimmed;
    } catch (e) {
      setError(errMsg(e));
      return null;
    } finally {
      setLoading(false);
    }
  };

  /** 真分页翻页（DBeaver 同款）：按页码整页替换数据（offset = 页码 × 行数限制）。编辑按行索引缓存，跨页会错位，有未提交改动时禁止翻页 */
  const gotoTbPage = async (p: number) => {
    if (loading || p < 0 || !result || detail) return;
    if (dirtyCount > 0) {
      setCommitMsg('有未提交改动，请先提交或回滚再翻页');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const { where, orderBy } = filterRef.current;
      const res = await api.tableData(connId, db, table, limit + 1, pgDb, p * limit, {
        where: quoteWhereValues(where, colMeta) || undefined,
        orderBy: orderBy.trim() || undefined,
      });
      const more = res.rows.length > limit;
      const rows = more ? res.rows.slice(0, limit) : res.rows;
      setResult({ ...res, rows, rowCount: rows.length });
      setHasMore(more);
      setTbPage(p);
      setSelected(null);
      setCurCol(null);
      setDetail(false);
      setFetchedAt(new Date().toLocaleString('zh-CN', { hour12: false }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };
  /**
   * 上拉加载（无限滚动）：滚动接近底部时按「已载入行数」为 offset 取下一页并追加。
   * 追加不改变既有行索引，编辑/删除缓存不会错位；与底部翻页按钮并存（翻页仍整页替换）。
   */
  const loadMore = async (): Promise<void> => {
    if (loadingMoreRef.current || loading || detail || !result || !hasMore) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError(null);
    try {
      const { where, orderBy } = filterRef.current;
      const offset = result.rows.length;
      // 多取 1 行精确判定是否还有下一页；新行索引不重置，编辑/删除缓存不会错位
      const res = await api.tableData(connId, db, table, limit + 1, pgDb, offset, {
        where: quoteWhereValues(where, colMeta) || undefined,
        orderBy: orderBy.trim() || undefined,
      });
      const more = res.rows.length > limit;
      const newRows = more ? res.rows.slice(0, limit) : res.rows;
      if (newRows.length === 0) {
        setHasMore(false);
        return;
      }
      setResult((prev) =>
        prev ? { ...prev, rows: [...prev.rows, ...newRows], rowCount: prev.rowCount + newRows.length, elapsedMs: res.elapsedMs } : prev,
      );
      setHasMore(more);
      setTbPage(Math.max(0, Math.ceil((offset + newRows.length) / limit) - 1));
      setFetchedAt(new Date().toLocaleString('zh-CN', { hour12: false }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  };

  /** 网格滚动：距底部不足 160px 时触发上拉加载 */
  const onGridScroll = () => {
    const el = gridWrapRef.current;
    if (!el) return;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 160) return;
    void loadMore();
  };

  useEffect(() => {
    setWhereCl('');
    setOrderByCl('');
    filterRef.current = { where: '', orderBy: '' };
    setSort(null);
    rollback();
    setIndexes([]);
    setFks([]);
    setTrigs([]);
    setDesignLoaded(new Set());
    setDesignErr(null);
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, db, pgDb, table]);

  /** 懒加载设计元数据（索引/外键/触发器），按子页按需请求，避免重复调用；force=true 跳过缓存强制刷新 */
  const loadDesign = async (which: 'indexes' | 'foreign' | 'triggers', force = false) => {
    if (!force && designLoaded.has(which)) return;
    setDesignLoading(true);
    setDesignErr(null);
    try {
      if (which === 'indexes') setIndexes(await api.listIndexes(connId, db ?? '', table, pgDb));
      else if (which === 'foreign') setFks(await api.listForeignKeys(connId, db ?? '', table, pgDb));
      else setTrigs(await api.listTriggers(connId, db ?? '', table, pgDb));
      setDesignLoaded((s) => new Set(s).add(which));
    } catch (e) {
      setDesignErr(errMsg(e));
    } finally {
      setDesignLoading(false);
    }
  };

  /** 旧 tab 没带 objectKind：探测一次当前对象是表还是视图（查表/视图/物化视图清单） */
  useEffect(() => {
    if (objectKind || detectedKind) return;
    void (async () => {
      for (const k of ['table', 'view', 'mview'] as const) {
        try {
          const names = await api.listObjects(connId, k, db ?? '', pgDb);
          if (names.includes(table)) { setDetectedKind(k); return; }
        } catch { /* 探测失败继续下一种 */ }
      }
    })();
    // subTab 进依赖：已打开的旧 tab 切到 SQL 预览时会再次尝试探测（HMR 后无需关 tab）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, db, table, pgDb, objectKind, subTab]);

  /** 切换设计子页时按需加载对应元数据；SQL 预览需全部三类 */
  useEffect(() => {
    if (subTab === 'indexes') void loadDesign('indexes');
    else if (subTab === 'foreign') void loadDesign('foreign');
    else if (subTab === 'triggers') void loadDesign('triggers');
    else if (subTab === 'ddl') {
      // 视图/物化视图：SQL 预览取数据库里的真实 CREATE VIEW 定义（OR REPLACE 无法改列名时用户也能看到原文）
      if (effKind === 'view' || effKind === 'mview') {
        void api.getViewDefinition(connId, effKind, db ?? '', table, pgDb)
          .then((d) => setViewDdl(d.ddl))
          .catch((e) => setViewDdl(`/* 获取视图定义失败：${(e as Error).message} */`));
      } else {
        void loadDesign('indexes');
        void loadDesign('foreign');
        void loadDesign('triggers');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, effKind]);

  /** Ctrl+S 提交入口：ref 指向最新 commit（键盘监听闭包不随 state 重建，避免拿到旧 edits） */
  const commitRef = useRef<(() => Promise<void>) | null>(null);
  /** Ctrl+S：延迟一拍再触发，确保刚编辑的值已写入 edits 状态 */
  const commitViaShortcut = () => {
    window.setTimeout(() => { void commitRef.current?.(); }, 0);
  };

  /** 写入剪贴板（剪贴板不可用时静默忽略） */
  const copyText = (s: string) => {
    try {
      void navigator.clipboard?.writeText(s);
    } catch {
      /* 剪贴板不可用时静默忽略 */
    }
  };

  /**
   * 高级复制（Excel 风格，首行列名 + Tab 分隔）—— 键盘 Ctrl+C 与右键「高级复制」共用同一实现。
   * @param riList 要复制的基础行索引
   * @param colList 要复制的列名（按传入顺序）
   */
  const advancedCopy = useCallback((riList: number[], colList: string[]) => {
    const rows = [...new Set(riList)].filter((ri) => baseRows[ri]).sort((a, b) => a - b);
    const cols = colList.map((name) => columns.find((c) => c.name === name)).filter((c): c is QueryColumn => !!c);
    if (!rows.length || !cols.length) return;
    const val = (ri: number, c: QueryColumn) =>
      edits[`${ri}::${c.name}`] !== undefined ? edits[`${ri}::${c.name}`] : baseRows[ri][c.name];
    const lines = [cols.map((c) => tsvCell(c.name)).join('\t')];
    for (const ri of rows) {
      lines.push(cols.map((c) => {
        const v = val(ri, c);
        return v === null || v === undefined ? '' : tsvCell(cellCopyText(v, c.dataType));
      }).join('\t'));
    }
    copyText(lines.join('\n'));
  }, [baseRows, columns, edits]);

  /**
   * 高级粘贴（Excel 风格）—— 键盘 Ctrl+V 与右键「高级粘贴」共用同一实现。
   * 自动识别并跳过列名行；超出末尾行自动追加新行；按起始列向右铺开。
   * @param r0 起始行索引
   * @param c0Order 起始列序
   * @param c1Order 结束列序（含）
   */
  const advancedPaste = useCallback((r0: number, c0Order: number, c1Order: number) => {
    const targetCols = columns.slice(c0Order, c1Order + 1);
    if (!targetCols.length) return;
    void navigator.clipboard?.readText().then((clip) => {
      if (clip == null || !clip.trim()) return;
      const grid = tsvParse(clip.replace(/\r/g, ''));
      while (grid.length && grid[grid.length - 1].length === 1 && grid[grid.length - 1][0] === '') grid.pop();
      if (!grid.length) return;
      // 首行若是列名行（高级复制来源）则跳过
      const first = grid[0].map((s) => s.trim().toLowerCase());
      const headerMatch =
        first.some((s) => s) &&
        first.every((s, j) => !s || s === (targetCols[j]?.name ?? '').toLowerCase());
      const body = headerMatch ? grid.slice(1) : grid;
      if (!body.length) return;
      const width = Math.min(...body.map((r) => r.length), targetCols.length);
      const maxRi = baseRows.length - 1;
      const patch: Record<string, string> = {};
      const extra: Record<string, string>[] = [];
      body.forEach((vals, i) => {
        const ri = r0 + i;
        for (let j = 0; j < width; j++) {
          const cn = targetCols[j]?.name;
          if (!cn) break;
          const v = vals[j] ?? '';
          if (ri <= maxRi) patch[`${ri}::${cn}`] = v;
          else {
            const k = ri - maxRi - 1;
            if (!extra[k]) extra[k] = {};
            extra[k][cn] = v;
          }
        }
      });
      if (Object.keys(patch).length) setEdits((m) => ({ ...m, ...patch }));
      const extraRows = extra.filter(Boolean);
      if (extraRows.length) {
        setNewRows((prev) => [...prev, ...extraRows]);
        setNewRowAnchors((prev) => [...prev, ...extraRows.map(() => null)]);
      }
    });
  }, [columns, baseRows.length, setEdits, setNewRows, setNewRowAnchors]);

  /** 快捷键（数据子页）：Ctrl+F 聚焦筛选栏；Ctrl+S 提交；Ctrl+C 复制选中单元格/整行；Ctrl+V 粘贴到选中单元格（无需双击进入编辑） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (subTab !== 'data') return;
      // 常驻挂载后隐藏的 tab 也监听 window：不可见时跳过，避免切走后快捷键误改该 tab 数据
      const grid = gridWrapRef.current;
      if (grid && grid.offsetParent === null) return;
      const meta = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // 文本框（筛选栏/单元格编辑器）内不拦截，保留浏览器原生复制/粘贴/保存/全选文本
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      if (meta && k === 'a') {
        // ⌘+A：结果网格全选（所有行 + 所有列），与列表页行为一致；焦点不在文本框时才拦截
        if (detail) return;
        e.preventDefault();
        setSelRows(new Set(viewRowsRef.current.map((r) => r.ri)));
        setSelCols(new Set(columns.map((c) => c.name)));
        setColOnlySelection(false);
      } else if (meta && k === 'f') {
        const el = whereInputRef.current;
        if (el) {
          e.preventDefault();
          el.focus();
          el.select();
        }
      } else if (meta && k === 's') {
        // 单元格编辑器输入框内已自行处理（写入当前值后提交并 stopPropagation），这里兜底其余场景
        e.preventDefault();
        commitViaShortcut();
      } else if (meta && k === 'c') {
        // 复制：与右键「高级复制」共用实现（首行列名 + TSV 块，可整行/整列/整块）
        if (selRows.size === 0 || selCols.size === 0) return;
        e.preventDefault();
        advancedCopy([...selRows], columns.filter((c) => selCols.has(c.name)).map((c) => c.name));
      } else if (meta && k === 'v') {
        // 粘贴：与右键「高级粘贴」共用实现（TSV 矩阵 + 跳过列名 + 超出追加行）
        if (selRows.size === 0 || selCols.size === 0 || !editable) return;
        e.preventDefault();
        const r0 = Math.min(...selRows);
        const c0Order = Math.min(...[...selCols].map(colOrder));
        // 选区明确跨多列→限制在该列范围；单列→允许从该列向右展开（Excel 习惯）
        const c1Order = selCols.size > 1 ? Math.max(...[...selCols].map(colOrder)) : columns.length - 1;
        advancedPaste(r0, c0Order, c1Order);
      } else if (subTab === 'data' && !detail && selRows.size > 0 && selCols.size > 0 && editable && !meta && !e.altKey && e.key.length === 1 && !(e as KeyboardEvent & { isComposing?: boolean }).isComposing) {
        // 选中后直接键入：单格进入内联编辑器预填该字；矩形块逐字符写入所有选中格（体验同电子表格）
        e.preventDefault();
        if (selRows.size === 1 && selCols.size === 1) {
          const ri = [...selRows][0];
          const cn = [...selCols][0];
          setEdit(ri, cn, e.key);
          setEditing({ ri, col: cn });
        } else {
          bulkTypeBufRef.current += e.key;
          const buf = bulkTypeBufRef.current;
          setEdits((m) => {
            const n = { ...m };
            for (const ri of selRows) if (baseRows[ri]) for (const cn of selCols) n[`${ri}::${cn}`] = buf;
            return n;
          });
        }
      } else if (subTab === 'data' && !detail && selRows.size > 0 && selCols.size > 0 && editable && !meta && !e.altKey && e.key === 'Backspace') {
        // 矩形批量输入中退格：回退所有选中格的缓冲
        if (bulkTypeBufRef.current.length === 0) return;
        e.preventDefault();
        bulkTypeBufRef.current = bulkTypeBufRef.current.slice(0, -1);
        const buf = bulkTypeBufRef.current;
        setEdits((m) => {
          const n = { ...m };
          for (const ri of selRows) if (baseRows[ri]) for (const cn of selCols) n[`${ri}::${cn}`] = buf;
          return n;
        });
      } else if (e.key === 'Enter' || e.key === 'Escape') {
        // 结束矩形批量输入（值已写入 edits，仅清缓冲）
        bulkTypeBufRef.current = '';
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [subTab, detail, selected, curCol, selRows, selCols, baseRows, edits, columns, editable, commitViaShortcut, advancedCopy, advancedPaste]);

  /** 回滚所有未提交改动 */
  const rollback = () => {
    setEdits({});
    setNewRows([]);
    setNewRowAnchors([]);
    setDeleted(new Set());
    setSelected(null);
    setCurCol(null);
    setSelRows(new Set());
    setSelCols(new Set());
    setColOnlySelection(false);
    anchorRef.current = null;
    anchorColRef.current = null;
    dragModeRef.current = null;
    bulkTypeBufRef.current = '';
    setDetail(false);
    setCommitMsg(null);
  };

  /** 提交：构造并执行 UPDATE / INSERT / DELETE */
  const commit = async () => {
    if (!editable || committing) return;
    setCommitting(true);
    setCommitMsg(null);
    try {
      const q = (name: string) =>
        isPg || isOracle
          ? `"${name.replace(/"/g, '""')}"`
          : `\`${name.replace(/`/g, '``')}\``;
      const qTable = db ? `${q(db)}.${q(table)}` : q(table);
      const colType = (c: string) => columns.find((x) => x.name === c)?.dataType ?? '';
      const stmts: string[] = [];

      // 编辑：按基础行分组
      const byRow = new Map<number, Record<string, string>>();
      for (const [k, v] of Object.entries(edits)) {
        const [riStr, col] = k.split('::');
        const ri = Number(riStr);
        if (deleted.has(ri)) continue;
        if (!byRow.has(ri)) byRow.set(ri, {});
        byRow.get(ri)![col] = v;
      }
      for (const [ri, cols] of byRow) {
        const row = baseRows[ri];
        if (!row) continue;
        const sets = Object.entries(cols)
          .map(([col, val]) => `${q(col)} = ${sqlVal(colType(col), val, isOracle)}`)
          .join(', ');
        const wheres = locatorCols.map((pk) => {
          const val = sqlVal(colType(pk), row[pk], isOracle);
          return val === 'NULL' ? `${q(pk)} IS NULL` : `${q(pk)} = ${val}`;
        }).join(' AND ');
        stmts.push(`UPDATE ${qTable} SET ${sets} WHERE ${wheres}`);
      }

      // 新增行
      for (const nr of newRows) {
        const keys = Object.keys(nr).filter((k) => (nr[k] ?? '').trim() !== '');
        if (keys.length === 0) continue;
        const cols = keys.map((k) => q(k)).join(', ');
        const vals = keys.map((k) => sqlVal(colType(k), nr[k], isOracle)).join(', ');
        stmts.push(`INSERT INTO ${qTable} (${cols}) VALUES (${vals})`);
      }

      // 删除行
      for (const ri of deleted) {
        const row = baseRows[ri];
        if (!row) continue;
        const wheres = locatorCols.map((pk) => {
          const val = sqlVal(colType(pk), row[pk], isOracle);
          return val === 'NULL' ? `${q(pk)} IS NULL` : `${q(pk)} = ${val}`;
        }).join(' AND ');
        stmts.push(`DELETE FROM ${qTable} WHERE ${wheres}`);
      }

      if (stmts.length === 0) {
        setCommitMsg('没有待提交的改动');
        return;
      }
      for (const sql of stmts) {
        // PG 跨库 / MySQL 多库：必须带库名选对连接池，否则 SQL 会落到连接默认库（报 relation does not exist）
        // 注意影响行数：UPDATE/DELETE 命中 0 行说明 WHERE 没匹配上（定位列值不对/主键未 SELECT），
        // 静默当作成功会让界面 reload 后「值变回原样」，用户完全不知道为什么改不了。
        // eslint-disable-next-line no-console
        console.log('[DataRoost][tableTab] 提交 SQL:', sql, '| 主键列:', pkCols, '| 定位列:', locatorCols);
        const r = await api.runSql(connId, sql, pgDb || undefined);
        // eslint-disable-next-line no-console
        console.log('[DataRoost][tableTab] 影响行数:', r.affectedRows, 'rowCount:', r.rowCount);
        if (/^UPDATE /i.test(sql)) {
          const n = r.affectedRows ?? r.rowCount ?? -1;
          if (n === 0) {
            throw new Error(`UPDATE 未命中任何行（WHERE 条件没匹配上，通常是主键列未包含在查询结果中或值被转换）。SQL：${sql}`);
          }
          if (n > 1 && pkCols.length === 0) {
            throw new Error(`UPDATE 命中 ${n} 行（该表无主键，定位列无法唯一确定一行，已中止避免误改）。请给表加主键，或缩小筛选范围后重试。SQL：${sql}`);
          }
        }
      }

      // 记录被编辑行（编辑前基础行）的主键组合，用于提交后在新结果集中定位，保持高亮并滚动可见
      const locatedKeys = new Set<string>();
      if (pkCols.length) {
        for (const [ri] of byRow) {
          const row = baseRows[ri];
          if (row) locatedKeys.add(pkCols.map((pk) => String(row[pk])).join(''));
        }
      }

      // 提交成功：只丢弃未提交的编辑值，保留选中行与记录视图，重查后那一行就地刷新（避免提交后"那一行数据丢了"）
      setEdits({});
      setNewRows([]);
      setNewRowAnchors([]);
      setDeleted(new Set());
      setEditing(null);

      const res = await reload();

      // 提交后定位：按主键在新结果中找到被编辑行的索引，保持选中高亮并滚动到视口（解决"改完不知道在第几行了"）
      if (locatedKeys.size && pkCols.length && res) {
        const found = res.rows
          .map((r, i) => ({ i, key: pkCols.map((pk) => String(r[pk])).join('') }))
          .filter((x) => locatedKeys.has(x.key))
          .map((x) => x.i);
        if (found.length) {
          // 多选提交：恢复整片选区并滚到首行可见；单选：高亮该行
          setSelRows(new Set(found));
          setSelected(found[0]);
          setColOnlySelection(false);
          if (selCols.size && curCol && !selCols.has(curCol)) setCurCol([...selCols][0]);
          if (!detail) {
            requestAnimationFrame(() => {
              const wrap = gridWrapRef.current;
              const tr = wrap?.querySelector(`tr[data-ri="${found[0]}"]`) as HTMLElement | null;
              tr?.scrollIntoView({ block: 'center', inline: 'nearest' });
            });
          }
        } else {
          setSelected(null);
          setSelRows(new Set());
          setColOnlySelection(false);
        }
      } else {
        setSelected(null);
        setSelRows(new Set());
        setColOnlySelection(false);
      }

      setCommitMsg(`已提交 ${stmts.length} 条语句`);
    } catch (e) {
      setCommitMsg(`提交失败：${errMsg(e)}`);
    } finally {
      setCommitting(false);
    }
  };
  // 每次 render 同步最新 commit 到 ref（无依赖数组，render 后必执行）
  useEffect(() => { commitRef.current = commit; });

  const setEdit = (ri: number, col: string, val: string) =>
    setEdits((m) => ({ ...m, [`${ri}::${col}`]: val }));


  /** 矩形选区：依据锚点 (anchorRi,anchorCol) 与焦点 (fr,fc) 计算并写入 selRows/selCols/curCol/selected */
  const applyRect = (anchorRi: number, anchorCol: string, fr: number, fc: string) => {
    bulkTypeBufRef.current = '';
    const lo = Math.min(anchorRi, fr);
    const hi = Math.max(anchorRi, fr);
    const rows = new Set<number>();
    for (let i = lo; i <= hi; i++) rows.add(i);
    const a = colOrder(anchorCol);
    const b = colOrder(fc);
    const c0 = Math.min(a, b);
    const c1 = Math.max(a, b);
    const cols = new Set<string>();
    columns.forEach((c, idx) => { if (idx >= c0 && idx <= c1) cols.add(c.name); });
    anchorRef.current = anchorRi;
    anchorColRef.current = anchorCol;
    setSelRows(rows);
    setSelCols(cols);
    setCurCol(fc);
    setSelected(fr);
    setColOnlySelection(false);
  };
  /** 选中整行（行号栏）：所有列 × [anchorRi..ri] */
  const applyRowRange = (anchorRi: number, ri: number) => {
    const lo = Math.min(anchorRi, ri);
    const hi = Math.max(anchorRi, ri);
    const rows = new Set<number>();
    for (let i = lo; i <= hi; i++) rows.add(i);
    const cols = new Set<string>(columns.map((c) => c.name));
    setSelRows(rows);
    setSelCols(cols);
    anchorRef.current = anchorRi;
    setSelected(ri);
    setCurCol(columns[0]?.name ?? null);
    setColOnlySelection(false);
  };
  /**
   * 选中整列（表头）：所有行 × [anchorCol..col]。
   * 关键点：点表头选整列是「列维度」操作，Restore 全行选区仅用于高亮与「复制整列」，
   * 绝不能让「删除行」把这些行当成删除目标（曾导致只点了一列表头，删除按钮却显示
   * 「删除行 (2095)」的误删隐患）。用 colOnlySelection 标记区分，deleteRowTargets 据此返回空。
   */
  const applyColRange = (anchorCol: string, col: string) => {
    const a = colOrder(anchorCol);
    const b = colOrder(col);
    const c0 = Math.min(a, b);
    const c1 = Math.max(a, b);
    const cols = new Set<string>();
    columns.forEach((c, idx) => { if (idx >= c0 && idx <= c1) cols.add(c.name); });
    const rows = new Set<number>();
    baseRows.forEach((_, ri) => rows.add(ri));
    setSelRows(rows);
    setSelCols(cols);
    setSelected(null);
    setColOnlySelection(true);
    anchorColRef.current = anchorCol;
    setCurCol(col);
  };
  /** 值单元格按下：左键生效，编辑器内点击不抢焦点；Shift 扩展到矩形，普通点击进入拖拽 */
  const onCellMouseDown = (ri: number, col: string, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-dt-cell-editor]')) return;
    if (e.shiftKey && anchorRef.current != null && anchorColRef.current != null) {
      applyRect(anchorRef.current, anchorColRef.current, ri, col);
      gridWrapRef.current?.focus();
      return;
    }
    applyRect(ri, col, ri, col);
    draggingRef.current = true;
    dragModeRef.current = 'cell';
  };
  /** 值单元格拖拽经过：矩形扩展 */
  const onCellMouseEnter = (ri: number, col: string) => {
    if (!draggingRef.current || dragModeRef.current !== 'cell' || anchorRef.current == null || anchorColRef.current == null) return;
    applyRect(anchorRef.current, anchorColRef.current, ri, col);
  };
  /** 表头按下：选整列；Shift 扩展到整列范围 */
  const onHeaderMouseDown = (col: string, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (e.shiftKey && anchorColRef.current != null) {
      applyColRange(anchorColRef.current, col);
      return;
    }
    applyColRange(col, col);
    draggingRef.current = true;
    dragModeRef.current = 'col';
  };
  /** 表头拖拽经过：整列范围扩展 */
  const onHeaderMouseEnter = (col: string) => {
    if (!draggingRef.current || dragModeRef.current !== 'col' || anchorColRef.current == null) return;
    applyColRange(anchorColRef.current, col);
  };
  /** 行号栏按下：选整行；Shift 扩展到整行范围（ri=-1 为表头 # 列 = 全选所有行） */
  const onGutterMouseDown = (ri: number, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (ri === -1) {
      // 表头 # 列：全选所有行
      const rows = new Set<number>();
      baseRows.forEach((_, i) => rows.add(i));
      setSelRows(rows);
      anchorRef.current = null;
      setSelected(null);
      setCurCol(columns[0]?.name ?? null);
      setColOnlySelection(false);
      return;
    }
    if (e.shiftKey && anchorRef.current != null) {
      applyRowRange(anchorRef.current, ri);
      return;
    }
    applyRowRange(ri, ri);
    draggingRef.current = true;
    dragModeRef.current = 'row';
  };
  /** 行号栏拖拽经过：整行范围扩展 */
  const onGutterMouseEnter = (ri: number) => {
    if (ri === -1 || !draggingRef.current || dragModeRef.current !== 'row' || anchorRef.current == null) return;
    applyRowRange(anchorRef.current, ri);
  };
  /** 全局 mouseup：结束拖拽 */
  useEffect(() => {
    const up = () => { draggingRef.current = false; dragModeRef.current = null; };
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);

  /** 数据网格值单元格右键菜单项（与记录视图同款 + 粘贴；置 NULL = 写入空串，sqlVal 提交时转 NULL） */
  const buildGridCellMenu = (): MenuItem[] => {
    const m = gridCellMenu!;
    const key = `${m.ri}::${m.col}`;
    const rawVal = edits[key] !== undefined ? edits[key] : baseRows[m.ri]?.[m.col];
    const rawDt = columns.find((c) => c.name === m.col)?.dataType;
    // 右键落在当前矩形选区内 → 作用于整块（所有选中格）；否则仅作用该格
    const inRect = selRows.has(m.ri) && selCols.has(m.col);
    const cells: [number, string][] = inRect
      ? [...selRows].flatMap((ri) => [...selCols].map((col) => [ri, col] as [number, string]))
      : [[m.ri, m.col]];
    const applyAll = (val: string) =>
      setEdits((mm) => {
        const n = { ...mm };
        for (const [ri, col] of cells) if (baseRows[ri]) n[`${ri}::${col}`] = val;
        return n;
      });
    const copyBlock = () => {
      const rows = [...selRows].filter((ri) => baseRows[ri]).sort((a, b) => a - b);
      const cols = columns.filter((c) => selCols.has(c.name));
      const text = rows
        .map((ri) =>
          cols
            .map((c) => {
              const v = edits[`${ri}::${c.name}`] !== undefined ? edits[`${ri}::${c.name}`] : baseRows[ri][c.name];
              return cellCopyText(v, c.dataType);
            })
            .join('\t'),
        )
        .join('\n');
      copyText(text);
    };
    const cnt = cells.length;
    /** 复制为 SQL（Navicat 风格）：作用于选区内行（右键不在选区则仅当前行），INSERT 全列 / UPDATE 按主键定位（无主键退化为全列 WHERE） */
    const sqlRowIdx = (inRect ? [...selRows] : [m.ri]).filter((ri) => baseRows[ri]).sort((a, b) => a - b);
    const rowVal = (ri: number, c: QueryColumn) =>
      edits[`${ri}::${c.name}`] !== undefined ? edits[`${ri}::${c.name}`] : baseRows[ri][c.name];
    const qName = (name: string) =>
      isPg || isOracle
        ? `"${name.replace(/"/g, '""')}"`
        : `\`${name.replace(/`/g, '``')}\``;
    const qTable = db ? `${qName(db)}.${qName(table)}` : qName(table);
    const copyAsSql = (kind: 'insert' | 'update') => {
      const stmts = sqlRowIdx.map((ri) => {
        if (kind === 'insert') {
          const names = columns.map((c) => qName(c.name)).join(', ');
          const vals = columns.map((c) => sqlVal(c.dataType ?? '', rowVal(ri, c), isOracle)).join(', ');
          return `INSERT INTO ${qTable} (${names}) VALUES (${vals});`;
        }
        const sets = columns.map((c) => `${qName(c.name)} = ${sqlVal(c.dataType ?? '', rowVal(ri, c), isOracle)}`).join(', ');
        const whereCols = pkCols.length ? columns.filter((c) => pkCols.includes(c.name)) : columns;
        const wheres = whereCols.map((c) => `${qName(c.name)} = ${sqlVal(c.dataType ?? '', rowVal(ri, c), isOracle)}`).join(' AND ');
        return `UPDATE ${qTable} SET ${sets} WHERE ${wheres};`;
      });
      copyText(stmts.join('\n'));
    };
    const sqlRowsLabel = sqlRowIdx.length > 1 ? `（${sqlRowIdx.length} 行）` : '';
    /** 复制行到新建行（Navicat「复制为新增行」）：带当前编辑值整行复制追加到新增区；主键留空（自增列由库生成，非自增主键需手填新值，否则插入必撞重复键） */
    const dupRowIdx = (inRect ? [...selRows] : [m.ri]).filter((ri) => baseRows[ri]).sort((a, b) => a - b);
    const duplicateRowsAsNew = () => {
      if (!editable || !dupRowIdx.length) return;
      const rows = dupRowIdx.map((ri) => {
        const r: Record<string, string> = {};
        for (const c of columns) {
          if (pkCols.includes(c.name)) continue;
          const v = rowVal(ri, c);
          r[c.name] = cellCopyText(v, c.dataType);
        }
        return r;
      });
      setNewRows((prev) => [...prev, ...rows]);
      setNewRowAnchors((prev) => [...prev, ...rows.map(() => null)]);
      // 追加后滚到网格底部，让复制出的新增行立即可见
      requestAnimationFrame(() => {
        const wrap = gridWrapRef.current;
        if (wrap) wrap.scrollTop = wrap.scrollHeight;
      });
    };
    const dupLabel = `复制行到新建行${dupRowIdx.length > 1 ? `（${dupRowIdx.length} 行）` : ''}`;
    /** 高级复制/粘贴（Excel 风格）：首行列名 + Tab 分隔（tsvCell/tsvParse 为模块级辅助） */
    const advRows = (inRect ? [...selRows] : [m.ri]).filter((ri) => baseRows[ri]).sort((a, b) => a - b);
    const advCols = columns.filter((c) => (inRect ? selCols.has(c.name) : c.name === m.col));
    // 键盘 Ctrl+C / Ctrl+V 与右键菜单共用下方共享实现（含列名 TSV + 跳过列名行 + 超出行追加）
    const advCopy = () => advancedCopy(advRows, advCols.map((c) => c.name));
    const advPaste = () => {
      const r0 = inRect ? Math.min(...[...selRows]) : m.ri;
      const c0Order = inRect ? Math.min(...[...selCols].map(colOrder)) : colOrder(m.col);
      // 选区明确跨多列→限制在该列范围；单格/单列→从该列向右展开
      const c1Order = inRect && selCols.size > 1 ? Math.max(...[...selCols].map(colOrder)) : columns.length - 1;
      advancedPaste(r0, c0Order, c1Order);
    };
    const advCopyLabel = `高级复制（含列名${advRows.length > 1 ? ` ${advRows.length} 行` : ''}）`;
    const advPasteLabel = '高级粘贴';
    return [
      {
        label: `置为 NULL${cnt > 1 ? `（${cnt} 格）` : ''}`,
        disabled: !editable || (cnt === 1 && m.isNull),
        onClick: () => applyAll(''),
      },
      { label: '', separator: true },
      {
        label: cnt > 1 ? '复制块' : '复制值',
        onClick: () => (cnt > 1 ? copyBlock() : copyText(rawVal === null || rawVal === undefined ? '' : cellCopyText(rawVal, rawDt))),
      },
      {
        label: '复制字段名',
        onClick: () => copyText(selectorColNames()),
      },
      {
        label: `复制为 INSERT${sqlRowsLabel}`,
        onClick: () => copyAsSql('insert'),
      },
      {
        label: `复制为 UPDATE${sqlRowsLabel}`,
        onClick: () => copyAsSql('update'),
      },
      { label: '', separator: true },
      {
        label: dupLabel,
        disabled: !editable,
        onClick: duplicateRowsAsNew,
      },
      {
        label: `粘贴${cnt > 1 ? `（${cnt} 格）` : ''}`,
        disabled: !editable,
        onClick: () => {
          void navigator.clipboard?.readText().then((clip) => {
            if (clip == null) return;
            const src = clip.replace(/\r/g, '').split('\n').map((r) => r.split('\t'));
            if (!src.length || !src[0].length) return;
            // 从选区左上角（最小行/最小列序）铺开
            const r0 = Math.min(...cells.map(([ri]) => ri));
            const c0Order = Math.min(...cells.map(([, col]) => colOrder(col)));
            setEdits((mm) => {
              const n = { ...mm };
              src.forEach((rowVals, i) => {
                const ri = r0 + i;
                if (!baseRows[ri]) return;
                rowVals.forEach((cell, j) => {
                  const cidx = c0Order + j;
                  const cn = columns[cidx]?.name;
                  if (!cn) return;
                  n[`${ri}::${cn}`] = cell;
                });
              });
              return n;
            });
          });
        },
      },
      { label: '', separator: true },
      {
        label: advCopyLabel,
        onClick: advCopy,
      },
      {
        label: advPasteLabel,
        disabled: !editable,
        onClick: advPaste,
      },
      { label: '', separator: true },
      { label: '编辑此字段', disabled: !editable || cnt > 1, onClick: () => setEditing({ ri: m.ri, col: m.col }) },
    ];
  };

  /** 新增行单元格右键菜单：粘贴 / 高级粘贴（支持从高级复制或 Excel 复制的内容直接铺到新增行）/ 清空 / 删除此行 */
  const buildNewCellMenu = (): MenuItem[] => {
    const m = newCellMenu!;
    const c0Order = Math.max(0, colOrder(m.col));
    const targetCols = columns.slice(c0Order);
    /** 高级粘贴：从该新增行/列起整块铺开；自动识别并跳过列名行；不够的行自动追加新新增行 */
    const pasteBlock = () => {
      void navigator.clipboard?.readText().then((clip) => {
        if (clip == null || !clip.trim()) return;
        const grid = tsvParse(clip.replace(/\r/g, ''));
        while (grid.length && grid[grid.length - 1].length === 1 && grid[grid.length - 1][0] === '') grid.pop();
        if (!grid.length) return;
        const first = grid[0].map((s) => s.trim().toLowerCase());
        const headerMatch =
          first.some((s) => s) &&
          first.every((s, j) => !s || s === (targetCols[j]?.name ?? '').toLowerCase());
        const body = headerMatch ? grid.slice(1) : grid;
        if (!body.length) return;
        const width = Math.min(...body.map((r) => r.length), targetCols.length);
        setNewRows((prev) => {
          const next = [...prev];
          const nextA = [...newRowAnchorsRef.current];
          body.forEach((vals, i) => {
            const idx = m.ni + i;
            const obj: Record<string, string> = {};
            for (let j = 0; j < width; j++) {
              const cn = targetCols[j]?.name;
              if (!cn) break;
              obj[cn] = vals[j] ?? '';
            }
            if (idx < next.length) next[idx] = { ...next[idx], ...obj };
            else {
              while (next.length < idx) {
                next.push({});
                nextA.push(null);
              }
              next.push(obj);
              nextA.push(null);
            }
          });
          setNewRowAnchors(nextA);
          return next;
        });
      });
    };
    return [
      {
        label: '粘贴到单元格',
        disabled: !editable,
        onClick: () => {
          void navigator.clipboard?.readText().then((clip) => {
            if (clip == null) return;
            const v = clip.replace(/\r/g, '').split('\n')[0]?.split('\t')[0] ?? '';
            setNewRows((prev) => prev.map((row, idx) => (idx === m.ni ? { ...row, [m.col]: v } : row)));
          });
        },
      },
      {
        label: '高级粘贴（含列名自动识别）',
        disabled: !editable,
        onClick: pasteBlock,
      },
      { label: '', separator: true },
      {
        label: '清空此行',
        disabled: !editable,
        onClick: () => setNewRows((prev) => prev.map((row, idx) => (idx === m.ni ? {} : row))),
      },
      {
        label: '删除此行',
        disabled: !editable,
        onClick: () => {
          setNewRows(newRowsRef.current.filter((_, idx) => idx !== m.ni));
          setNewRowAnchors(newRowAnchorsRef.current.filter((_, idx) => idx !== m.ni));
        },
      },
    ];
  };

  /** 展示行（保持服务端返回顺序：WHERE 与 ORDER BY 均在真实 SQL 中完成，此处仅标注原始行索引供编辑/删除定位） */
  const displayRows = useMemo(() => baseRows.map((row, ri) => ({ ri, row })), [baseRows]);

  /**
   * 客户端过滤：在已载入行中按结构化条件求值（不触发查询）。
   * 条件来自同一个可视化面板，仅作用域选「仅当前页」，与数据库重查共用字段/操作符。
   */
  const viewRows = useMemo(() => {
    let rows = displayRows;
    if (clientConds.length) rows = rows.filter(({ row }) => matchesClientConditions(row, clientConds));
    // 快捷搜索：任意列命中关键词即保留（与结构化条件叠加）
    const kw = qf.trim().toLowerCase();
    if (kw) rows = rows.filter(({ row }) =>
      columns.some((c) => String(row[c.name] ?? '').toLowerCase().includes(kw)));
    return rows;
  }, [displayRows, clientConds, qf, columns]);
  /** 同步到 ref，供 window 级键盘监听（注册早于 viewRows 声明）读取最新值，避免闭包拿到过期/未初始化引用 */
  const viewRowsRef = useRef(viewRows);
  viewRowsRef.current = viewRows;

  /** 导出下拉展开状态（数据网格顶部工具条，与 SQL 结果导出一致） */
  const [exportOpen, setExportOpen] = useState(false);
  /** 导入下拉展开状态（与导出放一起：点按钮 → 选格式 → 弹文件选择） */
  const [importOpen, setImportOpen] = useState(false);

  /** 导出当前结果集（CSV / JSON / INSERT / Markdown，均基于已取回行本地生成下载；与 SQL 查询结果导出一致） */
  const exportData = (kindArg: 'csv' | 'json' | 'insert' | 'md') => {
    setExportOpen(false);
    if (columns.length === 0 || viewRows.length === 0) return;
    if (kindArg === 'csv') {
      const esc = (v: unknown, dt?: string) => {
        if (v === null || v === undefined) return '';
        const s = fmt(v, dt);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [columns.map((c) => esc(c.name)).join(',')];
      for (const { row } of viewRows) lines.push(columns.map((c) => esc(row[c.name], c.dataType)).join(','));
      downloadFile(`${table}.csv`, 'text/csv;charset=utf-8', '\uFEFF' + lines.join('\r\n'));
    } else if (kindArg === 'json') {
      const data = viewRows.map(({ row }) => {
        const o: Record<string, unknown> = {};
        for (const c of columns) o[c.name] = row[c.name] === undefined ? null : row[c.name];
        return o;
      });
      downloadFile(`${table}.json`, 'application/json', JSON.stringify(data, null, 2));
    } else if (kindArg === 'insert') {
      const q = (name: string) => (isPg ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``);
      const lit = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
      const colList = columns.map((c) => q(c.name)).join(', ');
      const stmts = viewRows.map(({ row }) => `INSERT INTO ${q(table)} (${colList}) VALUES (${columns.map((c) => lit(row[c.name])).join(', ')});`);
      downloadFile(`${table}_insert.sql`, 'text/sql', stmts.join('\n'));
    } else {
      const row1 = `| ${columns.map((c) => c.name).join(' | ')} |`;
      const sep = `| ${columns.map(() => '---').join(' | ')} |`;
      const body = viewRows.map(({ row }) => `| ${columns.map((c) => { const v = row[c.name]; return cellCopyText(v, c.dataType); }).join(' | ')} |`);
      downloadFile(`${table}.md`, 'text/markdown', [row1, sep, ...body].join('\n'));
    }
  };

  /** 导入文件选择 input（隐藏，由工具栏「导入」按钮触发） */
  const importInputRef = useRef<HTMLInputElement>(null);

  /**
   * 导入 CSV / TSV / XLSX：解析后按列名映射到表列，填入「新增行」区，
   * 用户预览确认后走既有「提交」流程 INSERT 入库（不直接写库，避免误操作）。
   */
  const onImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许同一文件重复选择
    if (!file) return;
    if (!editable) {
      setCommitMsg('导入失败：全局只读模式已开启，请在 设置 → 数据库 中关闭');
      return;
    }
    try {
      const parsed = await parseTableFile(file);
      if (parsed.rows.length === 0) {
        setCommitMsg('导入失败：文件中没有数据行');
        return;
      }
      // 列名映射（大小写不敏感）：源文件表头 → 表列；未匹配的表头忽略，
      // 目标列未在源文件出现的留空（自增/默认值列由数据库填充）。
      const targets = columns.map((c) => c.name);
      const byLower = new Map(targets.map((n) => [n.toLowerCase(), n]));
      let mappedCols = 0;
      const imported = parsed.rows.map((cells) => {
        const obj: Record<string, string> = {};
        parsed.headers.forEach((h, i) => {
          const target = byLower.get(h.toLowerCase());
          if (target) {
            obj[target] = (cells[i] ?? '').trim();
            mappedCols++;
          }
        });
        return obj;
      });
      if (mappedCols === 0) {
        setCommitMsg(`导入失败：源文件列 [${parsed.headers.join(', ')}] 与表列无匹配`);
        return;
      }
      setNewRows((prev) => [...prev, ...imported]);
      setNewRowAnchors((prev) => [...prev, ...imported.map(() => null)]);
      setCommitMsg(`已导入 ${imported.length} 行到新增区，请检查后点「提交」写入数据库`);
    } catch (err) {
      setCommitMsg(`导入失败：${errMsg(err)}`);
    }
  };

  /** 点击表头：asc → desc → 取消 */
  /** 列头点击排序：下发真实 SQL ORDER BY 重查（真分页下前端排序只排当前页）。
   *  同步工具栏 orderBy 状态与排序 chip，保证箭头/标签与实际落库排序一致。 */
  const toggleSort = (col: string) => {
    const next: { col: string; dir: 'asc' | 'desc' } | null =
      sort?.col !== col ? { col, dir: 'asc' }
      : sort.dir === 'asc' ? { col, dir: 'desc' }
      : null;
    setSort(next);
    const ob = next ? `${next.col} ${next.dir === 'asc' ? 'ASC' : 'DESC'}` : '';
    setOrderByCl(ob);
    filterRef.current.orderBy = ob;
    void reload(limit);
  };

  /**
   * 结构网格「确认新增」→ 执行本次变动的 DDL 语句（弹窗预览的 SQL 与实际执行完全一致）。
   * 逐条执行，任一失败即抛出（由弹窗展示并保留待执行清单）；全部成功后刷新结构与数据。
   */
  const execStructureDdl = async (sqls: string[]) => {
    setDdlMsg(null);
    for (const s of sqls) await api.runSql(connId, s, pgDb || undefined);
    await reload();
    setDdlMsg(`已执行 ${sqls.length} 条 DDL`);
  };

  /** 删除字段 / 修改字段：结构页均为预操作（ColumnsView 暂存 → 确认弹窗预览 SQL → 才真正落库），此处不再直接执行。 */

  /** 新增索引（索引子页 → CREATE INDEX，成功后刷新索引列表） */
  const submitCreateIndex = async (name: string, cols: string[], unique: boolean, method: string) => {
    if (!name.trim() || cols.length === 0) return;
    const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, '``')}\``);
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    const using = method.trim() ? (isPg ? ` USING ${method.trim()}` : ` USING ${method.trim()}`) : '';
    // PG：USING 放表名后；MySQL：USING 放索引名后
    const sql = isPg
      ? `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(name.trim())} ON ${tbl}${using} (${cols.map(q).join(', ')})`
      : `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(name.trim())}${using} ON ${tbl} (${cols.map(q).join(', ')})`;
    setDdlMsg(null);
    try {
      await api.runSql(connId, sql, pgDb || undefined);
      await loadDesign('indexes', true);
      setDdlMsg(`已创建索引 ${name.trim()}`);
    } catch (e) {
      setDdlMsg(`创建索引失败：${errMsg(e)}`);
    }
  };

  /** 新增外键（外键子页 → ALTER TABLE ADD CONSTRAINT … FOREIGN KEY，成功后刷新外键列表） */
  const submitCreateForeignKey = async (
    name: string,
    cols: string[],
    refTable: string,
    refCols: string[],
    onDelete: string,
    onUpdate: string,
  ) => {
    if (!name.trim() || cols.length === 0 || !refTable.trim() || refCols.length === 0) return;
    const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, '``')}\``);
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    // 引用表允许带 schema 前缀（PG：schema.table / MySQL：db.table），逐段加引号
    const refQ = refTable.trim().split('.').map((p) => q(p.trim())).join('.');
    const sql =
      `ALTER TABLE ${tbl} ADD CONSTRAINT ${q(name.trim())} ` +
      `FOREIGN KEY (${cols.map(q).join(', ')}) REFERENCES ${refQ} (${refCols.map(q).join(', ')})` +
      (onDelete ? ` ON DELETE ${onDelete}` : '') +
      (onUpdate ? ` ON UPDATE ${onUpdate}` : '');
    setDdlMsg(null);
    try {
      await api.runSql(connId, sql, pgDb || undefined);
      await loadDesign('foreign', true);
      setDdlMsg(`已创建外键 ${name.trim()}`);
    } catch (e) {
      setDdlMsg(`创建外键失败：${errMsg(e)}`);
    }
  };

  /** 新建触发器（触发器子页 → CREATE TRIGGER；PG 需先建 plpgsql 触发器函数再挂触发器） */
  const submitCreateTrigger = async (name: string, timing: string, event: string, body: string) => {
    if (!name.trim() || !body.trim()) return;
    const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, '``')}\``);
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    setDdlMsg(null);
    try {
      if (isPg) {
        const fn = `${name.trim()}_fn`;
        await api.runSql(
          connId,
          `CREATE OR REPLACE FUNCTION ${q(fn)}() RETURNS trigger AS $trg$\nBEGIN\n  ${body.trim()}\n  RETURN NEW;\nEND;\n$trg$ LANGUAGE plpgsql`,
          pgDb || undefined,
        );
        await api.runSql(
          connId,
          `CREATE TRIGGER ${q(name.trim())} ${timing} ${event} ON ${tbl} FOR EACH ROW EXECUTE FUNCTION ${q(fn)}()`,
          pgDb || undefined,
        );
      } else {
        await api.runSql(connId, `CREATE TRIGGER ${q(name.trim())} ${timing} ${event} ON ${tbl} FOR EACH ROW ${body.trim()}`, pgDb || undefined);
      }
      await loadDesign('triggers', true);
      setDdlMsg(`已创建触发器 ${name.trim()}`);
    } catch (e) {
      setDdlMsg(`创建触发器失败：${errMsg(e)}`);
    }
  };

  /** 删除触发器（PG DROP TRIGGER，MySQL DROP TRIGGER） */
  const dropTrigger = async (name: string) => {
    if (!(await confirmDialog({ title: `删除触发器「${name}」？`, okText: '删除', danger: true }))) return;
    const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, '``')}\``);
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    setDdlMsg(null);
    try {
      await api.runSql(connId, `DROP TRIGGER ${q(name)} ON ${tbl}`, pgDb || undefined);
      if (isPg) await api.runSql(connId, `DROP FUNCTION IF EXISTS ${q(`${name}_fn`)}()`, pgDb || undefined).catch(() => {});
      await loadDesign('triggers', true);
      setDdlMsg(`已删除触发器 ${name}`);
    } catch (e) { setDdlMsg(`删除失败：${errMsg(e)}`); }
  };

  /** 禁用/启用触发器（仅 PG 支持 ALTER TABLE ... ENABLE/DISABLE TRIGGER） */
  const toggleTrigger = async (name: string, enable: boolean) => {
    const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    setDdlMsg(null);
    try {
      await api.runSql(connId, `ALTER TABLE ${tbl} ${enable ? 'ENABLE' : 'DISABLE'} TRIGGER ${q(name)}`, pgDb || undefined);
      await loadDesign('triggers', true);
      setDdlMsg(`已${enable ? '启用' : '禁用'}触发器 ${name}`);
    } catch (e) { setDdlMsg(`${enable ? '启用' : '禁用'}失败：${errMsg(e)}`); }
  };

  /** 保存表注释（PG/Vastbase: COMMENT ON TABLE；MySQL: ALTER TABLE ... COMMENT） */
  const saveTableComment = async () => {
    const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n.replace(/`/g, '``')}\``);
    const tbl = db ? `${q(db)}.${q(table)}` : q(table);
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const sql = isPg
      ? `COMMENT ON TABLE ${tbl} IS ${lit(tableComment)}`
      : `ALTER TABLE ${tbl} COMMENT = ${lit(tableComment)}`;
    setDdlMsg(null);
    try {
      await api.runSql(connId, sql, pgDb || undefined);
      setDdlMsg('已保存表注释');
    } catch (e) { setDdlMsg(`保存注释失败：${errMsg(e)}`); }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶部「表名 + 子页签」条（v7 精致风：浅渐变底 + 图标页签 + 渐变下划线激活态） */}
      <div className="relative flex h-[48px] shrink-0 items-center gap-2 border-b border-line bg-gradient-to-b from-panel to-panel2/50 px-4">
        <span aria-hidden className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-accent via-accent/50 to-transparent" />
        {/* 表身份：渐变图标底片 + 库.表 */}
        <div
          className="flex min-w-0 items-center gap-2"
          title={readOnlyMode
            ? '全局只读模式已开启（设置 → 数据库），禁止编辑'
            : pkCols.length
              ? `主键 ${pkCols.join(', ')}`
              : '无主键：编辑时按全部列定位行（完全相同的行可能被一并修改）'}
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent2 text-white shadow-sm ring-1 ring-inset ring-white/20">
            <Icon name={objectKind === 'view' || objectKind === 'mview' ? 'eye' : 'table'} className="h-[15px] w-[15px]" strokeWidth={2} />
          </span>
          <span className="truncate font-mono text-[length:calc(var(--pref-fs)*1.02)] font-semibold tracking-tight text-fg">
            {db && <span className="font-normal text-dim">{db}.</span>}
            {table}
          </span>
          {/* 只读 = 全局权限保护开关，与有无主键无关 */}
          {readOnlyMode && (
            <span
              className="shrink-0 rounded border border-line bg-panel2 px-1.5 py-px text-2xs leading-4 text-dim"
              title="全局只读模式已开启，可在 设置 → 数据库 中关闭"
            >
              只读
            </span>
          )}
        </div>

        {/* 子页切换（数据 / 列 / 索引 / 外键 / 触发器 / SQL 预览 / 信息） */}
        <div className="ml-2 flex h-full shrink-0 items-stretch gap-0.5">
          {SUB_TABS.map((t) => {
            const on = subTab === t.k;
            return (
              <button
                key={t.k}
                type="button"
                onClick={() => setSubTab(t.k)}
                title={t.label}
                className={`relative flex h-full items-center gap-1.5 px-2.5 text-xs transition-colors ${
                  on ? 'font-semibold text-accent' : 'font-normal text-dim hover:bg-accent/[0.07] hover:text-fg'
                }`}
              >
                <Icon name={SUB_TAB_ICONS[t.k] ?? 'table'} className={`h-3.5 w-3.5 ${on ? 'text-accent' : 'text-dim2'}`} strokeWidth={1.9}  />
                {t.label}
                {on && <span aria-hidden className="absolute inset-x-1.5 bottom-0 h-[2.5px] rounded-t-full bg-gradient-to-r from-accent to-accent2 shadow-[0_-1px_6px_rgba(59,123,240,.5)]" />}
              </button>
            );
          })}
        </div>

        <div className="min-w-0 flex-1" />
        {commitMsg && (
          <span className="min-w-0 max-w-[36%] truncate rounded-md border border-line bg-panel2 px-2 py-0.5 text-2xs text-dim" title={commitMsg}>
            {commitMsg}
          </span>
        )}
        {/* 未提交改动徽标（v7：主题色 pill + 数字徽章） */}
        {editable && dirtyCount > 0 && (
          <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 py-0.5 pl-2 pr-0.5 text-2xs font-medium text-accent" title={`${dirtyCount} 处未提交改动，工具栏「提交」写入数据库`}>
            <Icon name="warning-2" className="h-3 w-3"  />
            未提交
            <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 font-mono text-[10px] font-semibold tabular-nums text-white">{dirtyCount}</span>
          </span>
        )}
      </div>

      {subTab === 'data' ? (
        <>
          {/* 数据工具条（v7 精致风）：筛选组 / 数据操作 / 编辑操作 / 提交组，分组清晰 + 窄屏横向滚动 */}
          <div className="flex h-[50px] shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-gradient-to-b from-panel2/70 to-panel2/30 px-4">
            {/* 条件区：已应用时显示 chip（点=重编辑，×=清除），否则显示 ＋条件 */}
            {hasWhere ? (
              <ConditionBuilder
                fields={builderFields}
                value={whereCl}
                scope={filterScope}
                initialRows={filterScope === 'client' ? clientConds : whereConds}
                onScopeChange={setFilterScope}
                onApply={(where, scope, rows) => {
                  if (scope === 'server') {
                    setWhereCl(where);
                    filterRef.current.where = where;
                    setWhereConds(rows);
                    void reload(limit);
                  } else {
                    // 切到「仅当前页」：清掉服务端 WHERE，把条件转为客户端过滤
                    if (whereCl) { setWhereCl(''); filterRef.current.where = ''; void reload(limit); }
                    setClientConds(rows);
                    setWhereConds([]);
                  }
                  setFilterScope(scope);
                }}
              >
                <button
                  type="button"
                  className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium shadow-sm transition-colors ${
                    filterScope === 'server'
                      ? 'border-accent/30 bg-accent/10 text-accent hover:border-accent/60'
                      : 'border-warning/40 bg-warning/10 text-warning hover:border-warning'
                  }`}
                  title={filterScope === 'server' ? '条件（数据库重查）· 点击编辑' : '条件（仅当前页）· 点击编辑'}
                >
                  <Icon name="filter" className="h-3 w-3" strokeWidth={1.8} />
                  条件{filterScope === 'client' ? '·当前页' : ''}
                  <span className="max-w-[110px] truncate font-normal opacity-80">{whereLabel}</span>
                  <span
                    role="button"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setWhereCl('');
                      filterRef.current.where = '';
                      setWhereConds([]);
                      setClientConds([]);
                      void reload(limit);
                    }}
                    className="ml-0.5 text-dim hover:text-destructive"
                    title="清除条件"
                  >
                    ✕
                  </span>
                </button>
              </ConditionBuilder>
            ) : (
              <ConditionBuilder
                fields={builderFields}
                value=""
                scope={filterScope}
                onScopeChange={setFilterScope}
                onApply={(where, scope, rows) => {
                  setFilterScope(scope);
                  if (scope === 'server') {
                    setWhereCl(where);
                    filterRef.current.where = where;
                    setWhereConds(rows);
                    setClientConds([]);
                    void reload(limit);
                  } else {
                    setClientConds(rows);
                    setWhereConds([]);
                  }
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-line2 bg-panel/60 px-2.5 text-2xs text-dim transition-colors hover:border-accent/60 hover:bg-accent/[0.08] hover:text-accent"
                  title="选择字段构建筛选条件（支持数据库重查 / 仅当前页）"
                >
                  <Icon name="filter" className="h-3 w-3" strokeWidth={1.8} />
                  ＋ 条件
                </button>
              </ConditionBuilder>
            )}

            {/* 排序区：已应用时显示 chip，否则显示 ＋排序 */}
            {hasOrder ? (
              <SortBuilder
                fields={builderFields}
                value={orderByCl}
                onApply={(sql) => {
                  setOrderByCl(sql);
                  filterRef.current.orderBy = sql;
                  if (!sql) setSort(null);
                  void reload(limit);
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-2.5 text-2xs font-medium text-accent shadow-sm hover:border-accent/60"
                  title="排序 · 点击编辑"
                >
                  <Icon name="sort" className="h-3 w-3" strokeWidth={1.8} />
                  排序
                  <span className="max-w-[110px] truncate font-normal opacity-80">{orderLabel}</span>
                  <span
                    role="button"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSort(null);
                      setOrderByCl('');
                      filterRef.current.orderBy = '';
                      void reload(limit);
                    }}
                    className="ml-0.5 text-dim hover:text-destructive"
                    title="清除排序"
                  >
                    ✕
                  </span>
                </button>
              </SortBuilder>
            ) : (
              <SortBuilder
                fields={builderFields}
                value=""
                onApply={(sql) => {
                  setOrderByCl(sql);
                  filterRef.current.orderBy = sql;
                  setSort(null);
                  void reload(limit);
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-line2 bg-panel/60 px-2.5 text-2xs text-dim transition-colors hover:border-accent/60 hover:bg-accent/[0.08] hover:text-accent"
                  title="选择字段构建排序（支持多列升/降序）"
                >
                  <Icon name="sort" className="h-3 w-3" strokeWidth={1.8} />
                  ＋ 排序
                </button>
              </SortBuilder>
            )}

            {/* 快捷搜索：在当前结果里全文过滤（与结构化条件叠加），带清除按钮 */}
            <label className="flex h-[30px] w-[196px] shrink-0 items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 text-dim shadow-[inset_0_1px_2px_rgba(16,24,40,.03)] transition-all focus-within:border-accent/50 focus-within:bg-bg focus-within:shadow-[0_0_0_3px_rgba(59,123,240,.12)]">
              <Icon name="search-3" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <Input
                value={qf}
                onChange={(e) => setQf(e.target.value)}
                placeholder="在结果中搜索…"
                className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 text-xs text-fg shadow-none outline-none placeholder:text-dim2 focus-visible:ring-0"
              />
              {qf && (
                <button type="button" onClick={() => setQf('')} className="shrink-0 text-dim hover:text-destructive" title="清除搜索">✕</button>
              )}
            </label>

            {/* 高频操作：导入 / 导出 / 刷新 */}
            <span className="mx-1 h-4 w-px shrink-0 bg-line" />
            <span className="relative">
              <TBtn label="导入" disabled={!editable} onClick={() => { setExportOpen(false); setImportOpen((o) => !o); }} icon={<><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 8 5-5 5 5" /><path d="M12 3v12" /></>} />
              {importOpen && (
                <div className="absolute right-0 top-full z-50 mt-1 min-w-[156px] rounded-lg border border-line bg-panel p-1 shadow-xl">
                  {([
                    ['csv', 'CSV 文件', '.csv,.txt'],
                    ['tsv', 'TSV 文件', '.tsv,.txt'],
                    ['xlsx', 'Excel（.xlsx）', '.xlsx'],
                  ] as const).map(([k, label, accept]) => (
                    <Button
                      key={k}
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setImportOpen(false);
                        const input = importInputRef.current;
                        if (!input) return;
                        input.accept = accept;
                        input.click();
                      }}
                      className="h-auto w-full justify-start rounded px-2.5 py-1.5 text-left text-xs font-normal text-fg"
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              )}
            </span>
            <input ref={importInputRef} type="file" className="hidden" onChange={(e) => void onImportFile(e)} />
            <span className="relative">
              <TBtn label="导出" onClick={() => { setImportOpen(false); setExportOpen((o) => !o); }} disabled={!result} icon={<><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></>} />
              {exportOpen && (
                <div className="absolute right-0 top-full z-50 mt-1 min-w-[156px] rounded-lg border border-line bg-panel p-1 shadow-xl">
                  {([
                    ['csv', 'CSV（Excel 可开）'],
                    ['json', 'JSON 数据'],
                    ['insert', 'INSERT 语句'],
                    ['md', 'Markdown 表格'],
                  ] as const).map(([k, label]) => (
                    <Button key={k} variant="ghost" size="sm" onClick={() => exportData(k)} className="h-auto w-full justify-start rounded px-2.5 py-1.5 text-left text-xs font-normal text-fg">
                      {label}
                    </Button>
                  ))}
                </div>
              )}
            </span>
            <TBtn label="刷新" onClick={() => void reload()} disabled={loading} icon={<><path d="M21 12a9 9 0 1 1-2.6-6.3M21 4v5h-5" /></>} />
            <TBtn label="模拟数据" onClick={() => setMockOpen(true)} disabled={!editable || !colMeta.length} icon={<><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" /></>} />

            {/* 编辑类操作平铺（高频操作不藏菜单） */}
            <span className="mx-1 h-4 w-px shrink-0 bg-line" />
            <TBtn label="插入行" onClick={() => { setNewRows((r) => [...r, {}]); setNewRowAnchors((a) => [...a, selected]); }} icon={<><rect x="3" y="5" width="18" height="14" rx="1.5" /><path d="M12 9v6M9 12h6" /></>} />
            <TBtn
              label={deleteRowLabel}
              danger
              disabled={deleteRowTargets.length === 0}
              onClick={() => {
                if (!deleteRowTargets.length) return;
                // 批量标记删除：选区（selRows）优先，全部行一次性进入 deleted，
                // 提交时 commit() 会按 deleted 逐行生成 DELETE。
                setDeleted((s) => {
                  const n = new Set(s);
                  for (const ri of deleteRowTargets) n.add(ri);
                  return n;
                });
              }}
              icon={<><rect x="3" y="5" width="18" height="14" rx="1.5" /><path d="M9 12h6" /></>}
            />
            {editable && (
              <>
                <span className="mx-1 h-4 w-px shrink-0 bg-line" />
                <TBtn label={`提交（${dirtyCount}）`} accent disabled={committing || dirtyCount === 0} onClick={() => void commit()} icon={<><path d="M5 13l4 4L19 7" /></>} />
                <TBtn label="回滚" disabled={dirtyCount === 0} onClick={rollback} icon={<><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 6 6v1" /></>} />
              </>
            )}
          </div>
          <div
            ref={gridWrapRef}
            tabIndex={0}
            onScroll={onGridScroll}
            onMouseDown={(e) => {
              // 点击表格区域（非输入框）时把焦点交给容器，保证 Ctrl+A / Ctrl+C 等键盘快捷键能稳定触发
              const t = e.target as HTMLElement;
              if (t.tagName !== 'INPUT' && t.tagName !== 'TEXTAREA') gridWrapRef.current?.focus();
            }}
          onKeyDown={(e) => {
            // Tab：在「结果表格」与「记录视图」间切换（detail 下也必须能切回去；编辑单元格输入框时交给编辑器原生处理）。
            // 注意：必须在下面的 `if (editing || detail) return` 之前处理，否则打开记录视图后 Tab 会被 early-return 吞掉、再也回不去表格。
            // 切换后把焦点交回本容器：detail 切换会使 EditableGrid / RecordDetailView 互相卸载挂载，焦点随之丢到 body，
            // 若不及时重新聚焦，下一次 Tab 收不到本处理器。
            if (e.key === 'Tab' && selected != null) {
              const t = e.target as HTMLElement;
              if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
              e.preventDefault();
              setDetail((d) => !d);
              gridWrapRef.current?.focus();
              return;
            }
            // 单元格正在编辑时，由编辑器原生处理（Ctrl+A/C 等），不拦截
            if (editing || detail) return;
            const mod = e.ctrlKey || e.metaKey;
            // Ctrl/⌘+A：结果网格全选（所有行 + 所有列）
            if (mod && (e.key === 'a' || e.key === 'A')) {
              e.preventDefault();
              setSelRows(new Set(viewRows.map((r) => r.ri)));
              setSelCols(new Set(columns.map((c) => c.name)));
              setColOnlySelection(false);
              return;
            }
            // Ctrl/⌘+C：复制当前选区（无选区则复制整个结果）为 TSV，便于粘到 Excel
            if (mod && (e.key === 'c' || e.key === 'C')) {
              const cols = columns.filter((c) => selCols.size === 0 || selCols.has(c.name));
              if (cols.length === 0 || viewRows.length === 0) return;
              const lines: string[] = [cols.map((c) => c.name).join('\t')];
              for (const { ri, row } of viewRows) {
                if (selRows.size > 0 && !selRows.has(ri)) continue;
                lines.push(cols.map((c) => {
                  const v = edits[`${ri}::${c.name}`] ?? row[c.name];
                  return cellCopyText(v, c.dataType);
                }).join('\t'));
              }
              e.preventDefault();
              copyText(lines.join('\n'));
              return;
            }
          }}
          className="min-h-0 flex-1 overflow-auto bg-bg outline-none"
        >
          {error ? (
            <ErrorBox message={error} onRetry={() => void reload()} />
          ) : result && detail && selected != null ? (
            /* 记录视图：选中行竖排展示（Tab 再次按下还原表格），双击值单元格进入编辑（与表格同款编辑器） */
            <RecordDetailView
              columns={columns}
              pkCols={pkCols}
              comments={colComments}
              rows={displayRows}
              ri={selected}
              edits={edits}
              deleted={deleted.has(selected)}
              editable={editable}
              editing={editing}
              onCellDblClick={(ri2, col) => setEditing({ ri: ri2, col })}
              onCellChange={(ri2, col, val) => setEdit(ri2, col, val)}
              onEditEnd={() => setEditing(null)}
              onCommitShortcut={commitViaShortcut}
              onBack={() => setDetail(false)}
            />
          ) : result ? (
            <EditableGrid
              columns={columns}
              pkCols={pkCols}
              comments={colComments}
              displayRows={viewRows}
              newRows={newRows}
              newRowAnchors={newRowAnchors}
              edits={edits}
              deleted={deleted}
              editing={editing}
              selected={selected}
              curCol={curCol}
              selRows={selRows}
              selCols={selCols}
              editable={editable}
              sort={sort}
              onCellDblClick={(ri, col) => setEditing({ ri, col })}
              onBlobClick={(ri, col) => setBlobCell({ value: baseRows[ri]?.[col], column: col })}
              onCellChange={(ri, col, val) => setEdit(ri, col, val)}
              onEditEnd={() => setEditing(null)}
              onCommitShortcut={commitViaShortcut}
              onNewChange={(i, col, val) =>
                setNewRows((r) => r.map((row, idx) => (idx === i ? { ...row, [col]: val } : row)))
              }
              onNewCellContextMenu={(i, col, x, y) => setNewCellMenu({ x, y, ni: i, col })}
              onCellMouseDown={onCellMouseDown}
              onCellMouseEnter={onCellMouseEnter}
              onHeaderMouseDown={onHeaderMouseDown}
              onHeaderMouseEnter={onHeaderMouseEnter}
              onGutterMouseDown={onGutterMouseDown}
              onGutterMouseEnter={onGutterMouseEnter}
              onCellContextMenu={(ri, col, x, y, isNull) => {
                // 若右键落在当前矩形选区内，保留多选；否则定位到该格
                if (!(selRows.has(ri) && selCols.has(col))) {
                  bulkTypeBufRef.current = '';
                  applyRect(ri, col, ri, col);
                }
                setGridCellMenu({ x, y, ri, col, isNull });
              }}
              onSort={toggleSort}
              isPg={isPg}
              scrollRef={gridWrapRef}
            />
          ) : (
            <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-dim">加载中…</div>
          )}
          {/* 数据网格值单元格右键菜单（置 NULL / 复制 / 粘贴 / 编辑） */}
          {gridCellMenu && (
            <ContextMenu
              x={gridCellMenu.x}
              y={gridCellMenu.y}
              items={buildGridCellMenu()}
              onClose={() => setGridCellMenu(null)}
            />
          )}
          {/* 新增行单元格右键菜单（粘贴 / 高级粘贴 / 清空 / 删除此行） */}
          {newCellMenu && (
            <ContextMenu
              x={newCellMenu.x}
              y={newCellMenu.y}
              items={buildNewCellMenu()}
              onClose={() => setNewCellMenu(null)}
            />
          )}
        </div>
        </>
      ) : subTab === 'columns' ? (
        /* 列结构子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
        <div className="flex min-h-0 flex-1 flex-col p-2.5">
          {error ? (
            <ErrorBox message={error} onRetry={() => void reload()} />
          ) : (
            <ColumnsView meta={colMeta} loading={loading} ddlMsg={ddlMsg} dialect={conn?.kind ?? ''} db={db} table={table} onExecDdl={execStructureDdl} onPreviewAlter={(oldName, spec) => api.alterColumnPreview(connId, db, table, oldName, spec, pgDb)} />
          )}
        </div>
      ) : subTab === 'indexes' ? (
        /* 索引子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
        <div className="flex min-h-0 flex-1 flex-col p-2.5">
          <IndexListView
            items={indexes}
            loading={designLoading}
            error={designErr}
            ddlMsg={ddlMsg}
            onReload={() => { setDesignLoaded(new Set([...designLoaded].filter((x) => x !== 'indexes'))); void loadDesign('indexes'); }}
            onAdd={() => setAddIdxOpen(true)}
          />
        </div>
      ) : subTab === 'foreign' ? (
        /* 外键子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
        <div className="flex min-h-0 flex-1 flex-col p-2.5">
          <ForeignKeyListView
            items={fks}
            loading={designLoading}
            error={designErr}
            ddlMsg={ddlMsg}
            onReload={() => { setDesignLoaded(new Set([...designLoaded].filter((x) => x !== 'foreign'))); void loadDesign('foreign'); }}
            onAdd={() => setAddFkOpen(true)}
          />
        </div>
      ) : subTab === 'triggers' ? (
        /* 触发器子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
        <div className="flex min-h-0 flex-1 flex-col p-2.5">
          <TriggerListView
            items={trigs}
            loading={designLoading}
            error={designErr}
            ddlMsg={ddlMsg}
            onReload={() => { setDesignLoaded(new Set([...designLoaded].filter((x) => x !== 'triggers'))); void loadDesign('triggers'); }}
            onAdd={() => setAddTrigOpen(true)}
            onDrop={(name) => void dropTrigger(name)}
            onToggle={(name, enable) => void toggleTrigger(name, enable)}
            canToggle={isPg}
          />
        </div>
      ) : subTab === 'info' ? (
        /* 对象信息子页：大小/行数/引擎/字符集/列统计 + 表注释编辑 */
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
            <span className="text-2xs text-dim">表注释</span>
            <Input value={tableComment} onChange={(e) => setTableComment(e.target.value)} placeholder="输入表注释…" className="h-8 max-w-[420px] text-xs" />
            <Button size="sm" className="h-8" onClick={() => void saveTableComment()}>保存注释</Button>
            {ddlMsg && <span className="text-2xs text-dim">{ddlMsg}</span>}
          </div>
          <TableInfoPanel connId={connId} schema={db ?? ''} table={table} db={pgDb} kind={effKind ?? undefined} />
        </div>
      ) : (
        /* SQL 预览子页（对齐「用户与权限管理」页的卡片语言） */
        <div className="flex min-h-0 flex-1 flex-col p-2.5">
          <DdlView
            ddl={(effKind === 'view' || effKind === 'mview') && viewDdl != null
              ? viewDdl
              : buildTableDdl(conn?.kind ?? 'postgres', db, table, colMeta, indexes, fks, trigs, tableComment)}
            loading={designLoading}
            error={designErr}
            onSave={(effKind === 'view' || effKind === 'mview')
              ? async (sql) => {
                  await api.saveViewDefinition(connId, effKind, db ?? '', table, sql, pgDb);
                  // 保存后重新取定义，DdlView 的 useEffect 会同步 draft 并退出编辑态
                  const d = await api.getViewDefinition(connId, effKind, db ?? '', table, pgDb);
                  setViewDdl(d.ddl);
                }
              : undefined}
          />
        </div>
      )}

      {/* 底部状态条（v7 精致风）：翻页组 / 数据状态组 / 右侧编辑提示，信息分组清晰 */}
      <div className="flex h-9 shrink-0 items-center gap-3 border-t border-line bg-gradient-to-b from-panel to-panel2/60 px-3.5 text-[length:calc(var(--pref-fs)*0.82)] text-dim">
        {/* 翻页导航（首页 / 上一页 / 下一页） */}
        <div className="flex items-center gap-0.5 rounded-lg border border-line bg-bg p-0.5 shadow-sm">
          <Button variant="ghost" size="sm" className="h-5 w-5 px-0" onClick={() => void gotoTbPage(0)} disabled={loading || tbPage === 0} title="第一页">
            <Icon name="chevronLeft" className="h-3 w-3"  />
          </Button>
          <Button variant="ghost" size="sm" className="h-5 w-5 px-0" onClick={() => void gotoTbPage(tbPage - 1)} disabled={loading || tbPage === 0} title="上一页">
            <Icon name="chevronLeft-2" className="h-3 w-3"  />
          </Button>
          <Button variant="ghost" size="sm" className="h-5 w-5 px-0" onClick={() => void gotoTbPage(tbPage + 1)} disabled={loading || !hasMore} title="下一页">
            <Icon name="chevronLeft-3" className="h-3 w-3"  />
          </Button>
        </div>
        <span className="flex items-center gap-1.5 whitespace-nowrap text-dim">每页
          <select
            value={limit}
            onChange={(e) => {
              const lim = Number(e.target.value);
              setLimit(lim);
              void reload(lim);
            }}
            className="h-5 rounded border border-line bg-panel px-1 font-mono text-2xs tabular-nums text-fg outline-none focus:border-accent"
            title="结果行数上限（修改后立即重新查询）"
          >
            {LIMITS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
          行 · 第 <b className="font-mono font-semibold tabular-nums text-fg">{tbPage + 1}</b> 页
        </span>
        {subTab === 'data' && result ? (
          <>
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
              已载入
              <span className="rounded bg-accent/10 px-1.5 py-px font-mono font-semibold tabular-nums text-accent">{viewRows.length}</span>
              行
              {loadingMore ? <span className="text-dim">· 正在加载更多…</span> : null}
              {hasMore ? (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                  className="ml-0.5 h-auto rounded-full border border-accent/30 bg-accent/5 px-2 py-0.5 text-2xs font-medium text-accent hover:bg-accent/15"
                  title="点击加载下一页（不依赖滚动自动加载）"
                >
                  {loadingMore ? '加载中…' : '加载更多'}
                </Button>
              ) : null}
              {hasWhere || hasOrder || qf.trim() ? <span className="rounded bg-warning/10 px-1.5 py-px text-warning">已筛选</span> : null}
              <span className="rounded border border-line bg-panel/70 px-1.5 py-px font-mono tabular-nums">{(result.elapsedMs / 1000).toFixed(3)}s</span>
              {fetchedAt ? <span className="font-mono text-dim2">{fetchedAt}</span> : null}
            </span>
            <div className="ml-auto flex items-center gap-3">
              {selected != null && curCol ? (
                <span className="shrink-0 rounded border border-line bg-panel/70 px-1.5 py-px font-mono tabular-nums">行 {viewRows.findIndex((e) => e.ri === selected) + 1}, 列 {colOrder(curCol) + 1}</span>
              ) : (
                <span className="flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-success">
                  <Icon name="edit" className="h-3 w-3" strokeWidth={1.8} />
                  双击单元格可直接编辑
                </span>
              )}
              <span className="h-3.5 w-px bg-line" />
              <Button
                variant="ghost" size="sm" className="h-6 gap-1 px-2 hover:bg-accent/10 hover:text-accent"
                onClick={() => {
                  if (selected == null || !curCol) return;
                  const key = `${selected}::${curCol}`;
                  const raw = edits[key] !== undefined ? edits[key] : result?.rows[selected]?.[curCol];
                  const rawDt = columns.find((c) => c.name === curCol)?.dataType;
                  copyText(raw === null || raw === undefined ? '' : cellCopyText(raw, rawDt));
                }}
                disabled={!(subTab === 'data' && selected != null && curCol)}
                title="复制选中单元格值"
              >
                复制
              </Button>
            </div>
          </>
        ) : (
          <span className="ml-auto" title={result && subTab === 'data' ? result.sql : undefined}>
            {subTab === 'columns'
              ? `${colMeta.length} 列`
              : subTab === 'indexes'
                ? `${indexes.length} 个索引`
                : subTab === 'foreign'
                  ? `${fks.length} 个外键`
                  : subTab === 'triggers'
                    ? `${trigs.length} 个触发器`
                    : subTab === 'ddl'
                      ? 'SQL 预览'
                      : subTab === 'info'
                        ? '对象信息'
                        : ''}
          </span>
        )}
      </div>

      {/* 新增索引对话框（索引子页） */}
      {addIdxOpen && (
        <AddIndexDialog
          isPg={isPg}
          columns={colMeta.map((c) => c.name)}
          tableName={table}
          onCancel={() => setAddIdxOpen(false)}
          onSubmit={(name, cols, unique, method) => {
            setAddIdxOpen(false);
            void submitCreateIndex(name, cols, unique, method);
          }}
        />
      )}

      {/* 新增外键对话框（外键子页） */}
      {addFkOpen && (
        <AddForeignKeyDialog
          isPg={isPg}
          connId={connId}
          schema={db}
          pgDb={pgDb || undefined}
          columns={colMeta.map((c) => c.name)}
          tableName={table}
          onCancel={() => setAddFkOpen(false)}
          onSubmit={(name, cols, refTable, refCols, onDelete, onUpdate) => {
            setAddFkOpen(false);
            void submitCreateForeignKey(name, cols, refTable, refCols, onDelete, onUpdate);
          }}
        />
      )}

      {/* 新建触发器对话框（触发器子页） */}
      {addTrigOpen && (
        <AddTriggerDialog
          isPg={isPg}
          tableName={table}
          onCancel={() => setAddTrigOpen(false)}
          onSubmit={(name, timing, event, body) => {
            setAddTrigOpen(false);
            void submitCreateTrigger(name, timing, event, body);
          }}
        />
      )}

      <BlobViewer
        open={blobCell != null}
        onOpenChange={(v) => { if (!v) setBlobCell(null); }}
        value={blobCell?.value}
        column={blobCell?.column ?? ''}
        tableName={table}
      />

      <MockDataDialog
        open={mockOpen}
        onOpenChange={setMockOpen}
        connId={connId}
        db={db}
        table={table}
        columns={colMeta}
        dialect={conn?.kind}
        onWritten={() => void reload()}
      />
    </div>
  );
}

