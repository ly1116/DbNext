import type { DbColumn } from '@shared/types';

/**
 * 类型感知的模拟数据生成器（V2-EFF-03）。
 * 按 DbColumn 的 dataType / fullType 推断类型，生成合理随机值。
 */

const FIRST = ['张', '李', '王', '刘', '陈', '杨', '赵', '黄', '周', '吴'];
const LAST = ['伟', '芳', '娜', '敏', '静', '磊', '洋', '艳', '勇', '强'];
const WORDS = ['测试', '数据', '示例', '演示', '模拟', '临时', '开发', '验证', '样本', '记录'];
const DOMAINS = ['example.com', 'test.cn', 'sample.org', 'demo.net'];

/** 解析 fullType 的精度/长度 */
function parse(dt: string): { base: string; p?: number; s?: number } {
  const m = (dt || '').trim().match(/^([a-z\s]+?)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/i);
  return m ? { base: m[1].trim().toLowerCase(), p: Number(m[2]), s: m[3] != null ? Number(m[3]) : undefined } : { base: (dt || '').trim().toLowerCase() };
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pick<T>(arr: T[]): T {
  return arr[randInt(0, arr.length - 1)];
}

/** 生成单列的值（返回 JS 值，Date 用字符串 YYYY-MM-DD HH:mm:ss 便于生成 SQL 字面量） */
export function mockValue(col: DbColumn, rowIndex: number): unknown {
  const { base, p, s } = parse(col.fullType || col.dataType || '');
  const t = base || (col.dataType || '').toLowerCase();

  // 空值：可空列小概率 NULL（自增/主键不生成 NULL）
  if (col.nullable && !/auto_increment|identity/i.test(col.extra ?? '') && col.key !== 'PRI' && Math.random() < 0.08) return null;

  // 主键 / 自增：给顺序值
  if (col.key === 'PRI' || /auto_increment|identity|serial/i.test(col.extra ?? '')) return rowIndex + 1;
  // UUID
  if (/uuid|guid/i.test(t)) return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
  // 布尔
  if (/^(bool|boolean|bit)$/.test(t)) return Math.random() < 0.5;
  // 整数
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|number)$/.test(t)) {
    const max = /tinyint/.test(t) ? 127 : /smallint|int2/.test(t) ? 32767 : /bigint|int8/.test(t) ? 9000000000 : 1000000;
    return randInt(1, Math.min(max, p ? Math.pow(10, Math.min(p, 9)) - 1 : max));
  }
  // 浮点/定点
  if (/^(decimal|numeric|float|double|real|money|dec)$/.test(t)) {
    const scale = s ?? 2;
    const max = p ? Math.pow(10, Math.max(1, p - scale)) : 10000;
    return Number((Math.random() * max).toFixed(Math.min(scale, 6)));
  }
  // 日期/时间
  if (/date|time/i.test(t)) {
    const d = new Date();
    d.setDate(d.getDate() - randInt(0, 365));
    d.setHours(randInt(0, 23), randInt(0, 59), randInt(0, 59), 0);
    const pad = (n: number) => String(n).padStart(2, '0');
    const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    return /^date$/i.test(t) ? full.slice(0, 10) : full;
  }
  // JSON
  if (/json|jsonb/i.test(t)) return JSON.stringify({ id: rowIndex + 1, name: pick(WORDS), ok: Math.random() < 0.5 });
  // 二进制
  if (/blob|bytea|binary|image|raw/i.test(t)) return `mock-binary-${rowIndex + 1}`;
  // 枚举（列注释里可能有 ENUM('a','b')）—— 从 fullType 提取
  const enumMatch = (col.fullType || '').match(/enum\s*\(([^)]+)\)/i);
  if (enumMatch) {
    const vals = enumMatch[1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    if (vals.length) return pick(vals);
  }
  // 文本/字符串
  const len = p && p > 0 ? Math.min(p, 255) : 32;
  const name = `${pick(FIRST)}${pick(LAST)}`;
  if (/name|user|title/i.test(col.name)) return name;
  if (/email|mail/i.test(col.name)) return `user${rowIndex + 1}@${pick(DOMAINS)}`;
  if (/phone|mobile|tel/i.test(col.name)) return `1${pick(['3', '5', '7', '8', '9'])}${String(randInt(100000000, 999999999))}`;
  if (/addr|address/i.test(col.name)) return `${pick(WORDS)}路${randInt(1, 999)}号`;
  if (/status|state|type|kind/i.test(col.name)) return pick(['active', 'pending', 'done', 'draft', 'archived']);
  if (/code|no$|id$/i.test(col.name) && !/^(id|.*_id)$/i.test(col.name)) return `${pick(WORDS).toUpperCase()}${String(rowIndex + 1).padStart(4, '0')}`;
  const text = `${pick(WORDS)}${name}${pick(WORDS)}`;
  return text.slice(0, Math.max(1, Math.min(len, text.length)));
}

/** 生成 N 行数据 */
export function mockRows(cols: DbColumn[], count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) =>
    Object.fromEntries(cols.map((c) => [c.name, mockValue(c, i)])),
  );
}

/** 把 JS 值转 SQL 字面量（日期字符串/数字/布尔/NULL/字符串转义） */
export function toLiteral(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** 生成批量 INSERT（每 100 行一条语句） */
export function buildMockInserts(table: string, cols: DbColumn[], rows: Record<string, unknown>[], dialect: string): string[] {
  const q = (n: string) => (dialect === 'mysql' ? `\`${n}\`` : `"${n}"`);
  const qt = table.includes('.') ? table.split('.').map(q).join('.') : q(table);
  const names = cols.map((c) => q(c.name)).join(', ');
  const chunks: string[] = [];
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const vals = batch.map((row) => `(${cols.map((c) => toLiteral(row[c.name])).join(', ')})`).join(',\n');
    chunks.push(`INSERT INTO ${qt} (${names}) VALUES\n${vals};`);
  }
  return chunks;
}
