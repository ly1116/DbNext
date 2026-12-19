import { shortTypeName } from '@renderer/utils/dbTypes';
import { errMsg } from '@renderer/utils/errMsg';
import type { DbColumn, DbForeignKey, DbIndex, DbTrigger } from '@shared/types';

export const LIMITS = [50, 200, 1000, 5000] as const;

/** 当前时间格式化（YYYY-MM-DD HH:mm:ss，状态栏「获取时间」展示用） */
export const fmtNow = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** DDL 弹窗输入框统一 class（新增索引 / 外键 / 触发器对话框复用，风格与查询页输入框一致） */
export const ddlInputCls = 'w-full rounded-md border border-input bg-background px-2 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring text-[length:calc(var(--pref-fs)*0.786)] text-foreground';

/** 表标签页子页（Navicat 表设计器：数据 + 列/索引/外键/触发器/SQL 预览） */
export type TableSubTab = 'data' | 'columns' | 'indexes' | 'foreign' | 'triggers' | 'ddl' | 'info';

/** 子页分段控件的项（表设计器顶部右侧） */
export const SUB_TABS: { k: TableSubTab; label: string }[] = [
  { k: 'data', label: '数据' },
  { k: 'columns', label: '列' },
  { k: 'indexes', label: '索引' },
  { k: 'foreign', label: '外键' },
  { k: 'triggers', label: '触发器' },
  { k: 'ddl', label: 'SQL 预览' },
  { k: 'info', label: '信息' },
];

/** 表数据标签页（DBeaver 风格）。PG：db=schema、pgDb=库名（跨库） */
/**
 * where 条件里的裸数字值按列类型自动加引号。
 * 根因：MySQL 下 varchar 列与裸数字比较会把列值转 DOUBLE（约 15 位有效精度），
 * 雪花 id 等 18~19 位长数字被舍入后永远匹配不到——加引号后走精确比较。
 * 字符串字面量对数值列（bigint/int/number）三种数据库都能正确隐式转换，因此超长数字一律加引号是安全的。
 */
export function quoteWhereValues(where: string, cols: { name: string; dataType?: string }[]): string {
  const w = where.trim();
  if (!w) return w;
  const strCols = new Set(cols.filter((c) => /char|text|clob|uuid/i.test(c.dataType ?? '')).map((c) => c.name.toLowerCase()));
  const isStr = (col: string) => strCols.has(col.toLowerCase());
  const out = w
    // col = 123 / != / <>
    .replace(/([A-Za-z_][\w$]*)(\s*(?:=|!=|<>)\s*)(\d+)(?=\s|$|\))/g, (m, col, op, num) =>
      isStr(col) || num.length > 15 ? `${col}${op}'${num}'` : m)
    // col like 123
    .replace(/([A-Za-z_][\w$]*)(\s+(?:like|ilike)\s+)(\d+)(?=\s|$|\))/gi, (m, col, op, num) =>
      isStr(col) ? `${col}${op}'${num}'` : m)
    // col in (1, 2, 3)
    .replace(/([A-Za-z_][\w$]*)(\s+in\s*\()([^)]*)(\))/gi, (m, col, pre, list, close) => {
      if (!isStr(col)) return m;
      const items = list
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean)
        .map((s: string) => (/^\d+$/.test(s) ? `'${s}'` : s));
      return `${col}${pre}${items.join(', ')}${close}`;
    });
  return out;
}

/** 高级复制/粘贴（Excel 风格）TSV 辅助：含 \t / 换行 / " 的单元格用双引号包裹（Excel/WPS 可正确解析） */
export const tsvCell = (v: string) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
/** 解析剪贴板 TSV（支持双引号转义："" → "，引号包裹内可有 \t / 换行） */
export const tsvParse = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQ = false;
      } else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === '\t') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
};

