/* eslint-disable no-console -- logger 是全局唯一允许直接输出控制台的模块 */
/**
 * 主进程日志工具。
 *
 * 统一前缀 + 分级（debug/info/warn/error），开发期打印到控制台，
 * 生产期可重定向到文件（此处保持控制台输出，足够演示）。
 *
 * @since 0.1.0
 */

const PREFIX = '[DataRoost]';

/** 日志级别 */
type Level = 'debug' | 'info' | 'warn' | 'error';

/** sidecar 模式下 stdout 专供 JSON 协议帧，日志一律走 stderr，避免污染协议 */
const isSidecar = process.env.DATAROOST_TRANSPORT === 'sidecar';

function write(level: Level, tag: string, args: unknown[]): void {
  if (isSidecar) {
    process.stderr.write(`${tag} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
    return;
  }
  switch (level) {
    case 'debug': console.debug(tag, ...args); break;
    case 'info': console.info(tag, ...args); break;
    case 'warn': console.warn(tag, ...args); break;
    case 'error': console.error(tag, ...args); break;
  }
}

function emit(level: Level, scope: string, ...args: unknown[]): void {
  const tag = `${PREFIX}[${scope}]`;
  // debug 仅在非生产打印
  if (level === 'debug' && process.env.NODE_ENV === 'production') return;
  write(level, tag, args);
}

/** 创建一个带作用域的 logger */
export function createLogger(scope: string) {
  return {
    debug: (...args: unknown[]) => emit('debug', scope, ...args),
    info: (...args: unknown[]) => emit('info', scope, ...args),
    warn: (...args: unknown[]) => emit('warn', scope, ...args),
    error: (...args: unknown[]) => emit('error', scope, ...args),
  };
}
