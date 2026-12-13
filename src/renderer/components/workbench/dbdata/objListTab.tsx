import { useEffect, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { ContextMenu, type MenuItem } from '@renderer/components/common/ContextMenu';
import { api } from '@renderer/api';
import { Button } from '@renderer/components/ui/button';
import { Badge } from '@renderer/components/ui/badge';
import { Table, TableBody, TableHead, TableHeader, TableRow, TableCell } from '@renderer/components/ui/table';
import { cn } from '@renderer/utils/cn';
import { useAppStore } from '@renderer/store/appStore';
import { useConnections } from '@renderer/store/connectionStore';
import { ErrorBox } from '@renderer/components/common/States';
import { CreateTableDialog } from '@renderer/components/common/CreateTableDialog';
import { ViewBuilderDialog } from './ViewBuilderDialog';
import { GenerateSqlDialog } from './GenerateSqlDialog';
import { errMsg } from '@renderer/utils/errMsg';
import { useTabVisible } from '@renderer/utils/useTabVisible';
import { confirmDialog, promptDialog } from '@renderer/components/common/PromptDialog';
import type { DbTab } from '@renderer/store/appStore';
import type { DbObjectMeta } from '@shared/types';
import { fmtBytes, fmtNum, hasStorage, objFilterCache } from './shared';

/* ——————————————— 列宽拖拽（表/视图清单共用一套列定义）——————————————— */

/** 清单表格的列 key（与表头渲染顺序一致；不含复选框列，其宽度固定） */
type ObjListColKey = 'name' | 'comment' | 'rows' | 'size' | 'engine' | 'created' | 'updated';

/** 各列默认宽度（px）：名称/注释占比最大，数字与时间列窄而等宽 */
const OBJLIST_COL_DEFAULT: Record<ObjListColKey, number> = {
  name: 240,
  comment: 260,
  rows: 90,
  size: 80,
  engine: 100,
  created: 150,
  updated: 150,
};
/** 拖拽宽度上下限：过窄会挤坏内容，过宽会吃掉横向空间 */
const OBJLIST_COL_MIN = 56;
const OBJLIST_COL_MAX = 640;
/** 列宽持久化 key：表 / 视图 / 物化视图共用一套宽度，切标签不丢 */
const OBJLIST_COL_LS = 'dataroost:objlist-colw:v1';

/**
 * 生成表/视图（含物化视图）注释 DDL，跨方言：
 * - MySQL：`ALTER TABLE \`schema\`.\`table\` COMMENT='...'`（空串表示清除）；
 * - PostgreSQL / openGauss(Vastbase) / Oracle：`COMMENT ON TABLE "schema"."table" IS '...'`
 * 单引号统一转义为两个单引号。
 */
function tableCommentSql(kind: string | undefined, schema: string | undefined, table: string, comment: string): string {
  const esc = (s: string) => s.replace(/'/g, "''");
  if (kind === 'mysql') {
    const q = (s: string) => '`' + s.replace(/`/g, '``') + '`';
    const t = schema ? `${q(schema)}.${q(table)}` : q(table);
    return `ALTER TABLE ${t} COMMENT='${esc(comment)}';`;
  }
  const qId = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const t = schema ? `${qId(schema)}.${qId(table)}` : qId(table);
  return `COMMENT ON TABLE ${t} IS '${esc(comment)}';`;
}

/**
 * 生成清空表（TRUNCATE）DDL，跨方言：
 * - MySQL：`TRUNCATE TABLE \`schema\`.\`table\``
 * - PostgreSQL / openGauss(Vastbase) / Oracle：`TRUNCATE TABLE "schema"."table"`
 * 不加 CASCADE：被外键引用时让数据库报错，避免误清关联表。
 */
function truncateTableSql(kind: string | undefined, schema: string | undefined, table: string): string {
  if (kind === 'mysql') {
    const q = (s: string) => '`' + s.replace(/`/g, '``') + '`';
    const t = schema ? `${q(schema)}.${q(table)}` : q(table);
    return `TRUNCATE TABLE ${t};`;
  }
  const qId = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const t = schema ? `${qId(schema)}.${qId(table)}` : qId(table);
  return `TRUNCATE TABLE ${t};`;
}

/** 读取持久化列宽；localStorage 不可用或数据损坏时回退默认宽度 */
function loadColWidths(): Record<ObjListColKey, number> {
  const base = { ...OBJLIST_COL_DEFAULT };
  try {
    const raw = localStorage.getItem(OBJLIST_COL_LS);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<Record<ObjListColKey, number>>;
    for (const key of Object.keys(base) as ObjListColKey[]) {
      const v = saved[key];
      if (typeof v === 'number' && v >= OBJLIST_COL_MIN && v <= OBJLIST_COL_MAX) base[key] = v;
    }
  } catch {
    /* 忽略损坏数据，用默认宽度 */
  }
  return base;
}

/**
 * 可拖拽表头单元格（基于 shadcn TableHead）：右缘 5px 命中区，悬停 / 拖拽时显示主色细线；
 * 双击命中区还原该列默认宽度。宽度通过 style 写到 th，交给表格自动布局。
 */
function ColTh({
  width,
  align,
  dragging,
  onDragStart,
  onReset,
  sortable,
  sortDir,
  onSort,
  children,
}: {
  width: number;
  align?: 'right';
  dragging: boolean;
  onDragStart: (e: React.MouseEvent) => void;
  onReset: () => void;
  /** 是否可排序（展示升降序指示） */
  sortable?: boolean;
  /** 当前排序方向（null = 未排序，显示中性双箭头） */
  sortDir?: 'asc' | 'desc' | null;
  onSort?: () => void;
  children: React.ReactNode;
}) {
  return (
    <TableHead
      className={cn(
        'group/th relative h-[34px] border-b border-border py-0',
        align === 'right' ? 'text-right' : 'text-left',
      )}
      style={{ width }}
      title={sortable ? '点击排序，右缘拖拽调整列宽（双击还原默认宽度）' : undefined}
      onClick={sortable ? onSort : undefined}
    >
      <span className={cn('flex items-center gap-1 truncate', align === 'right' && 'justify-end', sortable && 'cursor-pointer')}>
        <span className="truncate">{children}</span>
        {sortable && (
          <span className="shrink-0 font-normal text-muted-foreground">
            {sortDir === 'asc' ? '↑' : sortDir === 'desc' ? '↓' : '↕'}
          </span>
        )}
      </span>
      <span
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整列宽，双击还原默认宽度"
        onMouseDown={onDragStart}
        onDoubleClick={(e) => {
          e.preventDefault();
          onReset();
        }}
        className="absolute right-0 top-0 z-10 h-full w-[5px] cursor-col-resize"
      >
        {/* 表头列分隔线 = 主体单元格同款 border-border/60（颜色粗细全表统一）；
            悬停/拖拽时叠主色细线提示可拖拽，平时透明不与边框撞色 */}
        <span
          className={`pointer-events-none absolute inset-y-0 right-0 w-[2px] transition-colors ${
            dragging ? 'bg-primary' : 'bg-transparent group-hover/th:bg-primary'
          }`}
        />
      </span>
    </TableHead>
  );
}

export function ObjListTab({ tab }: { tab: Extract<DbTab, { type: 'objlist' }> }) {
  const openDbTab = useAppStore((s) => s.openDbTab);
  // 常驻挂载：隐藏 tab 的 Ctrl+F/Cmd+A 不能抢焦点或切换勾选
  const { ref: rootRef, isHidden } = useTabVisible();
  const [items, setItems] = useState<DbObjectMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** 搜索关键字（Ctrl+F 聚焦，实时过滤名称/注释）；初值从缓存恢复，切换标签后不丢失 */
  const [kw, setKw] = useState(() => objFilterCache.get(tab.id) ?? '');
  const searchRef = useRef<HTMLInputElement>(null);
  /** 右键菜单：{x,y} 为屏幕坐标；item 为右键的具体对象（无则代表空白区，仅提供新建/刷新） */
  const [menu, setMenu] = useState<{ x: number; y: number; item?: DbObjectMeta } | null>(null);
  /** 生成脚本对话框：当前对象名 */
  const [genSqlFor, setGenSqlFor] = useState<string | null>(null);
  /** 新建/编辑表弹窗（本地渲染，创建成功后刷新清单） */
  const [createOpen, setCreateOpen] = useState(false);
  const [editName, setEditName] = useState<string | undefined>(undefined);
  /** 视图/物化视图可视化配置向导 */
  const [viewBuilderOpen, setViewBuilderOpen] = useState(false);
  /** 行内重命名：正在改名的对象名 + 输入框当前值 */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameVal, setRenameVal] = useState('');
  /** 单击选中行（纯视觉，双击/菜单打开数据） */
  const [selName, setSelName] = useState<string | null>(null);
  /** 列宽（拖拽调节，按列 key 持久化到 localStorage） */
  const [colW, setColW] = useState<Record<ObjListColKey, number>>(loadColWidths);
  /** 正在拖拽的列：用于表头分隔线高亮 */
  const [dragCol, setDragCol] = useState<ObjListColKey | null>(null);
  /** 复选框多选（批量删除用；与单击选中行相互独立） */
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  /** 排序：默认按名称升序（与参考设计一致），再次点击同一列切换升降序 */
  const [sort, setSort] = useState<{ key: ObjListColKey; dir: 'asc' | 'desc' }>({ key: 'name', dir: 'asc' });

  useEffect(() => {
    try {
      localStorage.setItem(OBJLIST_COL_LS, JSON.stringify(colW));
    } catch {
      /* 隐私模式 / 配额满时忽略：宽度本次会话仍生效 */
    }
  }, [colW]);

  /** 按住列边界开始拖拽：全局监听 move/up，光标锁定 col-resize（与侧栏分隔线同一范式） */
  const startColDrag = (key: ObjListColKey) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colW[key];
    setDragCol(key);
    document.body.style.cursor = 'col-resize';
    const onMove = (ev: MouseEvent) => {
      setColW((prev) => ({
        ...prev,
        [key]: Math.min(OBJLIST_COL_MAX, Math.max(OBJLIST_COL_MIN, startW + (ev.clientX - startX))),
      }));
    };
    const onUp = () => {
      setDragCol(null);
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  /** 还原单列默认宽度（双击列边界触发） */
  const resetCol = (key: ObjListColKey) => setColW((prev) => ({ ...prev, [key]: OBJLIST_COL_DEFAULT[key] }));

  /** 可排序列：点击切换升/降序（名称按本地字典序，时间按字符串序，数字按数值） */
  const toggleSort = (key: ObjListColKey) =>
    setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));

  /** 表头单元格简写：统一绑好宽度 / 拖拽 / 还原 */
  const colTh = (key: ObjListColKey, label: string, align?: 'right') => (
    <ColTh
      key={key}
      width={colW[key]}
      align={align}
      dragging={dragCol === key}
      onDragStart={startColDrag(key)}
      onReset={() => resetCol(key)}
      sortDir={sort.key === key ? sort.dir : null}
      onSort={() => toggleSort(key)}
      sortable
    >
      {label}
    </ColTh>
  );

  const kindLabel = tab.kind === 'table' ? '表' : tab.kind === 'view' ? '视图' : '物化视图';
  /** 对象类型对应的线性图标（表 / 视图 / 物化视图） */
  const kindIcon = tab.kind === 'table' ? 'table-2' : tab.kind === 'view' ? 'eye' : 'table-3';
  const connObj = useConnections((s) => s.connections.find((c) => c.id === tab.connId));
  const dialectLabel = connObj?.kind === 'oracle' ? 'Oracle' : connObj?.kind === 'mysql' ? 'MySQL' : 'PostgreSQL';

  /**
   * 双击行 / 菜单「打开表数据」：表/视图/物化视图统一打开数据网格（可查询）。
   * 带 objectKind 让 TableTab 在「SQL 预览」子页显示真正的 CREATE VIEW（而非合成 CREATE TABLE）。
   */
  const openTable = (name: string) =>
    openDbTab({
      id: `t:${tab.connId}:${tab.pgDb ?? ''}:${tab.schema}:${name}`,
      connId: tab.connId,
      type: 'table',
      db: tab.schema,
      pgDb: tab.pgDb,
      table: name,
      title: name,
      objectKind: tab.kind,
    });

  /**
   * 「新建」统一入口：表走字段定义弹窗；视图/物化视图走可视化配置向导
   * （视图本质是 SELECT 定义，没有列字段结构，不能用建表弹窗）。
   */
  const createNew = () => {
    if (tab.kind === 'table') {
      setEditName(undefined);
      setCreateOpen(true);
    } else {
      setViewBuilderOpen(true);
    }
  };

  /** 编辑结构：表用字段弹窗；视图/物化视图打开对象标签页（SQL 预览子页可直接改 CREATE VIEW 定义并保存） */
  const editStructure = (name: string) => {
    if (tab.kind === 'table') {
      setEditName(name);
      setCreateOpen(true);
    } else {
      openTable(name);
    }
  };

  /** 开始行内重命名 */
  const startRename = (name: string) => {
    setRenameVal(name);
    setRenaming(name);
  };

  /** 提交重命名（Enter/失焦触发；Esc 在 onKeyDown 里取消） */
  const submitRename = async () => {
    const oldName = renaming;
    setRenaming(null);
    if (!oldName) return;
    const nn = renameVal.trim();
    if (!nn || nn === oldName) return;
    try {
      await api.renameObject(tab.connId, tab.kind, tab.schema, oldName, nn, tab.pgDb);
      await load();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  /** 右键菜单项（按是否右键具体对象生成；破坏性的「删除」固定沉底，与日常操作隔离） */
  const menuItems = (item?: DbObjectMeta): MenuItem[] => {
    const items: MenuItem[] = [];
    if (item) {
      items.push(
        { label: '打开表数据', onClick: () => openTable(item.name) },
        { separator: true, label: '' },
        { label: tab.kind === 'table' ? '编辑结构…' : '编辑定义…', onClick: () => editStructure(item.name) },
        { label: '生成脚本…', onClick: () => setGenSqlFor(item.name) },
        {
          label: `修改${kindLabel}注释…`,
          onClick: () => void (async () => {
            const next = await promptDialog({
              title: `修改${kindLabel}注释：${item.name}`,
              value: item.comment ?? '',
              placeholder: '输入注释，留空则清除',
              allowEmpty: true,
            });
            if (next === null) return;
            try {
              const sql = tableCommentSql(connObj?.kind, tab.schema, item.name, next);
              await api.runSql(tab.connId, sql, connObj?.kind === 'postgres' ? tab.pgDb : undefined);
              await load();
            } catch (e) {
              setError(errMsg(e));
            }
          })(),
        },
        { label: '重命名', onClick: () => startRename(item.name) },
        { separator: true, label: '' },
        { label: `新建${kindLabel}…`, onClick: createNew },
        { label: '刷新', onClick: () => void load() },
        { separator: true, label: '' },
        // 清空表仅对物理表有效（视图/物化视图无 TRUNCATE 语义）
        ...(tab.kind === 'table' ? [{
          label: '清空表数据…',
          danger: true,
          onClick: () => void (async () => {
            const ok = await confirmDialog({
              // 标题固定短文案：长表名放正文用等宽 + break-all 显示，避免撑破弹窗
              title: '确认清空表？',
              description: `表：${item.name}\n将执行 TRUNCATE TABLE 删除表中全部数据（约 ${item.rows ?? 0} 行），表结构保留。此操作不可恢复。`,
              okText: '清空',
              danger: true,
            });
            if (!ok) return;
            try {
              const sql = truncateTableSql(connObj?.kind, tab.schema, item.name);
              await api.runSql(tab.connId, sql, connObj?.kind === 'postgres' ? tab.pgDb : undefined);
              await load();
            } catch (e) {
              setError(errMsg(e));
            }
          })(),
        }] : []),
        { label: '删除', danger: true, onClick: () => void (async () => {
            let deps: string[] = [];
            try { deps = await api.objectDependents(tab.connId, tab.kind, tab.schema, item.name, tab.pgDb); } catch { /* 查询失败不影响删除 */ }
            const desc = deps.length
              ? `检测到 ${deps.length} 个依赖对象，CASCADE 删除会一并删除：\n${deps.slice(0, 10).join('\n')}${deps.length > 10 ? `\n… 等 ${deps.length} 个` : ''}\n\n此操作不可恢复。`
              : '此操作不可恢复。';
            if (!(await confirmDialog({ title: `确认删除${kindLabel}「${item.name}」？`, description: desc, okText: '删除', danger: true }))) return;
            try {
              await api.dropObject(tab.connId, tab.kind, tab.schema, item.name, tab.pgDb, true);
              await load();
            } catch (e) {
              setError(errMsg(e));
            }
          })() },
      );
    } else {
      items.push(
        { label: `新建${kindLabel}…`, onClick: createNew },
        { label: '刷新', onClick: () => void load() },
      );
    }
    return items;
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.listObjectsMeta(tab.connId, tab.kind, tab.schema, tab.pgDb));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.connId, tab.kind, tab.schema, tab.pgDb]);

  /** 筛选关键字同步进缓存：卸载（切走标签 / 刷新重挂载）后再回来可恢复 */
  useEffect(() => {
    objFilterCache.set(tab.id, kw);
  }, [tab.id, kw]);

  /** Cmd+A 兜底：焦点在文本输入框时全选框内文本；焦点在表格区时全选/取消当前筛选可见的所有行 */
  const toggleAllRef = useRef<() => void>(() => {});
  useEffect(() => {
    const isTextEditable = (el: Element | null): boolean => {
      if (!el) return false;
      const t = el.tagName;
      if (t === 'TEXTAREA' || (el as HTMLElement).isContentEditable) return true;
      if (t === 'INPUT') {
        const ty = (el as HTMLInputElement).type;
        return ty === 'text' || ty === 'search' || ty === 'password' || ty === 'url' || ty === 'email' || ty === 'number';
      }
      return false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (isHidden()) return; // 常驻挂载：隐藏 tab 不响应全局快捷键
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === 'f') {
        // Ctrl+F / Cmd+F：聚焦搜索框并全选（DBeaver 同款快捷键）
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (key === 'a') {
        const ae = document.activeElement;
        if (isTextEditable(ae)) {
          // 焦点在文本输入：兜底显式全选（原生通常已支持，这里保证生效）
          (ae as HTMLInputElement).select?.();
        } else {
          // 焦点在表格区：全选 / 取消当前筛选可见的所有行（与表头复选框语义一致）
          e.preventDefault();
          toggleAllRef.current();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // isHidden 通过 ref 读取最新值，无需进依赖数组；onKey 内已按可见性短路
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const k = kw.trim().toLowerCase();
  /** 筛选：名称 / 注释命中即可 */
  const listed = (items ?? []).filter(
    (it) => !k || it.name.toLowerCase().includes(k) || (it.comment ?? '').toLowerCase().includes(k),
  );
  /** 排序：默认按名称升序；数字按数值，时间/名称按字符串（ISO 时间天然有序） */
  const filtered = [...listed].sort((a, b) => {
    const mul = sort.dir === 'asc' ? 1 : -1;
    switch (sort.key) {
      case 'rows':
        return ((a.rows ?? 0) - (b.rows ?? 0)) * mul;
      case 'size':
        return ((a.sizeBytes ?? 0) - (b.sizeBytes ?? 0)) * mul;
      case 'created':
        return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') * mul;
      case 'updated':
        return (a.updatedAt ?? '').localeCompare(b.updatedAt ?? '') * mul;
      case 'comment':
        return (a.comment ?? '').localeCompare(b.comment ?? '') * mul;
      case 'engine':
        return (a.engine ?? '').localeCompare(b.engine ?? '') * mul;
      default:
        return a.name.localeCompare(b.name) * mul;
    }
  });
  /** 引擎列仅在有引擎数据时展示（MySQL 有 / PG、Oracle 无） */
  const showEngine = hasStorage(tab.kind) && !!items?.some((it) => it.engine);
  /** 表格总列数：复选框 + 名称 + 注释 +（行数/大小）+（引擎）+ 创建时间 + 修改时间 */
  const colCount = 4 + (hasStorage(tab.kind) ? 2 : 0) + (showEngine ? 1 : 0);
  /** 当前可见行的勾选状态：全选 / 部分选（不确定态） */
  const checkedVisible = filtered.filter((it) => checked.has(it.name)).length;
  const allChecked = filtered.length > 0 && checkedVisible === filtered.length;
  const someChecked = checkedVisible > 0 && !allChecked;
  /** 表头全选：对当前筛选结果整体勾选/取消 */
  const toggleAll = () =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (allChecked) filtered.forEach((it) => next.delete(it.name));
      else filtered.forEach((it) => next.add(it.name));
      return next;
    });
  const toggleOne = (name: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  /** 把最新的 toggleAll 暴露给 Cmd+A 监听（避免闭包捕获到过期的 filtered） */
  toggleAllRef.current = toggleAll;
  /** 批量删除（勾选后出现的红色按钮）：逐个删除并刷新，结果写回错误条/状态 */
  const batchDelete = async () => {
    const names = [...checked].filter((n) => items?.some((x) => x.name === n));
    if (!names.length) return;
    // 批量删也查依赖，汇总提示（避免静默 CASCADE 掉依赖对象）
    const depSets = await Promise.all(names.map(async (n) => {
      try { return await api.objectDependents(tab.connId, tab.kind, tab.schema, n, tab.pgDb); } catch { return []; }
    }));
    const allDeps = [...new Set(depSets.flat())];
    const desc = allDeps.length
      ? `检测到 ${allDeps.length} 个依赖对象，CASCADE 删除会一并删除：\n${allDeps.slice(0, 10).join('\n')}${allDeps.length > 10 ? `\n… 等 ${allDeps.length} 个` : ''}\n\n此操作不可恢复。`
      : '此操作不可恢复。';
    if (!(await confirmDialog({
      title: `确认删除选中的 ${names.length} 个${kindLabel}？`,
      description: desc,
      okText: '删除',
      danger: true,
    }))) return;
    setLoading(true);
    const failed: string[] = [];
    for (const name of names) {
      try {
        await api.dropObject(tab.connId, tab.kind, tab.schema, name, tab.pgDb, true);
      } catch {
        failed.push(name);
      }
    }
    setChecked(new Set());
    if (selName && names.includes(selName)) setSelName(null);
    await load();
    setError(failed.length ? `${failed.length} 个${kindLabel}删除失败：${failed.join('、')}` : null);
  };

  /** 单元格基础样式：36px 行高 + 行间细横线；不再画列间竖线（保持朴素、无实色分割） */
  const cell = 'h-9 border-b border-border/60 py-0';
  /** 概览统计（一次性归约）：对象数 / 带注释数 / 总行数 / 总占用，供概览条与状态栏复用 */
  const stats = (items ?? []).reduce(
    (acc, it) => {
      acc.withComment += it.comment ? 1 : 0;
      acc.rows += it.rows ?? 0;
      acc.size += it.sizeBytes ?? 0;
      return acc;
    },
    { withComment: 0, rows: 0, size: 0 },
  );
  const rowsEstimated = items?.some((x) => x.rowsEstimated);
  /** 行数微条的相对基准：取当前列表最大行数，把体量差异直观呈现 */
  const maxRows = Math.max(1, ...(items ?? []).map((it) => it.rows ?? 0));
  /** 概览卡配色：图标块渐变 + 数字色，全部用静态类名（保证 Tailwind 正确收集） */
  const statTone = {
    blue: { box: 'bg-gradient-to-br from-blue-500 to-blue-600', num: 'text-blue-600 dark:text-blue-400' },
    cyan: { box: 'bg-gradient-to-br from-cyan-500 to-teal-600', num: 'text-cyan-600 dark:text-cyan-400' },
    violet: { box: 'bg-gradient-to-br from-violet-500 to-purple-600', num: 'text-violet-600 dark:text-violet-400' },
    green: { box: 'bg-gradient-to-br from-emerald-500 to-green-600', num: 'text-emerald-600 dark:text-emerald-400' },
  } as const;
  /** 概览卡：渐变图标块 + 大数字 + 标签，四色区分指标 */
  const statCard = (icon: string, num: string, label: string, tone: keyof typeof statTone) => {
    const t = statTone[tone];
    return (
      <div className="flex min-w-0 items-center gap-2.5 rounded-md border border-border/70 bg-card px-2.5 py-1.5 shadow-sm">
        <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-white shadow-sm', t.box)}>
          <Icon name={icon} className="h-4 w-4" strokeWidth={2} />
        </span>
        <span className="min-w-0">
          <span className={cn('block truncate font-mono text-[length:calc(var(--pref-fs)*1.08)] font-bold leading-tight tabular-nums', t.num)}>{num}</span>
          <span className="block truncate text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">{label}</span>
        </span>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden p-2.5"
      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}
    >
      {/* 统一面板卡：页头 + 概览条 + 表格 + 状态栏（单卡片四段式，无外挂卡片） */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        {/* ① 页头：主色图标片 + 标题徽章 + 搜索 + 操作分组 */}
        <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-primary to-primary/70 text-primary-foreground shadow-sm ring-1 ring-inset ring-primary/20">
            <Icon name={kindIcon} className="h-[18px] w-[18px]" strokeWidth={2} />
          </div>
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <span className="truncate text-[length:calc(var(--pref-fs)*1.02)] font-semibold leading-tight text-foreground">{kindLabel}清单</span>
            <Badge variant="secondary" className="h-[19px] rounded px-1.5 font-mono text-[length:calc(var(--pref-fs)*0.82)] font-medium tabular-nums text-muted-foreground">
              {items ? items.length : '—'}
            </Badge>
          </div>
          {/* 连接元信息：方言 / 模式，用细分隔的等宽小字，避免与标题抢层级 */}
          <div className="hidden min-w-0 shrink items-center gap-1.5 truncate font-mono text-[length:calc(var(--pref-fs)*0.88)] text-muted-foreground lg:flex">
            <span className="rounded border border-border bg-muted/60 px-1.5 py-px">{dialectLabel}</span>
            <Icon name="chevronRight" className="h-3 w-3 shrink-0 text-muted-foreground/50" />
            <span className="truncate">{tab.schema}</span>
          </div>
          <div className="min-w-0 flex-1" />
          <div className="relative flex h-[30px] w-64 shrink-0 items-center">
            <Icon name="search" className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
            <input
              ref={searchRef}
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder={`筛选${kindLabel}名 / 注释（Ctrl+F）`}
              spellCheck={false}
              className="h-full w-full rounded-md border border-input bg-background pl-8 pr-8 text-[length:calc(var(--pref-fs)*0.9)] text-foreground shadow-sm outline-none transition-all placeholder:text-muted-foreground focus:border-primary/50 focus:ring-2 focus:ring-primary/15"
            />
            {kw && (
              <button onClick={() => setKw('')} className="absolute right-2 text-muted-foreground transition-colors hover:text-foreground" title="清空搜索">
                <Icon name="close" className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {checked.size > 0 && (
              <Button
                variant="outline"
                size="sm"
                className="h-[30px] border-destructive/50 text-destructive hover:bg-destructive/10"
                title={`删除选中的 ${checked.size} 个${kindLabel}`}
                onClick={() => void batchDelete()}
              >
                <Icon name="trash" className="h-3.5 w-3.5" />
                删除
              </Button>
            )}
            <Button variant="ghost" size="icon" className="h-[30px] w-[30px]" onClick={() => void load()} disabled={loading} title="重新读取对象列表">
              <Icon name="refresh-4" className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.8} />
            </Button>
            <Button size="sm" className="h-[30px]" onClick={createNew}>
              <Icon name="plus-2" className="h-3.5 w-3.5" strokeWidth={2.5} />
              新建{tab.kind === 'table' ? '表' : kindLabel}
            </Button>
          </div>
        </div>

        {/* ② 概览卡：四色渐变统计卡，关键指标一眼可见（响应式：宽屏 4 列 / 窄屏 2 列） */}
        <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-border bg-muted/30 px-3 py-2 sm:grid-cols-4">
          {statCard(kindIcon, String(items?.length ?? 0), `个${kindLabel}`, 'blue')}
          {hasStorage(tab.kind) && statCard('table', `${rowsEstimated ? '≈' : ''}${fmtNum(stats.rows)}`, '总行数', 'cyan')}
          {hasStorage(tab.kind) && statCard('database', fmtBytes(stats.size), '占用空间', 'violet')}
          {statCard('checkCircle', String(stats.withComment), '有注释', 'green')}
        </div>

        {/* ③ 表格：固定列宽 + 紧凑行高。
            注意：shadcn <Table> 自带一层 div.relative.w-full.overflow-auto，sticky 表头
            以它为定位基准 —— 外层这里绝不能再套 overflow-auto（双层滚动容器会让表头跟滚），
            用单行 grid 把高度约束传下去，让 Table 自带容器成为唯一滚动层。 */}
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]">
          {error ? (
            <ErrorBox message={error} onRetry={() => void load()} />
          ) : (
            <Table className="table-fixed text-[length:calc(var(--pref-fs)*0.9)]">
              <TableHeader className="sticky top-0 z-10">
                <TableRow className="bg-muted/80 text-[length:calc(var(--pref-fs)*0.9)] font-semibold text-muted-foreground hover:bg-muted/80">
                  <TableHead className={cn(cell, 'h-[34px] w-10 bg-muted/80 p-0 text-center')}>
                    <input
                      type="checkbox"
                      checked={allChecked}
                      ref={(el) => { if (el) el.indeterminate = someChecked; }}
                      onChange={toggleAll}
                      disabled={!filtered.length}
                      className="h-3.5 w-3.5 align-middle accent-primary"
                      title="全选 / 取消全选（当前筛选结果）"
                      aria-label="全选"
                    />
                  </TableHead>
                  {colTh('name', '名称')}
                  {colTh('comment', '注释')}
                  {hasStorage(tab.kind) && (
                    <>
                      {colTh('rows', '行数', 'right')}
                      {colTh('size', '大小', 'right')}
                      {showEngine && colTh('engine', '引擎')}
                    </>
                  )}
                  {colTh('created', '创建时间')}
                  {colTh('updated', '修改时间')}
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((it) => {
                  const on = selName === it.name;
                  return (
                    <TableRow
                      key={it.name}
                      data-state={on ? 'selected' : undefined}
                      className={cn(
                        'group/row relative cursor-pointer hover:bg-primary/[0.045]',
                        on && 'bg-primary/[0.08] hover:bg-primary/[0.11]',
                      )}
                      title="单击选中，双击打开表数据"
                      onClick={() => setSelName(it.name)}
                      onDoubleClick={() => openTable(it.name)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setMenu({ x: e.clientX, y: e.clientY, item: it });
                      }}
                    >
                      <TableCell className={cn(cell, 'relative p-0 text-center')} onClick={(e) => e.stopPropagation()}>
                        {/* 选中态左侧 2px 主色竖条：放在 td 内（tr 只接受 td/th，直接挂 tr 会被当成匿名单元格挤偏列） */}
                        <span
                          aria-hidden
                          className={cn(
                            'pointer-events-none absolute inset-y-0 left-0 w-0.5 bg-primary transition-opacity',
                            on ? 'opacity-100' : 'opacity-0',
                          )}
                        />
                        <input
                          type="checkbox"
                          checked={checked.has(it.name)}
                          onChange={() => toggleOne(it.name)}
                          className="h-3.5 w-3.5 align-middle accent-primary"
                          aria-label={`选择 ${it.name}`}
                        />
                      </TableCell>
                      <TableCell className={cn(cell, 'font-medium text-foreground')}>
                        <span className="flex min-w-0 items-center gap-2">
                          {/* 对象类型图标：浅色圆角底片 + 主色线性图标，选中时加深 */}
                          <span className={cn(
                            'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded transition-colors',
                            on ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground group-hover/row:bg-primary/10 group-hover/row:text-primary',
                          )}>
                            <Icon name={kindIcon} className="h-3.5 w-3.5" strokeWidth={1.9} />
                          </span>
                          {renaming === it.name ? (
                            /* 行内重命名输入：Enter 提交 / Esc 取消 / 失焦提交；阻断行级双击打开与点击冒泡 */
                            <input
                              autoFocus
                              value={renameVal}
                              onChange={(e) => setRenameVal(e.target.value)}
                              onFocus={(e) => e.target.select()}
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void submitRename();
                                if (e.key === 'Escape') setRenaming(null);
                              }}
                              onBlur={() => void submitRename()}
                              className="w-56 max-w-full rounded border border-primary bg-background px-1.5 py-0.5 font-medium text-foreground outline-none"
                              title="Enter 提交，Esc 取消"
                            />
                          ) : (
                            <span className={cn('truncate font-mono', on && 'text-primary')} title={it.name}>{it.name}</span>
                          )}
                        </span>
                      </TableCell>
                      <TableCell className={cn(cell, 'truncate text-muted-foreground')} title={it.comment ?? undefined}>
                        {it.comment ?? <span className="text-muted-foreground/50">—</span>}
                      </TableCell>
                      {hasStorage(tab.kind) && (
                        <>
                          <TableCell
                            className={cn(cell, 'whitespace-nowrap text-right tabular-nums', it.rows != null && !it.rowsEstimated ? 'text-primary' : 'text-muted-foreground')}
                            title={it.rowsEstimated ? '数据库估算值（精确统计超时或未完成），点击「刷新」重试' : '真实行数'}
                          >
                            <span className="flex flex-col items-end justify-center gap-0.5">
                              {/* 数字（上） */}
                              <span className="leading-none">
                                {it.rowsEstimated && it.rows != null ? `~${fmtNum(it.rows)}` : fmtNum(it.rows)}
                              </span>
                              {/* 行数微条（下）：槽始终占位保证对齐；体量大用暖色渐变突出，0 行为空槽 */}
                              <span className="block h-1 w-14 overflow-hidden rounded-full bg-muted">
                                {it.rows != null && it.rows > 0 && (
                                  <span
                                    className={cn(
                                      'block h-full rounded-full',
                                      (it.rows ?? 0) / maxRows > 0.5
                                        ? 'bg-gradient-to-r from-amber-400 to-orange-500'
                                        : 'bg-gradient-to-r from-primary/50 to-primary',
                                    )}
                                    style={{ width: `${Math.max(6, Math.round(((it.rows ?? 0) / maxRows) * 100))}%` }}
                                  />
                                )}
                              </span>
                            </span>
                          </TableCell>
                          <TableCell className={cn(cell, 'whitespace-nowrap text-right tabular-nums text-muted-foreground')}>
                            {fmtBytes(it.sizeBytes)}
                          </TableCell>
                          {showEngine && (
                            <TableCell className={cn(cell, 'whitespace-nowrap truncate font-mono text-muted-foreground')}>
                              {it.engine ?? <span className="text-muted-foreground/50">—</span>}
                            </TableCell>
                          )}
                        </>
                      )}
                      <TableCell className={cn(cell, 'whitespace-nowrap truncate font-mono text-muted-foreground')} title={it.createdAt ? `创建于：${it.createdAt}` : undefined}>
                        {it.createdAt ?? <span className="text-muted-foreground/50">—</span>}
                      </TableCell>
                      <TableCell className={cn(cell, 'whitespace-nowrap truncate font-mono text-muted-foreground')} title={it.updatedAt ? `最近修改：${it.updatedAt}` : undefined}>
                        {it.updatedAt ?? <span className="text-muted-foreground/50">—</span>}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {!loading && filtered.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={colCount} className="h-56 text-center">
                      <div className="flex flex-col items-center justify-center gap-3 text-muted-foreground">
                        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
                          <Icon name={k ? 'search' : kindIcon} className="h-6 w-6 text-muted-foreground/60" strokeWidth={1.5} />
                        </span>
                        <div className="space-y-1">
                          <div className="text-[length:calc(var(--pref-fs)*0.98)] font-medium text-foreground/80">
                            {items && k ? '没有匹配的对象' : items ? `暂无${kindLabel}` : '正在加载…'}
                          </div>
                          <div className="text-[length:calc(var(--pref-fs)*0.86)]">
                            {items && k ? '试试其他关键字，或清空搜索条件' : items ? '点击右上角「新建」创建第一个对象' : ''}
                          </div>
                        </div>
                        {items && k && (
                          <Button variant="outline" size="sm" className="h-7" onClick={() => setKw('')}>
                            清空搜索
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
        </div>

        {/* ④ 底部状态栏：连接定位（左）+ 汇总统计（右），细字低对比 */}
        <div className="flex h-7 shrink-0 items-center justify-between border-t border-border bg-muted/50 px-4 font-mono text-[length:calc(var(--pref-fs)*0.78)] text-muted-foreground">
          <span className="truncate">
            {items ? `${dialectLabel} · ${tab.schema} · ${items.length} 个${kindLabel}` : ''}
          </span>
          <span className="shrink-0">
            {hasStorage(tab.kind)
              ? `总行数 ${rowsEstimated ? '≈' : ''}${fmtNum(stats.rows)} · 占用 ${fmtBytes(stats.size)}`
              : `${items?.length ?? 0} 个对象`}
          </span>
        </div>
      </div>

      {/* 右键菜单：空白区 → 新建表/刷新；具体对象行 → 打开/编辑结构/删除/新建表/刷新 */}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.item)} onClose={() => setMenu(null)} />}

      {/* 新建/编辑表弹窗（本地渲染，创建成功后刷新清单） */}
      {createOpen && (
        <CreateTableDialog
          connectionId={tab.connId}
          preset={{ db: tab.pgDb, schema: tab.schema, objectKind: tab.kind, editName }}
          onClose={() => { setCreateOpen(false); setEditName(undefined); }}
          onCreated={() => { setCreateOpen(false); setEditName(undefined); void load(); }}
        />
      )}

      {/* 视图/物化视图可视化配置向导 */}
      <ViewBuilderDialog
        open={viewBuilderOpen}
        onOpenChange={setViewBuilderOpen}
        connId={tab.connId}
        schema={tab.schema}
        pgDb={tab.pgDb}
        dialect={connObj?.kind === 'oracle' ? 'oracle' : connObj?.kind === 'mysql' ? 'mysql' : 'postgres'}
        kind={tab.kind === 'mview' ? 'mview' : 'view'}
        onCreated={() => void load()}
      />

      {/* 生成脚本：基于列元数据生成 SELECT/INSERT/UPDATE/DELETE/DDL 模板 */}
      <GenerateSqlDialog
        open={genSqlFor != null}
        onOpenChange={(v) => { if (!v) setGenSqlFor(null); }}
        connId={tab.connId}
        schema={tab.schema}
        table={genSqlFor ?? ''}
        db={connObj?.kind === 'postgres' ? tab.pgDb : undefined}
        dialect={connObj?.kind}
      />
    </div>
  );
}
