/**
 * 危险 SQL 检测 + 守卫协议（主进程检测 / 渲染层确认后重试）。
 *
 * 覆盖：DROP / TRUNCATE / 无 WHERE 的 DELETE / 无 WHERE 的 UPDATE / 无 WHERE 的 MERGE。
 * 只标记「确实危险」的语句：带 WHERE 的 DML 放行，SELECT/DDL 建表等放行。
 */

/** 主进程抛出的「需确认」错误代号（renderer/api.ts 据此弹确认框） */
export const DANGEROUS_SQL_CODE = 'DANGEROUS_SQL';

export interface DangerousSqlInfo {
  /** SQL 文本（原样） */
  sql: string;
  /** 危险类型（用于提示文案） */
  kind: 'DROP' | 'TRUNCATE' | 'DELETE' | 'UPDATE' | 'MERGE';
  /** 连接环境：prod/staging 强制确认 */
  environment: string;
}

/** 危险 SQL 错误的 payload（序列化到 error.details） */
export interface DangerousSqlPayload {
  code: typeof DANGEROUS_SQL_CODE;
  details: DangerousSqlInfo;
}

/** 判断是否为危险 SQL；安全则返回 null */
export function detectDangerousSql(sql: string, environment: string): DangerousSqlInfo | null {
  const s = (sql || '').trim().replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*/g, '');
  if (!s) return null;
  // 只检查第一条语句的开头动作（多语句由 runScript 逐条调 runSql）
  const m = s.match(/^(DROP|TRUNCATE|DELETE|UPDATE|MERGE)\b/i);
  if (!m) return null;
  const kind = m[1].toUpperCase() as DangerousSqlInfo['kind'];
  if (kind === 'DROP' || kind === 'TRUNCATE') {
    return { sql, kind, environment };
  }
  // DELETE / UPDATE / MERGE：无 WHERE 才危险
  // 去掉字符串/注释干扰（简单处理：匹配顶层 WHERE 关键字）
  const stripped = s.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (!/\bWHERE\b/i.test(stripped)) return { sql, kind, environment };
  // 有 WHERE 但形如 WHERE 1=1 / TRUE 也视为危险
  if (/\bWHERE\s+(1\s*=\s*1|TRUE|TRUE\s*=|\(1\))\b/i.test(stripped)) return { sql, kind, environment };
  return null;
}

/** 从 Error 里提取危险 SQL 信息（跨 IPC 反序列化后） */
export function parseDangerousSqlError(err: unknown): DangerousSqlInfo | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  const rawInfo = (err as { details?: unknown }).details;
  // 正常路径：自定义属性 code/details 跨 IPC 保留
  if (code === DANGEROUS_SQL_CODE && rawInfo && typeof rawInfo === 'object') {
    return rawInfo as DangerousSqlInfo;
  }
  // 兜底路径：Electron IPC 传 Error 时自定义属性 code/details 会丢失，只剩 message。
  // 主进程抛出的文案固定为「危险操作需确认：XXX 语句」，据此识别，避免二次确认框不弹、
  // 用户卡在错误态无「确定」可点。sql/environment 尽力从残留 details 还原，缺失则留空。
  const message = (err as { message?: unknown }).message;
  if (typeof message === 'string') {
    const m = message.match(/危险操作需确认[：:]\s*(DROP|TRUNCATE|DELETE|UPDATE|MERGE)\s*语句/);
    if (m) {
      const partial = rawInfo && typeof rawInfo === 'object' ? (rawInfo as Partial<DangerousSqlInfo>) : {};
      return {
        sql: partial.sql ?? '',
        kind: m[1].toUpperCase() as DangerousSqlInfo['kind'],
        environment: partial.environment ?? '',
      };
    }
  }
  return null;
}
