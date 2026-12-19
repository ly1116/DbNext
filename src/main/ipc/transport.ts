/**
 * IPC 传输层抽象（换壳关键）。
 *
 * 业务 handler 通过 `handle()` 注册一次，运行时由「传输层」决定消息从哪来、往哪去：
 * - `electron`（默认）：ipcMain.handle 收消息，webContents.send 推事件 —— 现有行为完全不变。
 * - `sidecar`：stdin 收消息、stdout 回消息，事件也走 stdout（Tauri 侧读行后 emit 给前端）。
 *
 * 这样 28 个 service / 170 个 handler 一行不用改，就能在两种外壳下复用。
 *
 * 传输模式由环境变量 `DATAROOST_TRANSPORT=sidecar` 决定；未设置即 electron。
 *
 * @since 0.2.0
 */
import { ipcMain, BrowserWindow } from 'electron';

export type TransportMode = 'electron' | 'sidecar';

/** 请求处理器：与 ipcMain.handle 的 listener 签名兼容（第一个参数是 InvokeCtx） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- handler 参数形态由各业务域决定，此处必须可变
export type Handler = (ctx: InvokeCtx, ...args: any[]) => unknown | Promise<unknown>;

/**
 * 调用上下文。electron 模式下 sender 是真实 webContents；sidecar 模式下 sender 为 null，
 * 此时 `ctx.send()` 走 stdout 事件通道。业务代码统一用 `ctx.send()` 推送，不再碰 sender。
 */
export interface InvokeCtx {
  /** electron 模式下的真实 sender；sidecar 模式为 null */
  readonly sender: Electron.WebContents | null;
  /** 向渲染端推送事件（两种模式统一入口） */
  send(channel: string, payload: unknown): void;
}

/** 当前传输模式 */
export const transportMode: TransportMode = process.env.DATAROOST_TRANSPORT === 'sidecar' ? 'sidecar' : 'electron';

/** sidecar 模式下的 handler 注册表 */
const sidecarHandlers = new Map<string, Handler>();

/** sidecar 模式下的事件输出回调（由 sidecar.ts 注入） */
let eventSink: ((channel: string, payload: unknown) => void) | null = null;

/** 由 sidecar.ts 注入事件输出函数 */
export function setEventSink(fn: (channel: string, payload: unknown) => void): void {
  eventSink = fn;
}

/**
 * 注册一个 handler（供 _shared.ts 的 handle() 调用）。
 * electron 模式：注册到 ipcMain.handle；sidecar 模式：存入内存表。
 */
export function registerHandler(channel: string, listener: Handler): void {
  if (transportMode === 'electron') {
    ipcMain.handle(channel, async (event, ...args) => {
      const ctx: InvokeCtx = {
        sender: event.sender,
        send: (ch, payload) => {
          if (!event.sender.isDestroyed()) event.sender.send(ch, payload);
        },
      };
      return listener(ctx, ...args);
    });
  } else {
    sidecarHandlers.set(channel, listener);
  }
}

/** sidecar 模式：按通道取 handler */
export function getSidecarHandler(channel: string): Handler | undefined {
  return sidecarHandlers.get(channel);
}

/** sidecar 模式：已注册通道数 */
export function sidecarHandlerCount(): number {
  return sidecarHandlers.size;
}

/**
 * 统一推送入口（替代散落各处的 webContents.send / e.sender.send）。
 * - electron：广播给所有窗口（保持原 semantics；原代码多数就是 getAllWindows 遍历）。
 * - sidecar：走注入的 eventSink → stdout。
 */
export function pushToRenderer(channel: string, payload: unknown): void {
  if (transportMode === 'sidecar') {
    eventSink?.(channel, payload);
    return;
  }
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

/**
 * electron 模式：取消注册（测试/热重载用）。sidecar 模式：清空内存表。
 */
export function unregisterAll(channel: string): void {
  if (transportMode === 'electron') ipcMain.removeHandler(channel);
  else sidecarHandlers.delete(channel);
}

/**
 * 从调用上下文取所属 BrowserWindow（对话框父窗口 / 窗口控制用）。
 * sidecar 模式无窗口概念，返回 undefined，调用方需据此降级。
 */
export function windowFromCtx(ctx: InvokeCtx): Electron.BrowserWindow | undefined {
  return ctx.sender ? BrowserWindow.fromWebContents(ctx.sender) ?? undefined : undefined;
}