export type GridHandlers = {
  onCellMouseDown: (ri: number, col: string, e: React.MouseEvent) => void;
  onCellMouseEnter: (ri: number, col: string) => void;
  onCellContextMenu?: (ri: number, col: string, x: number, y: number, isNull: boolean) => void;
  onCellDblClick: (ri: number, col: string) => void;
  onGutterMouseDown: (ri: number, e: React.MouseEvent) => void;
  onGutterMouseEnter: (ri: number) => void;
  onHeaderMouseDown: (col: string, e: React.MouseEvent) => void;
  onHeaderMouseEnter: (col: string) => void;
  onSort: (col: string) => void;
  onEditEnd: () => void;
  onCellChange: (ri: number, col: string, val: string) => void;
  onCommitShortcut: () => void;
  /** 点击 BLOB/二进制单元格 → 打开查看器 */
  onBlobClick?: (ri: number, col: string) => void;
};

export type StructEditField = 'name' | 'type' | 'len' | 'default' | 'comment';

export type DefRect = { left: number; top: number; width: number };

/** 结构网格单行（React.memo：数百列时避免无关行随编辑/筛选/暂存状态重渲染，消除卡顿；配合上层 useCallback 稳定回调） */

export function commonTypesFor(dialect: string): string[] {
  if (dialect === 'postgres') {
    return [
      'bigint', 'integer', 'smallint', 'numeric(10,2)', 'double precision', 'real',
      'varchar(255)', 'char(36)', 'text', 'boolean', 'jsonb', 'json',
      'date', 'timestamp', 'timestamptz', 'time', 'uuid', 'bytea',
    ];
  }
  if (dialect === 'oracle') {
    return [
      'NUMBER(10)', 'NUMBER(19,4)', 'NUMBER', 'VARCHAR2(255)', 'VARCHAR2(1000)', 'CHAR(36)',
      'CLOB', 'NCLOB', 'BLOB', 'DATE', 'TIMESTAMP', 'TIMESTAMP(6)', 'RAW(16)', 'FLOAT',
    ];
  }
  return [
    'bigint(20)', 'int', 'smallint', 'tinyint', 'decimal(10,2)', 'double', 'float',
    'varchar(255)', 'char(36)', 'text', 'longtext', 'json',
    'date', 'datetime', 'timestamp', 'time', 'blob',
  ];
}

/** 类型拆分：varchar(255) → { base: 'varchar', len: '255' }；numeric(19,0) → len '19,0'；无括号 → len '' */
export function splitType(full: string): { base: string; len: string } {
  const m = /^(.+?)\s*\(([^()]*)\)\s*$/.exec((full ?? '').trim());
  if (!m) return { base: (full ?? '').trim(), len: '' };
  return { base: m[1].trim(), len: m[2].trim() };
}

/** 默认值预设（结构网格「默认值」列下拉；'' = 无默认值） */
export const DEF_PRESETS = ['', 'NULL', '0', '1', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'now()', 'gen_random_uuid()'];

/** 结构网格末行草稿（新增字段） */
export interface DraftCol {
  name: string;
  base: string;
  len: string;
  nullable: boolean;
  pk: boolean;
  def: string;
  comment: string;
}

/** 单元格预设下拉（portal 到 body，避免被表格滚动容器裁剪；点选即回调，点击其他区域关闭） */

