/**
 * Node sidecar 入口（换壳核心）。
 *
 * 以纯 Node 进程运行原主进程的全部 service / handler，通过 stdin/stdout 与 Tauri 壳通信：
 * - 收到每行 JSON 请求：{ id, method: <IPC通道名>, args: [...] }
 * - 回写每行 JSON 响应：{ id, ok: true, data } 或 { id, ok: false, error, code? }
 * - 事件推送：{ __evt: <IPC通道名>, payload }
 *
 * 注意：环境变量 DATAROOST_TRANSPORT=sidecar 必须在**本模块加载前**设置（由 runner.cjs 负责），
 * 否则 transport.ts 会按 electron 模式初始化。
 *
 * @since 0.2.0
 */
import { createInterface } from 'node:readline';
import { registerIpc } from './ipc';
import { setEventSink, getSidecarHandler, sidecarHandlerCount, transportMode } from './ipc/transport';
import { createLogger } from './logger';

const logger = createLogger('sidecar');

/** stdout 写一行 JSON（协议帧） */
function writeLine(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

/** 启动日志走 stderr，避免污染 stdout 协议帧 */
logger.info(`sidecar 启动（transport=${transportMode}）`);

// 事件推送统一写 stdout
setEventSink((channel, payload) => writeLine({ __evt: channel, payload }));

// 注册所有 handler 到内存分发表
registerIpc();
logger.info(`sidecar 已注册 ${sidecarHandlerCount()} 个 handler`);

// 通知 Tauri：sidecar 就绪
writeLine({ __ready: true, handlerCount: sidecarHandlerCount() });

/** 处理单条请求 */
async function handleLine(line: string): Promise<void> {
  let req: { id?: string; method?: string; args?: unknown[] };
  try {
    req = JSON.parse(line);
  } catch {
    writeLine({ id: null, ok: false, error: 'invalid JSON' });
    return;
  }
  const { id, method, args = [] } = req;
  if (!method) {
    writeLine({ id: id ?? null, ok: false, error: 'missing method' });
    return;
  }
  const handler = getSidecarHandler(method);
  if (!handler) {
    writeLine({ id: id ?? null, ok: false, error: `unknown method: ${method}` });
    return;
  }
  try {
    // 构造 InvokeCtx：sidecar 无 sender，send 走 stdout 事件
    const ctx = {
      sender: null,
      send: (channel: string, payload: unknown) => writeLine({ __evt: channel, payload }),
    };
    const data = await handler(ctx, ...args);
    writeLine({ id, ok: true, data: data ?? null });
  } catch (err) {
    const e = err as Error & { code?: string; details?: unknown };
    writeLine({
      id,
      ok: false,
      error: e?.message ?? String(err),
      ...(e?.code ? { code: e.code } : {}),
      ...(e?.details !== undefined ? { details: e.details } : {}),
    });
  }
}

// 逐行读 stdin
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  // 不 await：允许并发请求；结果按各自 id 回写
  void handleLine(line);
});

// 优雅退出
function shutdown(): void {
  logger.info('sidecar 收到退出信号');
  rl.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('end', () => {
  logger.info('stdin 关闭，sidecar 退出');
  process.exit(0);
});
