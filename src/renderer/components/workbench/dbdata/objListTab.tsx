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

/* ——————————————— 表复制（Navicat 式 Ctrl+C / Ctrl+V）——————————————— */

/** 被复制表的定位信息（模块级单例在多个 ObjListTab 实例间共享，切标签不丢） */
interface CopiedTable {
  connId: string;
  /** PG 跨库库名；MySQL/Oracle 为空 */
  db?: string;
  schema: string;
  name: string;
  kind: 'table' | 'view' | 'mview';
  dialect: string | undefined;
  comment?: string;
}
let tableClipboard: CopiedTable | null = null;

/** 按方言引用标识符（MySQL 反引号，其余双引号） */
function qi(name: string, dialect: string | undefined): string {
  if (dialect === 'mysql') return '`' + name.replace(/`/g, '``') + '`';
  return `"${name.replace(/"/g, '""')}"`;
}
/** 按方言拼限定名 schema.table */
function ql(schema: string | undefined, table: string, dialect: string | undefined): string {
  const t = qi(table, dialect);
  return schema?.trim() ? `${qi(schema, dialect)}.${t}` : t;
}

/**
 * 生成「复制表」SQL 脚本（Navicat 风格：结构 + 数据，含主键/默认值/注释/索引）。
 * - MySQL：`CREATE TABLE ... LIKE ...` 原生完整复制结构，再 `INSERT ... SELECT` 拷数据；
 * - PG / Vastbase(openGauss) / Oracle：按 listColumns 内省结果显式生成 CREATE TABLE，
 *   依次补齐主键、表注释、列注释、数据、普通索引。
 *   PG 标识列需 `OVERRIDING SYSTEM VALUE` 才能写入显式拷贝值。
 * 返回脚本交给 runScript 逐条执行：建表/数据为核心语句，注释/索引失败仅温和提示。
 */
async function buildCloneScript(src: CopiedTable, targetName: string, db: string | undefined): Promise<string> {
  const qTarget = ql(src.schema, targetName, src.dialect);
  const qSource = ql(src.schema, src.name, src.dialect);
  const dialect = src.dialect;
  const esc = (s: string) => s.replace(/'/g, "''");

  // MySQL：LIKE 会一并复制列属性、主键、索引、默认值与 COMMENT，是最完整的方式
  if (dialect === 'mysql') {
    return [`CREATE TABLE ${qTarget} LIKE ${qSource};`, `INSERT INTO ${qTarget} SELECT * FROM ${qSource};`].join('\n');
  }

  const cols = await api.listColumns(src.connId, src.schema ?? '', src.name, db);
  if (!cols.length) throw new Error('无法读取源表字段定义（可能无权限或表已被删除）');
  const pk = cols.filter((c) => c.key === 'PRI').map((c) => c.name);

  const defs = cols.map((c) => {
    let def = `${qi(c.name, dialect)} ${c.fullType || c.dataType}`;
    // PG 标识列：内省只给出 extra='identity'，无法区分 ALWAYS/BY DEFAULT；
    // 统一降级为 BY DEFAULT，既保留自增语义，又允许下面 INSERT 显式拷贝原值。
    const isIdentity = dialect === 'postgres' && /^identity$/i.test(c.extra ?? '');
    if (!c.nullable) def += ' NOT NULL';
    if (c.defaultValue && !isIdentity) def += ` DEFAULT ${c.defaultValue}`;
    if (isIdentity) def += ' GENERATED BY DEFAULT AS IDENTITY';
    return def;
  });
  if (pk.length) {
    const pkSql = pk.map((n) => qi(n, dialect)).join(', ');
    defs.push(dialect === 'oracle' ? `CONSTRAINT "${targetName}_PK" PRIMARY KEY (${pkSql})` : `PRIMARY KEY (${pkSql})`);
  }

  const stmts: string[] = [`CREATE TABLE ${qTarget} (\n  ${defs.join(',\n  ')}\n);`];
  if (src.comment) stmts.push(`COMMENT ON TABLE ${qTarget} IS '${esc(src.comment)}';`);
  for (const c of cols) {
    if (c.comment) stmts.push(`COMMENT ON COLUMN ${qTarget}.${qi(c.name, dialect)} IS '${esc(c.comment)}';`);
  }
  const colList = cols.map((c) => qi(c.name, dialect)).join(', ');
  stmts.push(`INSERT INTO ${qTarget} (${colList}) SELECT ${colList} FROM ${qSource};`);

  // 普通索引（主键索引随 PRIMARY KEY 自动创建，跳过避免重复）
  try {
    const idxs = await api.listIndexes(src.connId, src.schema ?? '', src.name, db);
    let i = 1;
    for (const idx of idxs) {
      const lower = idx.name.toLowerCase();
      if (lower === 'primary' || lower === `${src.name.toLowerCase()}_pkey` || lower === `${src.name.toLowerCase()}_key`) continue;
      const idxCols = idx.columns.map((n) => qi(n, dialect)).join(', ');
      if (!idxCols) continue;
      stmts.push(`CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${qi(`${targetName}_idx${i}`, dialect)} ON ${qTarget} (${idxCols});`);
      i += 1;
    }
  } catch {
    /* 索引内省失败不影响结构/数据主体复制 */
  }
  return stmts.join('\n');
}

/** 生成不冲突的副本名：原名_copy → 原名_copy2 → …（基于当前已存在的对象名集合） */
function nextCopyName(base: string, existing: Set<string>): string {
  const root = `${base}_copy`;
  if (!existing.has(root)) return root;
  let i = 2;
  while (existing.has(`${root}${i}`)) i += 1;
  return `${root}${i}`;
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
        'group/th relative h-[36px] border-b border-line py-0',
        align === 'right' ? 'text-right' : 'text-left',
      )}
      style={{ width }}
      title={sortable ? '点击排序，右缘拖拽调整列宽（双击还原默认宽度）' : undefined}
      onClick={sortable ? onSort : undefined}
    >
      <span className={cn('flex items-center gap-1 truncate text-[length:calc(var(--pref-fs)*0.9)] font-semibold tracking-[.03em]', align === 'right' && 'justify-end', sortable && 'cursor-pointer')}>
        <span className="truncate">{children}</span>
        {sortable && (
          <span className={cn('shrink-0 text-[9px]', sortDir ? 'font-bold text-accent' : 'font-normal text-dim2')}>
            {sortDir === 'asc' ? '▲' : sortDir === 'desc' ? '▼' : '↕'}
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
  /** 表格卡头快速筛选 chip：全部 / 有数据 / 无注释（对齐 v7 设计稿 .tc-head） */
  const [quickFilter, setQuickFilter] = useState<'all' | 'data' | 'nocomment'>('all');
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
  /** 轻量提示条（表复制成功/失败等短暂反馈，3s 后自动消失） */
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 触发提示：清掉上一次计时器，3s 后自动淡出 */
  const showFlash = (msg: string) => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlash(msg);
    flashTimer.current = setTimeout(() => setFlash(null), 3200);
  };
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);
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
  /** 概览卡专用图标：一律用 lucide 内置名，避免 REG 内联 SVG 在渐变图标块里不显示 */
  const kindStatIcon = tab.kind === 'view' ? 'eye' : 'table';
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

  /**
   * 复制表（Ctrl+C / 右键）：记录源表定位到模块级剪贴板，跨标签页共享。
   * 仅物理表/视图/物化视图可复制；同时写入系统剪贴板纯文本，便于跨应用粘贴表名。
   */
  const copyTable = async (name: string) => {
    const meta = (items ?? []).find((x) => x.name === name);
    if (!meta) return;
    tableClipboard = {
      connId: tab.connId,
      db: tab.pgDb,
      schema: tab.schema,
      name,
      kind: tab.kind,
      dialect: connObj?.kind,
      comment: meta.comment,
    };
    showFlash(`已复制${kindLabel}「${name}」· 到目标库按 Ctrl+V 粘贴`);
    try {
      await api.clipboardWrite(`TABLE ${ql(tab.schema, name, connObj?.kind)}`);
    } catch {
      /* 系统剪贴板非必需：应用内单例已足够 */
    }
  };

  /**
   * 粘贴表（Ctrl+V / 右键）：在当前库用 CTAS 建同名副本（结构 + 数据）。
   * 仅当源与目标为同一连接、同一库、同一模式时可直接 CTAS；
   * 跨连接 / 跨库时给出引导（CTAS 无法跨实例读取源表），避免生成错误 SQL。
   */
  const pasteTable = async () => {
    const src = tableClipboard;
    if (!src) {
      showFlash('剪贴板中没有可粘贴的表');
      return;
    }
    if (tab.kind !== 'table' || src.kind !== 'table') {
      showFlash('表复制目前仅支持物理表');
      return;
    }
    const sameConn = src.connId === tab.connId;
    const sameDb = (src.db ?? '') === (tab.pgDb ?? '');
    const sameSchema = src.schema === tab.schema;
    if (!sameConn || !sameDb || !sameSchema) {
      const where = !sameConn ? '不同连接' : !sameDb ? '不同数据库' : '不同模式';
      await confirmDialog({
        title: '源表与目标不在同一位置',
        description: `复制的源表来自${where}，无法用快捷粘贴直接复制。请使用顶部「工具 → 数据传输」选择源表与目标库进行迁移。`,
        okText: '知道了',
        cancelText: undefined,
      });
      return;
    }
    const existing = new Set((items ?? []).map((x) => x.name));
    const suggested = nextCopyName(src.name, existing);
    const target = await promptDialog({
      title: `粘贴${kindLabel}到当前库`,
      value: suggested,
      placeholder: '输入新表名称',
      okText: '粘贴',
      allowEmpty: false,
    });
    if (target === null) return;
    const newName = target.trim();
    if (!newName) return;
    if (existing.has(newName)) {
      showFlash(`已存在名为「${newName}」的${kindLabel}，请换一个名字`);
      return;
    }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(newName)) {
      showFlash('表名只能含字母、数字、下划线，且以字母或下划线开头');
      return;
    }
    try {
      setLoading(true);
      const rowCount = (items ?? []).find((x) => x.name === src.name)?.rows;
      const scriptDb = connObj?.kind === 'postgres' ? tab.pgDb : undefined;
      const sql = await buildCloneScript(src, newName, scriptDb);
      const result = await api.runScript(tab.connId, sql, scriptDb);
      const firstFailed = result.statements.find((s) => !s.ok);
      // 建表 / 数据为核心语句：失败即真失败；注释 / 索引失败只做温和提示
      const coreFailed = firstFailed && (/^CREATE TABLE\b/i.test(firstFailed.sql) || /^INSERT INTO\b/i.test(firstFailed.sql));
      if (firstFailed && coreFailed) {
        showFlash(`粘贴失败：${firstFailed.error ?? '无法创建表'}`);
      } else {
        await load();
        const extraWarn = firstFailed ? ` · 部分${/^COMMENT\b/i.test(firstFailed.sql) ? '注释' : '索引'}未复制` : '';
        showFlash(`已粘贴为「${newName}」· 已复制结构/主键/注释${rowCount != null ? ` · 约 ${fmtNum(rowCount)} 行` : ''}${extraWarn}`);
      }
    } catch (e) {
      showFlash(`粘贴失败：${errMsg(e)}`);
    } finally {
      setLoading(false);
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
        { label: `复制${kindLabel}`, icon: <Icon name="copy" className="h-3.5 w-3.5" />, onClick: () => void copyTable(item.name) },
        { label: `粘贴到当前库…`, icon: <Icon name="paste" className="h-3.5 w-3.5" />, disabled: !tableClipboard, onClick: () => void pasteTable() },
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
  /** Ctrl+C/V 兜底：键盘监听只注册一次，用 ref 读取最新的选中项与复制/粘贴函数（避免闭包捕获旧值） */
  const selNameRef = useRef<string | null>(null);
  const checkedRef = useRef<Set<string>>(new Set());
  const copyTableRef = useRef<(name: string) => void>(() => {});
  const pasteTableRef = useRef<() => void>(() => {});
  selNameRef.current = selName;
  checkedRef.current = checked;
  copyTableRef.current = (name) => void copyTable(name);
  pasteTableRef.current = () => void pasteTable();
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
      } else if (key === 'c' || key === 'v') {
        // Ctrl+C / Ctrl+V：焦点在文本框时交给浏览器原生复制粘贴，不拦截
        if (isTextEditable(document.activeElement)) return;
        // 复制：优先当前单击选中的行；否则取勾选的第一行
        if (key === 'c') {
          const target = selNameRef.current ?? [...checkedRef.current][0];
          if (target) {
            e.preventDefault();
            void copyTableRef.current(target);
          }
        } else if (key === 'v') {
          if (tableClipboard) {
            e.preventDefault();
            void pasteTableRef.current();
          }
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // isHidden 通过 ref 读取最新值，无需进依赖数组；onKey 内已按可见性短路
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const k = kw.trim().toLowerCase();
  /** 筛选：名称 / 注释命中 + 卡头 chip 快筛（全部 / 有数据 / 无注释） */
  const listed = (items ?? []).filter((it) => {
    if (k && !it.name.toLowerCase().includes(k) && !(it.comment ?? '').toLowerCase().includes(k)) return false;
    if (quickFilter === 'data' && !(it.rows != null && it.rows > 0)) return false;
    if (quickFilter === 'nocomment' && !!it.comment) return false;
    return true;
  });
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
  const cell = 'h-[35px] border-b border-line py-0';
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
  const totalObjs = items?.length ?? 0;
  const cov = totalObjs ? Math.round((stats.withComment / totalObjs) * 100) : 0;

  /** 迷你图数据源：行数最多的前 7 张表（真实数据，降序），用于折线/柱状示意 */
  const vizVals = (items ?? [])
    .map((it) => it.rows ?? 0)
    .filter((v) => v > 0)
    .sort((a, b) => b - a)
    .slice(0, 7);
  const vizMax = Math.max(1, ...vizVals);
  const sparkPts = (vizVals.length ? vizVals : [0]).map((v, i, arr) => ({
    x: (i / Math.max(1, arr.length - 1)) * 68,
    y: 38 - (v / vizMax) * 30,
  }));
  const sparkPath = sparkPts
    .map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const sparkLast = sparkPts[sparkPts.length - 1] ?? { x: 68, y: 6 };

  /** c1 折线面积图（真实行数分布） */
  const sparkViz = (
    <svg viewBox="0 0 68 38" className="h-[38px] w-[68px] shrink-0" aria-hidden>
      <defs>
        <linearGradient id="dsSpark" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#165DFF" stopOpacity=".28" />
          <stop offset="1" stopColor="#165DFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${sparkPath} L68 38 L0 38 Z`} fill="url(#dsSpark)" />
      <path d={sparkPath} fill="none" stroke="#165DFF" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={sparkLast.x} cy={sparkLast.y} r="2.4" fill="#165DFF" stroke="#fff" strokeWidth="1.3" />
    </svg>
  );

  /** c2 柱状图（真实行数分布） */
  const barsViz = (
    <svg viewBox="0 0 68 38" className="h-[38px] w-[68px] shrink-0" aria-hidden>
      {sparkPts.map((p, i) => (
        <rect
          key={i}
          x={1 + i * 9.5}
          y={p.y}
          width="7"
          height={38 - p.y}
          rx="1.5"
          fill="#0E9FB0"
          opacity={0.45 + (i / Math.max(1, sparkPts.length - 1)) * 0.55}
        />
      ))}
    </svg>
  );

  /** c3 环形图（真实注释覆盖率） */
  const ringViz = (
    <svg viewBox="0 0 42 42" className="h-[42px] w-[42px] shrink-0" aria-hidden>
      <defs>
        <linearGradient id="dsRing">
          <stop stopColor="#A78BFA" />
          <stop offset="1" stopColor="#7C5CE7" />
        </linearGradient>
      </defs>
      <circle cx="21" cy="21" r="16" fill="none" stroke="#EDF0F5" strokeWidth="4.5" />
      <circle
        cx="21"
        cy="21"
        r="16"
        fill="none"
        stroke="url(#dsRing)"
        strokeWidth="4.5"
        strokeLinecap="round"
        strokeDasharray={`${cov} 100`}
        transform="rotate(-90 21 21)"
      />
      <text x="21" y="24.5" textAnchor="middle" fontSize="9.5" fontWeight="700" fill="#7C5CE7">{cov}%</text>
    </svg>
  );

  /** c4 覆盖率进度条（真实） */
  const progViz = (
    <span className="flex w-[68px] shrink-0 flex-col gap-1.5" aria-hidden>
      <span className="flex justify-between text-[9px] text-dim">
        <span>覆盖率</span>
        <span className="font-semibold text-ok">{cov}%</span>
      </span>
      <span className="block h-[5px] overflow-hidden rounded-[3px] bg-panel3">
        <span className="block h-full rounded-[3px] bg-gradient-to-r from-[#4FD8A5] to-[#0FA36B]" style={{ width: `${cov}%` }} />
      </span>
    </span>
  );

  /** 概览卡配色：严格对齐 v7 设计稿固定色值（浅色一比一，深色给 fallback） */
  const statTone = {
    blue: { box: 'from-accent to-accent2', num: 'text-accent', line: 'from-accent', shadow: 'shadow-[0_5px_13px_rgba(22,93,255,.24)]' },
    cyan: { box: 'from-[#47CBD9] to-[#0E9FB0]', num: 'text-accent', line: 'from-accent', shadow: 'shadow-[0_5px_13px_rgba(14,159,176,.22)]' },
    violet: { box: 'from-[#A78BFA] to-[#7C5CE7]', num: 'text-fg', line: 'from-purple', shadow: 'shadow-[0_5px_13px_rgba(124,92,231,.22)]' },
    green: { box: 'from-[#4FD8A5] to-[#0FA36B]', num: 'text-fg', line: 'from-ok', shadow: 'shadow-[0_5px_13px_rgba(15,163,107,.22)]' },
  } as const;

  /**
   * 概览卡（v7 设计稿一比一）：88px 高独立白卡 + 42px 渐变图标块 + 「标签 / 24px 数字 / 说明」三行
   * + 顶部 2px 四色渐变线 + 右侧迷你图。hover 上抬 2px。
   */
  const statCard = (
    icon: string,
    num: string,
    label: string,
    tone: keyof typeof statTone,
    foot?: string,
    viz?: React.ReactNode,
  ) => {
    const t = statTone[tone];
    return (
      <div className="group/stat relative flex h-[88px] min-w-0 items-center gap-3 overflow-hidden rounded-[12px] border border-line bg-panel px-4 shadow-[0_1px_2px_rgba(16,24,40,.03),0_6px_22px_rgba(16,24,40,.04)] transition-all hover:-translate-y-0.5 hover:shadow-[0_5px_14px_rgba(16,24,40,.06),0_16px_36px_rgba(16,24,40,.08)]">
        <span aria-hidden className={cn('absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r to-transparent', t.line)} />
        <span className={cn('flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-[11px] bg-gradient-to-br text-white', t.box, t.shadow)}>
          <Icon name={icon} className="h-[21px] w-[21px]" strokeWidth={1.9} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[length:calc(var(--pref-fs)*0.9)] leading-tight tracking-[.02em] text-dim">{label}</span>
          <span className={cn('mt-1 block truncate text-[24px] font-semibold leading-[1.12] tracking-tight tabular-nums', t.num)}>{num}</span>
          {foot && <span className="mt-1 block truncate text-[length:calc(var(--pref-fs)*0.82)] leading-tight text-dim">{foot}</span>}
        </span>
        {viz && <span className="shrink-0">{viz}</span>}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg"
      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}
    >
      {/* 顶部径向光晕（对齐 v7 设计稿 stage 背景） */}
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(1100px_380px_at_42%_-12%,rgba(22,93,255,.05),transparent_62%)]" />
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* ① 页头 bar（52px）：主色图标片 + 标题蓝色徽章 + 连接胶囊 + 搜索 + 操作（对齐 v7 .bar） */}
        <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-line px-5">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] bg-gradient-to-br from-accent to-accent2 text-white shadow-[0_3px_8px_rgba(22,93,255,.26)]">
            <Icon name={kindIcon} className="h-3.5 w-3.5" strokeWidth={1.8} />
          </div>
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <span className="truncate text-[length:calc(var(--pref-fs)*1.15)] font-semibold leading-tight tracking-tight text-fg">{kindLabel}清单</span>
            <Badge className="h-[18px] rounded-[10px] bg-accent/10 px-2 text-[length:calc(var(--pref-fs)*0.82)] font-semibold tabular-nums text-accent">
              {items ? items.length : '—'}
            </Badge>
          </div>
          {/* 连接胶囊：方言 · 模式 */}
          <div className="hidden min-w-0 shrink items-center rounded-md border border-line bg-panel px-2.5 py-1 text-[length:calc(var(--pref-fs)*0.9)] text-dim lg:flex">
            {dialectLabel} · {tab.schema}
          </div>
          <div className="min-w-0 flex-1" />
          <div className="relative flex h-[29px] w-[230px] shrink-0 items-center rounded-[7px] border border-line bg-panel px-2.5 transition-all focus-within:border-accent/50 focus-within:ring-[3px] focus-within:ring-accent/10">
            <Icon name="search" className="pointer-events-none h-[13px] w-[13px] shrink-0 text-dim" strokeWidth={2} />
            <input
              ref={searchRef}
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder={`搜索${kindLabel}名 / 注释`}
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent pl-1.5 pr-1 text-[length:calc(var(--pref-fs)*0.9)] text-fg outline-none placeholder:text-dim"
            />
            <span className="ml-auto shrink-0 rounded-[3px] border border-line bg-panel2 px-1 py-px text-[9px] text-dim2">Ctrl+F</span>
            {kw && (
              <button onClick={() => setKw('')} className="absolute right-2 text-fg2 transition-colors hover:text-fg" title="清空搜索">
                <Icon name="close" className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {checked.size > 0 && (
              <Button
                variant="outline"
                size="sm"
                className="h-[29px] border-destructive/50 text-destructive hover:bg-destructive/10"
                title={`删除选中的 ${checked.size} 个${kindLabel}`}
                onClick={() => void batchDelete()}
              >
                <Icon name="trash" className="h-3.5 w-3.5" />
                删除
              </Button>
            )}
            <button className="flex h-[29px] w-[29px] items-center justify-center rounded-[7px] border border-line bg-panel text-fg2 transition-colors hover:bg-panel2" onClick={() => void load()} disabled={loading} title="重新读取对象列表">
              <Icon name="refresh-4" className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.8} />
            </button>
            <Button size="sm" className="h-[29px] gap-1.5 rounded-[7px] bg-gradient-to-br from-accent to-accent2 px-3.5 text-[length:calc(var(--pref-fs)*0.9)] font-semibold shadow-[0_3px_10px_rgba(22,93,255,.24)] hover:from-accent2 hover:to-accent2" onClick={createNew}>
              <Icon name="plus" className="h-3.5 w-3.5" strokeWidth={2.2} />
              新建{tab.kind === 'table' ? '表' : kindLabel}
            </Button>
          </div>
        </div>

        {/* ② 概览卡：4 张独立统计卡 + 真实数据迷你图（对齐 v7 .stats） */}
        <div className="grid shrink-0 grid-cols-2 gap-[13px] px-5 pt-[18px] sm:grid-cols-4">
          {statCard(
            kindStatIcon,
            String(totalObjs),
            `${kindLabel}数量`,
            'blue',
            `其中 ${stats.withComment} 张有注释`,
            sparkViz,
          )}
          {hasStorage(tab.kind) && statCard(
            'table',
            `${rowsEstimated ? '≈' : ''}${fmtNum(stats.rows)}`,
            '总行数',
            'cyan',
            '按行数分布',
            barsViz,
          )}
          {hasStorage(tab.kind) && statCard(
            'database',
            fmtBytes(stats.size),
            '占用空间',
            'violet',
            `含数据 + 索引 · 覆盖 ${cov}%`,
            ringViz,
          )}
          {statCard(
            'checkCircle',
            `${stats.withComment}/${totalObjs}`,
            '注释覆盖',
            'green',
            `还有 ${Math.max(0, totalObjs - stats.withComment)} 张待补充`,
            progViz,
          )}
        </div>

        {/* ③ 表格卡：独立白卡 + 卡头（对齐 v7 .tablecard）。
            卡头含「对象列表」标题 + 全部/有数据/无注释 chip 快筛 + 右侧工具图标。
            注意：shadcn <Table> 自带一层 div.relative.w-full.overflow-auto，sticky 表头
            以它为定位基准 —— 卡内表格区绝不能再套 overflow-auto（双层滚动容器会让表头跟滚），
            用单行 grid 把高度约束传下去，让 Table 自带容器成为唯一滚动层。 */}
        <div className="mx-5 mb-4 mt-[14px] flex min-h-0 flex-1 flex-col overflow-hidden rounded-[12px] border border-line bg-panel shadow-[0_1px_2px_rgba(16,24,40,.03),0_8px_30px_rgba(16,24,40,.04)]">
          {/* 卡头：对象列表 + 快筛 chip + 右侧工具 */}
          <div className="flex h-[46px] shrink-0 items-center gap-2 border-b border-line px-3.5">
            <span className="mr-1 shrink-0 text-[length:calc(var(--pref-fs)*0.82)] font-semibold text-fg2">对象列表</span>
            {([
              { k: 'all' as const, label: `全部 ${items?.length ?? 0}` },
              { k: 'data' as const, label: `有数据 ${(items ?? []).filter((it) => (it.rows ?? 0) > 0).length}` },
              { k: 'nocomment' as const, label: `无注释 ${(items ?? []).filter((it) => !it.comment).length}` },
            ]).map((c) => (
              <button
                key={c.k}
                onClick={() => setQuickFilter(c.k)}
                className={`h-[26px] shrink-0 rounded-md border px-2.5 text-[length:calc(var(--pref-fs)*0.9)] transition-colors ${
                  quickFilter === c.k
                    ? 'border-accent/40 bg-accent/10 font-semibold text-accent'
                    : 'border-line bg-panel2 text-fg2 hover:bg-hover'
                }`}
              >
                {c.label}
              </button>
            ))}
            <span className="flex-1" />
            <button className="flex h-[26px] w-[26px] items-center justify-center rounded-md border border-line bg-panel text-fg2 transition-colors hover:bg-panel2" title="排序设置">
              <Icon name="sort" className="h-3.5 w-3.5" />
            </button>
            <button className="flex h-[26px] w-[26px] items-center justify-center rounded-md border border-line bg-panel text-fg2 transition-colors hover:bg-panel2" title="表格设置">
              <Icon name="settings" className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]">
          {error ? (
            <ErrorBox message={error} onRetry={() => void load()} />
          ) : (
            <Table className="table-fixed text-[length:calc(var(--pref-fs)*0.95)]">
              <TableHeader className="sticky top-0 z-10">
                <TableRow className="bg-gradient-to-b from-panel2 to-panel3 text-[length:calc(var(--pref-fs)*0.9)] font-semibold text-fg2 hover:bg-panel3">
                  <TableHead className={cn(cell, 'h-[36px] w-10 p-0 text-center')}>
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
                {filtered.map((it, ri) => {
                  const on = selName === it.name;
                  return (
                    <TableRow
                      key={it.name}
                      data-state={on ? 'selected' : undefined}
                      className={cn(
                        'group/row relative cursor-pointer transition-colors',
                        !on && ri % 2 === 1 && 'bg-panel2',
                        !on && 'hover:bg-hover',
                        on && 'bg-accent/10 hover:bg-accent/[0.14]',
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
                        {/* 选中态左侧 3px 主色竖条：放在 td 内（tr 只接受 td/th，直接挂 tr 会被当成匿名单元格挤偏列） */}
                        <span
                          aria-hidden
                          className={cn(
                            'pointer-events-none absolute inset-y-0 left-0 w-[3px] bg-accent transition-opacity',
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
                      <TableCell className={cn(cell, 'font-medium text-fg')}>
                        <span className="flex min-w-0 items-center gap-2">
                          {/* 对象类型图标：18px 浅蓝圆角底片 + 主色线性图标（对齐 v7 .nm .ti） */}
                          <span className={cn(
                            'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] transition-colors',
                            on ? 'bg-accent/20 text-accent' : 'bg-accent/10 text-accent group-hover/row:bg-accent/20',
                          )}>
                            <Icon name={kindIcon} className="h-3 w-3" strokeWidth={1.8} />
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
                              className="w-56 max-w-full rounded border border-primary bg-background px-1.5 py-0.5 font-medium text-fg outline-none"
                              title="Enter 提交，Esc 取消"
                            />
                          ) : (
                            <span className={cn('truncate text-[length:calc(var(--pref-fs)*0.95)]', on && 'text-accent')} title={it.name}>{it.name}</span>
                          )}
                        </span>
                      </TableCell>
                      <TableCell className={cn(cell, 'truncate text-[length:calc(var(--pref-fs)*0.95)] text-fg2')} title={it.comment ?? undefined}>
                        {it.comment ?? <span className="text-fg2/50">—</span>}
                      </TableCell>
                      {hasStorage(tab.kind) && (
                        <>
                          <TableCell
                            className={cn(cell, 'whitespace-nowrap text-right tabular-nums')}
                            title={it.rowsEstimated ? '数据库估算值（精确统计超时或未完成），点击「刷新」重试' : '真实行数'}
                          >
                            {/* 横向：50px 数字右对齐 + 42px 微条（对齐 v7 .rc） */}
                            <span className="flex items-center justify-end gap-1.5">
                              <span className={cn(
                                'w-[50px] shrink-0 text-right text-[length:calc(var(--pref-fs)*0.95)] font-semibold',
                                it.rows != null && !it.rowsEstimated ? 'text-accent' : 'font-normal text-dim',
                              )}>
                                {it.rowsEstimated && it.rows != null ? `~${fmtNum(it.rows)}` : fmtNum(it.rows)}
                              </span>
                              <span className="block h-1 w-[42px] shrink-0 overflow-hidden rounded-[3px] bg-panel3">
                                {it.rows != null && it.rows > 0 && (
                                  <span
                                    className="block h-full rounded-[3px] bg-gradient-to-r from-accent/60 to-accent"
                                    style={{ width: `${Math.max(6, Math.round(((it.rows ?? 0) / maxRows) * 100))}%` }}
                                  />
                                )}
                              </span>
                            </span>
                          </TableCell>
                          <TableCell className={cn(cell, 'whitespace-nowrap text-right tabular-nums text-fg2')}>
                            {fmtBytes(it.sizeBytes)}
                          </TableCell>
                          {showEngine && (
                            <TableCell className={cn(cell, 'whitespace-nowrap truncate text-fg2')}>
                              {it.engine ?? <span className="text-fg2/50">—</span>}
                            </TableCell>
                          )}
                        </>
                      )}
                      <TableCell className={cn(cell, 'whitespace-nowrap truncate text-[length:calc(var(--pref-fs)*0.9)] tabular-nums text-fg2')} title={it.createdAt ? `创建于：${it.createdAt}` : undefined}>
                        {it.createdAt ?? <span className="text-fg2/50">—</span>}
                      </TableCell>
                      <TableCell className={cn(cell, 'whitespace-nowrap truncate text-[length:calc(var(--pref-fs)*0.9)] tabular-nums text-fg2')} title={it.updatedAt ? `最近修改：${it.updatedAt}` : undefined}>
                        {it.updatedAt ?? <span className="text-fg2/50">—</span>}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {!loading && filtered.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={colCount} className="h-56 text-center">
                      <div className="flex flex-col items-center justify-center gap-3 text-fg2">
                        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
                          <Icon name={k ? 'search' : kindIcon} className="h-6 w-6 text-fg2/60" strokeWidth={1.5} />
                        </span>
                        <div className="space-y-1">
                          <div className="text-[length:calc(var(--pref-fs)*0.98)] font-medium text-fg/80">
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
        </div>

        {/* ④ 底部状态栏（对齐 v7 .status）：绿点 + 连接定位（左）+ 汇总统计（右） */}
        <div className="flex h-[26px] shrink-0 items-center gap-4 border-t border-line bg-panel2 px-3.5 text-[length:calc(var(--pref-fs)*0.82)] text-fg2">
          <span className="flex min-w-0 items-center truncate">
            <span className="mr-1.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
            {items ? `已连接 · ${dialectLabel} · ${tab.schema}` : '连接中…'}
          </span>
          <span className="shrink-0 tabular-nums">{totalObjs} 个{kindLabel}</span>
          <span className="flex-1" />
          <span className="shrink-0 tabular-nums">
            {hasStorage(tab.kind)
              ? `总计行数 ${rowsEstimated ? '≈' : ''}${fmtNum(stats.rows)}`
              : `${totalObjs} 个对象`}
          </span>
          <span className="shrink-0">UTF-8</span>
        </div>

        {/* 表复制等操作的一次性提示条：浮于卡片底部中央，3s 自动消失 */}
        {flash && (
          <div className="pointer-events-none absolute bottom-10 left-1/2 z-20 -translate-x-1/2 animate-in fade-in slide-in-from-bottom-2">
            <div className="flex items-center gap-2 rounded-lg bg-foreground px-3.5 py-2 text-[length:calc(var(--pref-fs)*0.86)] font-medium text-background shadow-lg">
              <Icon name="info" className="h-3.5 w-3.5 shrink-0" />
              <span className="max-w-[560px] truncate">{flash}</span>
            </div>
          </div>
        )}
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