export function buildTableDdl(dialect: string, schema: string | undefined, table: string, cols: DbColumn[], indexes: DbIndex[], fks: DbForeignKey[], trigs: DbTrigger[], tableComment?: string): string {
  try {
    const q = (n: string) => { const s = n == null ? '' : String(n); return dialect === 'mysql' ? `\`${s.replace(/`/g, '``')}\`` : `"${s.replace(/"/g, '""')}"`; };
    const qStr = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
    const tbl = schema ? `${q(schema)}.${q(table)}` : q(table);
    const isPg = dialect === 'postgres';
    const isMysql = dialect === 'mysql';
    const colLines = (cols ?? []).map((c) => {
      const name = c?.name ?? 'unknown_column';
      const type = shortTypeName(c?.fullType ?? c?.dataType ?? 'unknown_type');
      let line = `  ${q(name)} ${type}`;
      if (isPg && c?.extra === 'identity') line += ' GENERATED BY DEFAULT AS IDENTITY';
      if (!c?.nullable) line += ' NOT NULL';
      if (c?.defaultValue != null && c?.defaultValue !== '') line += ` DEFAULT ${c.defaultValue}`;
      if (isMysql && c?.extra === 'auto_increment') line += ' AUTO_INCREMENT';
      // MySQL 列注释内联在列定义里；PG/Oracle 走 COMMENT ON 语句（见后）
      if (isMysql && c?.comment) line += ` COMMENT ${qStr(c.comment)}`;
      return line;
    });
    const pk = (cols ?? []).filter((c) => c?.key === 'PRI').map((c) => q(c.name));
    if (pk.length) colLines.push(`  PRIMARY KEY (${pk.join(', ')})`);
    let ddl = isMysql
      ? `CREATE TABLE ${tbl} (\n${colLines.join(',\n')}\n)${tableComment ? ` COMMENT=${qStr(tableComment)}` : ''};`
      : `CREATE TABLE ${tbl} (\n${colLines.join(',\n')}\n);`;
    // PG / Oracle：表与列注释以 COMMENT ON 语句补齐
    if (!isMysql) {
      if (tableComment) ddl += `\n\nCOMMENT ON TABLE ${tbl} IS ${qStr(tableComment)};`;
      for (const c of cols ?? []) {
        if (c?.comment) ddl += `\nCOMMENT ON COLUMN ${tbl}.${q(c.name)} IS ${qStr(c.comment)};`;
      }
    }
    for (const ix of indexes ?? []) {
      if (ix.columns.length && ix.columns.every((col) => pk.includes(q(col)))) continue; // 跳过主键索引（已含在 PK 约束）
      ddl += `\n\nCREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name)} ON ${tbl} (${ix.columns.map(q).join(', ')});`;
    }
    for (const fk of fks ?? []) {
      const ref = (fk.refTable ?? '').includes('.') ? fk.refTable : schema ? `${q(schema)}.${q(fk.refTable ?? '')}` : q(fk.refTable ?? '');
      const extra = `${fk.onDelete && fk.onDelete !== 'NO ACTION' ? ` ON DELETE ${fk.onDelete}` : ''}${fk.onUpdate && fk.onUpdate !== 'NO ACTION' ? ` ON UPDATE ${fk.onUpdate}` : ''}`;
      ddl += `\n\nALTER TABLE ${tbl} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(q).join(', ')}) REFERENCES ${ref} (${fk.refColumns.map(q).join(', ')})${extra};`;
    }
    for (const tg of trigs ?? []) {
      ddl += `\n\n-- Trigger: ${q(tg.name)} (${tg.timing} ${tg.events} ON ${tg.table})`;
      if (tg.body) ddl += `\n-- ${tg.body.replace(/\n/g, '\n-- ')}`;
    }
    return ddl;
  } catch (e) {
    return `/* DDL 生成失败：${errMsg(e)} */`;
  }
}


