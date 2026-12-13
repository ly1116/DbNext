/**
 * 云同步 / 结构对比 / 数据传输 / 自动更新领域类型（单一职责：跨领域的结果、进度与状态类型）。
 *
 * @since 0.1.0
 */

/** 自动上传策略：关闭 / 每 30 分钟 / 每 1 小时 / 本地改动立即上传（防抖） */
export type SyncAutoPush = 'off' | '30m' | '1h' | 'onChange';

/** 云同步配置（渲染端可见的部分；token 等敏感字段不传出渲染进程） */
export interface SyncConfigView {
  /** 是否已配置 Gitee 私人令牌 */
  hasToken: boolean;
  /** 单一同步 gist 的 id（一个 gist 内以多文件承载：连接/文件夹、偏好、AI 设置），空表示尚未初始化同步点 */
  gistId: string;
  /** 自动上传策略 */
  autoPush: SyncAutoPush;
  /** 启动时自动从云拉取最新 */
  pullOnStartup: boolean;
  /** 上次成功同步时间（ISO 字符串） */
  syncedAt?: string;
}

/** 云同步单次操作结果 */
export interface SyncResult {
  /** 是否成功 */
  ok: boolean;
  /** 结果说明（成功/失败原因） */
  message: string;
  /** 成功时返回本次同步时间 */
  syncedAt?: string;
  /** 成功时返回同步对象数量 */
  counts?: { connections: number; folders: number };
}

/** 统一应用错误（主进程抛出，渲染进程捕获） */
export interface AppErrorShape {
  code: string;
  message: string;
}

/** 结构对比：单列的完整定义（用于生成安全 DDL） */
export interface DiffColumn {
  name: string;
  /** 基础类型（data_type，如 varchar / integer） */
  dataType: string;
  /** 完整类型（含长度/精度，如 varchar(64) / numeric(10,2)） */
  fullType: string;
  nullable: boolean;
  defaultValue?: string;
  /** 列序号（建表时保持原顺序） */
  ordinal: number;
}

/** 结构对比：单表/对象的差异 */
export interface SchemaDiffItem {
  /** 对象名（表/视图） */
  name: string;
  /** 是否存在于左库 */
  inLeft: boolean;
  /** 是否存在于右库 */
  inRight: boolean;
  /** 差异说明（列增删改、类型变化等） */
  changes: string[];
  /** 左库列定义（用于生成同步到右侧的 DDL） */
  leftColumns?: DiffColumn[];
  /** 右库列定义（用于生成同步到左侧的 DDL） */
  rightColumns?: DiffColumn[];
  /** 将左库结构同步到右库需执行的 DDL（仅差异项有值） */
  ddlToRight?: string[];
  /** 将右库结构同步到左库需执行的 DDL（仅差异项有值） */
  ddlToLeft?: string[];
}

/** 结构对比结果 */
export interface SchemaDiffResult {
  items: SchemaDiffItem[];
  /** 源侧方言（用于 DDL 生成） */
  leftKind?: 'mysql' | 'postgres';
  /** 目标侧方言 */
  rightKind?: 'mysql' | 'postgres';
  /** 左侧对比目标（库/模式） */
  leftTarget?: { database?: string; schema?: string };
  /** 右侧对比目标（库/模式） */
  rightTarget?: { database?: string; schema?: string };
}

/** 数据传输内容模式：仅结构 / 结构和数据 / 仅数据 */
export type DataTransferMode = 'structure' | 'structure-data' | 'data';

/** 数据传输规格（渲染端 → 主进程；跨库/跨方言，mysql ↔ pg ↔ oracle 任意组合） */
export interface DataTransferSpec {
  /** 源连接 ID（mysql / postgres / oracle） */
  sourceConnId: string;
  /** 源库（MySQL 数据库名；留空用连接默认库） */
  sourceDb?: string;
  /** 源模式（PG schema / Oracle schema） */
  sourceSchema?: string;
  /** 目标连接 ID（可与源同类型或不同类型，跨方言自动做类型映射） */
  targetConnId: string;
  /** 目标库（MySQL 数据库名；留空用连接默认库） */
  targetDb?: string;
  /** 目标模式（PG schema / Oracle schema） */
  targetSchema?: string;
  /** 要传输的表名清单（源侧表名） */
  tables: string[];
  /** 要传输的视图名清单（同方言 DDL 迁移；跨方言 SQL 体无法自动翻译，将被跳过） */
  views?: string[];
  /** 要传输的物化视图名清单（同方言 DDL 迁移） */
  mviews?: string[];
  /** 要传输的序列名清单（PG/Oracle 原生 CREATE SEQUENCE 迁移，含当前值复位；MySQL 无序列将被跳过） */
  sequences?: string[];
  /** 要传输的函数名清单（同方言 DDL 迁移） */
  functions?: string[];
  /** 要传输的存储过程名清单（同方言 DDL 迁移） */
  procedures?: string[];
  /** 内容模式 */
  mode: DataTransferMode;
  /** 结构模式下目标表已存在时是否先删除重建（仅影响含结构的模式；仅数据模式忽略） */
  dropIfExists?: boolean;
  /** 目标对象名大小写（keep/lower/upper；表名已在渲染端转换，此字段作用于非表对象名） */
  caseMode?: 'keep' | 'lower' | 'upper';
}

