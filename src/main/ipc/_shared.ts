import { createLogger } from '../logger';
import { registerHandler, type InvokeCtx } from './transport';

const logger = createLogger('ipc');

/**
 * 统一 IPC 错误处理：包裹 handler，抛错时记录结构化日志（含通道名与堆栈），
 * 仍向渲染端 reject 以便调用方 .catch 兜底。避免任意 handler 遗漏 try/catch 导致线上无日志可查。
 *
 * 各 ipc/* 子模块统一通过本函数注册通道，保证错误处理与日志口径一致。
 * 传输层（electron ipcMain / sidecar stdin）由 ./transport 屏蔽，业务 handler 不感知。
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- 与 transport.Handler 保持一致的可变参数签名 */
export function handle<T = unknown>(
  channel: string,
  listener: (ctx: InvokeCtx, ...args: any[]) => T | Promise<T>,
): void {
  registerHandler(channel, async (ctx, ...args) => {
    try {
      return await listener(ctx, ...args);
    } catch (err) {
      const e = err as Error;
      logger.error(`[IPC ${channel}] ${e?.stack ?? e?.message ?? String(err)}`);
      throw err;
    }
  });
}
/* eslint-enable @typescript-eslint/no-explicit-any */