export function fmtDate(d: Date, dataType?: string): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  // 纯 date 类型（PG date / MySQL DATE）值为零点，只显示日期；
  // Oracle DATE 本身带时间部分，非零点时保留完整时间避免丢信息
  const isPureDate = /^date$/i.test((dataType ?? '').trim()) && d.getHours() + d.getMinutes() + d.getSeconds() + d.getMilliseconds() === 0;
  if (isPureDate) return date;
  return `${date} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 单元格值格式化 */
export function fmt(v: unknown, dataType?: string): string {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : fmtDate(v, dataType);
  // 日期/时间类列：驱动或 IPC 序列化后，Date 常变成 ISO 字符串（如 2026-12-19T11:19:32.968Z），
  // 直接 String() 会露出 T/Z 和毫秒，观感差。这里按字面解析后统一显示成 yyyy-MM-dd HH:mm:ss。
  // 用 parseDateTimeStr 的「本地字面」语义（不换算时区），显示值与库里存的时间一致，避免"时间对不上"。
  if (typeof v === 'string' && isDateTimeType(dataType)) {
    const parsed = parseDateTimeStr(v);
    if (parsed) return fmtDate(parsed.d, dataType);
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * 单元格「显示/测量」用的截断预览：超长文本（如 text/json 列存 HTML 模板、大 JSON）只返回前 maxChars 个字符 + 省略号。
 * 目的：避免把每行几十 KB 的字符串塞进 DOM 文本节点、以及 measureText 测量超长串——这是大字段表打开/滚动卡顿的主因。
 * 完整值仍在数据源中：双击编辑（editInit）、复制（cellCopyText）、记录视图均读原值，功能无损。
 * 注意：只用于展示，切勿用于写入/比较/复制——那些场景必须用完整值。
 */
export function fmtPreview(v: unknown, dataType?: string, maxChars = 300): string {
  const s = fmt(v, dataType);
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

/** 该值是否需要截断预览（超长文本）——用于给单元格加「双击查看完整内容」提示 */
export function isLongValue(v: unknown, maxChars = 300): boolean {
  if (v === null || v === undefined) return false;
  const s = typeof v === 'object' ? '' : String(v);
  return s.length > maxChars;
}

/** 复制/粘贴用单元格文本：null/undefined→空串（保留 TSV/Excel 中 NULL 的空位语义），
 * Date→本地时区 YYYY-MM-DD HH:MM:SS（与 fmt 显示完全一致），对象→JSON，其余→原值字符串。
 * 与 fmt 的区别只在于 null 返回空串而非 "NULL" 字面量，避免复制进表格/SQL 时把空值变成文本 "NULL"。 */
export function cellCopyText(v: unknown, dataType?: string): string {
  if (v === null || v === undefined) return '';
  // 与 fmt 完全一致（含日期时间字符串的格式化），仅 null 返回空串而非 "NULL"。
  // 这样复制出来的值与界面显示一致，不会显示成 HH:mm:ss、复制却是 ISO 串。
  return fmt(v, dataType);
}

/** 内联编辑器初始值：NULL 单元格以空串开局（空串提交即 NULL），避免把显示用的 "NULL" 字面量填进输入框当成文本写回 */
export function editInit(v: unknown, dataType?: string): string {
  return v === null || v === undefined ? '' : fmt(v, dataType);
}

/** 编辑提交的 NULL 感知守卫：判断用户是否真的改了值。
 *  - 原值为 NULL 且输入仍为空串 → 无改动（点开又点走不污染编辑态）；
 *  - 其余情况：将原值按与编辑框一致的格式化（fmt，含 dataType）与新输入比较，
 *    仅当真正不同才视为改动，避免双击进入编辑又无修改退出被误判为「变动」。 */
export function editChanged(orig: unknown, nv: string, dataType?: string): boolean {
  if (nv === '' && (orig === null || orig === undefined)) return false;
  const origStr = orig === null || orig === undefined ? '' : fmt(orig, dataType);
  return origStr !== nv;
}

/**
 * 把用户输入值转为 SQL 字面量（基础版，单用户工具内部使用）。
 * - 空串 → NULL（清空单元格即置空，符合 DBeaver 习惯）；
 * - 数值类型 → 裸数字；否则加单引号并转义。
 * - 整数不再走 Number() 往返：19 位雪花 ID 会被舍成 15 位精度（末尾变 0），直接原样输出。
 */
/** Oracle 日期/时间字面量：必须用 TO_DATE / TO_TIMESTAMP 包裹，否则隐式转换报 ORA-01861 */
export function wrapOracleDateTimeLiteral(s: string): string {
  const safe = s.replace(/'/g, "''");
  const hasTime = /\d{1,2}:\d{1,2}(:\d{1,2})?/.test(s);
  return hasTime
    ? `TO_TIMESTAMP('${safe}', 'YYYY-MM-DD HH24:MI:SS')`
    : `TO_DATE('${safe}', 'YYYY-MM-DD')`;
}

export function sqlVal(dataType: string, raw: unknown, isOracle = false): string {
  // 日期/时间：先格式化为本地时区 YYYY-MM-DD HH:MM:SS（纯 date 仅日期），再按字符串字面量加引号，
  // 避免 Date 对象被 String() 转成 "Wed Nov 18 2020..." 污染生成的 SQL
  const dt = (dataType ?? '').trim();
  if (raw instanceof Date) {
    const s = Number.isNaN(raw.getTime()) ? '' : fmtDate(raw, dataType);
    if (!s) return 'NULL';
    return isOracle && /date|time/i.test(dt) ? wrapOracleDateTimeLiteral(s) : `'${s.replace(/'/g, "''")}'`;
  }
  const v = raw == null ? '' : String(raw).trim();
  if (v === '') return 'NULL';
  const numeric = /int|decimal|float|double|numeric|real|serial|money|smallint|tinyint|year/i.test(dt);
  if (numeric) {
    // 纯整数（含超长 bigint）原样输出，不经 Number 转换避免精度丢失
    if (/^[+-]?\d+$/.test(v)) return v.replace(/^[+]/, '');
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : 'NULL';
  }
  // Oracle 日期/时间文本字面量也必须用 TO_DATE / TO_TIMESTAMP 包裹
  if (isOracle && /date|time/i.test(dt)) return wrapOracleDateTimeLiteral(v);
  return `'${v.replace(/'/g, "''")}'`;
}