/** 数据传输任务状态 */
export type DataTransferStatus = 'running' | 'done' | 'error' | 'cancelled';

/** 数据传输阶段：准备 → 建表(结构) → 拷数据 → 非表对象(视图/序列/函数等) → 收尾 */
export type DataTransferPhase = 'prepare' | 'structure' | 'data' | 'objects' | 'finish';

/** 数据传输进度事件（主进程 -> 渲染端实时推送；message 为一条日志行） */
export interface DataTransferProgress {
  taskId: string;
  status: DataTransferStatus;
  phase: DataTransferPhase;
  /** 当前正在处理的表（无则 null） */
  currentTable: string | null;
  /** 表总数 / 已完成表数 */
  tablesTotal: number;
  tablesDone: number;
  /** 任务累计已传行数 / 全部表预计总行数（count 估计） */
  rowsTotal: number;
  rowsDone: number;
  /** 当前表已传行数 / 当前表总行数（可能为 null = 未知） */
  currentRows: number;
  currentRowsTotal: number | null;
  /** 一条进度日志（如「user: 已传 1200/5000 行」） */
  message: string;
  /** 失败时的错误摘要（status=error 时） */
  error?: string;
}

/** 自动更新状态（主进程 -> 渲染端推送，详情见 src/main/auto-update.ts） */
export type UpdateStatus =
  | { type: 'checking' }
  | { type: 'available'; version: string; releaseNotes?: string | Array<{ version: string; notes: string }> }
  | { type: 'not-available'; version: string }
  | { type: 'progress'; percent: number; transferred: number; total: number }
  | { type: 'downloaded'; version: string }
  | { type: 'error'; message: string; fallbackUrl?: string };

/** 表数据对比结果（Data Diff：按主键比对行增删改） */
export interface DataDiffRequest {
  left: { connId: string; schema: string; table: string; db?: string };
  right: { connId: string; schema: string; table: string; db?: string };
  /** 对比的列（不传则取左表全部列） */
  columns?: string[];
  /** 主键列（不传则自动从 left 表元数据推断） */
  pkCols?: string[];
  /** 最多拉取行数（默认 10000，防止超大表 OOM） */
  maxRows?: number;
}

export type DataDiffRowChange =
  | { kind: 'insert'; pk: Record<string, unknown>; row: Record<string, unknown> }
  | { kind: 'delete'; pk: Record<string, unknown>; row: Record<string, unknown> }
  | { kind: 'update'; pk: Record<string, unknown>; before: Record<string, unknown>; after: Record<string, unknown>; changed: string[] };

export interface DataDiffItem {
  /** 行主键的可读文本 */
  pkLabel: string;
  change: DataDiffRowChange;
}

export interface DataDiffResult {
  left: { connId: string; schema: string; table: string; rowCount: number; truncated: boolean };
  right: { connId: string; schema: string; table: string; rowCount: number; truncated: boolean };
  pkCols: string[];
  columns: string[];
  items: DataDiffItem[];
  counts: { insert: number; delete: number; update: number; same: number };
  /** 生成把 right 同步成 left 的 SQL（INSERT/UPDATE/DELETE） */
  syncSql: string[];
}

/** 全局跨表搜索结果 */
export interface GlobalSearchHit {
  schema: string;
  table: string;
  column: string;
  /** 命中行数（上限 perColumnLimit） */
  count: number;
  /** 命中的样例值 */
  samples: string[];
}

export interface GlobalSearchResult {
  keyword: string;
  hits: GlobalSearchHit[];
  tablesScanned: number;
  columnsScanned: number;
  /** 表数超过上限被截断 */
  truncated: boolean;
}

/** 整库转储请求/结果 */
export interface DumpRequest {
  connId: string;
  db?: string;
  schema?: string;
  /** 指定表（不传=全部） */
  tables?: string[];
  /** schema（仅结构）/ data（仅数据）/ both */
  include?: 'schema' | 'data' | 'both';
  dropIfExists?: boolean;
  includeViews?: boolean;
  batchSize?: number;
  /** 单表最大导出行数（默认 5 万，0=不限制）。防止 dump 撑爆内存 */
  maxRowsPerTable?: number;
}

export interface DumpResult {
  sql: string;
  tables: number;
  rows: number;
  warnings: string[];
}