/** 判断列类型是否为日期/时间类（date / datetime / timestamp / time 及各方言变体） */
export function isDateTimeType(dataType?: string): boolean {
  return /date|time/i.test((dataType ?? '').trim());
}

/** 判断列是否为二进制/BLOB 类型（bytea/blob/clob/image 等） */
export function isBlobType(dataType?: string): boolean {
  return /bytea|blob|binary|varbinary|image|raw|bit\b/i.test((dataType ?? '').trim());
}

/** 值是否为二进制数据（Buffer/Uint8Array/Array<number>），IPC 传输后常见形态 */
export function isBinaryValue(v: unknown): boolean {
  if (v == null) return false;
  if (v instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(v))) return true;
  // Electron IPC 可能把 Buffer 序列化成 { type: 'Buffer', data: [...] }
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    return o.type === 'Buffer' && Array.isArray(o.data);
  }
  return false;
}

/** 解析常见日期时间文本（yyyy-MM-dd、yyyy-MM-dd HH:mm:ss、ISO 含 T）；无法解析返回 null */
export function parseDateTimeStr(s: string): { d: Date; hasTime: boolean } | null {
  const str = (s ?? '').trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(str);
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
    return Number.isNaN(d.getTime()) ? null : { d, hasTime: m[4] !== undefined };
  }
  const d = new Date(str);
  if (!Number.isNaN(d.getTime()) && /\d/.test(str)) return { d, hasTime: /[T ]\d{1,2}:/.test(str) };
  return null;
}

/**
 * 日期/时间类单元格编辑器：双击进入编辑即直接弹出日历选择面板，面板内仍保留文本框手输。
 * - date（MySQL/PG DATE 且值为零点）：只有年月日，点选即提交关闭；Oracle DATE 带
 *   时间部分时自动回退为「日历 + 时:分:秒」避免丢时间；
 * - datetime / timestamp：日历 + 时:分:秒，点日期更新草稿，「确定」提交；
 * - time：只有 时:分:秒。
 * 双击进入编辑（autoOpen）时挂载即弹层；新增行无双击手势，聚焦输入框才弹层。
 * 弹层用 fixed 视口定位（表格滚动容器不会裁剪）；面板内 mousedown 阻止默认行为，
 * 保持输入框焦点，避免 blur 提前提交。失焦 / Enter / 确定 均提交草稿。
 */
