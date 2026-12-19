/**
 * Tauri 桥接层（换壳关键）。
 *
 * 提供一个与 Electron `window.dataroost` 完全同构的 `DataroostApi` 实现，
 * 让渲染层 3.9 万行业务代码零改动。原理：
 * - 普通方法（invoke/send）→ Tauri `invoke('call', { channel, args })`，由 Rust 侧转给 sidecar。
 * - 事件订阅（on*）→ Tauri `listen(channel, cb)`，返回退订函数。
 * - 直连方法（setZoomFactor/pathForFile）→ Tauri 等价 API 或前端降级。
 *
 * 不硬依赖 @tauri-apps/api 包：通过 window.__TAURI__ 动态访问（兼容 v1/v2 命名差异），
 * 这样 Electron 构建与浏览器预览构建都不受影响。
 *
 * @since 0.2.0
 */
import type { DataroostApi } from '@shared/api';
import { BRIDGE_MAP } from './bridge-map';

/** Tauri 全局对象的最小结构（动态访问，避免硬依赖） */
interface TauriGlobal {
  core?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  event?: { listen: (event: string, cb: (e: { payload: unknown }) => void) => Promise<() => void> };
}

function tauri(): TauriGlobal | undefined {
  return (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
}

/** 是否运行在 Tauri 环境 */
export function isTauri(): boolean {
  return !!tauri();
}

/** 取 invoke 函数（v2 在 core 下，v1 在顶层） */
function tauriInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined {
  const t = tauri();
  return t?.core?.invoke ?? t?.invoke;
}

/**
 * 事件 payload → 回调参数的解包规则。
 * 与 src/main/preload.ts 中对应事件的处理严格一致：Electron 版把 payload 对象
 * 拆成多个参数传给回调，Tauri 版必须复刻，否则参数错位。未列出的事件走默认
 * `cb(payload)` 单参数路径（与 preload 一致）。
 */
const EVENT_UNPACK: Record<string, (cb: (...a: unknown[]) => void, p: Record<string, unknown> | undefined) => void> = {
  // preload: cb(p.connectionId, p.sessionKey ?? '0', p.data)
  onTerminalData: (cb, p) => cb(p?.connectionId, (p?.sessionKey as string) ?? '0', p?.data),
  // preload: cb(p.connectionId, p.sessionKey ?? '0')
  onTerminalClosed: (cb, p) => cb(p?.connectionId, (p?.sessionKey as string) ?? '0'),
  // preload: cb(p.delta)
  onAiChunk: (cb, p) => cb(p?.delta),
  // preload: cb(p.id, p.status)
  onConnectionStatus: (cb, p) => cb(p?.id, p?.status),
};

/**
 * 构造 Tauri 环境下的 DataroostApi。
 * 用 Proxy 动态生成全部方法，映射来自 BRIDGE_MAP（与 preload 一一对应）。
 */
export function createTauriHost(): DataroostApi {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cache = new Map<string, (...args: any[]) => any>();

  return new Proxy({} as DataroostApi, {
    get(_target, prop: string) {
      if (cache.has(prop)) return cache.get(prop);
      const entry = BRIDGE_MAP[prop];
      if (!entry) {
        // 未知方法：返回拒绝的异步函数，避免 undefined 调用崩溃
        const fn = async () => { throw new Error(`[Tauri bridge] 未映射的方法: ${prop}`); };
        cache.set(prop, fn);
        return fn;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let fn: (...args: any[]) => any;
      // 窗口/平台类方法：sidecar 无真实窗口，改走 Tauri 命令
      if (prop === 'windowControl') {
        fn = (action: unknown) => void tauriInvoke()?.('window_control', { action });
      } else if (prop === 'notifyRendererReady') {
        fn = () => void tauriInvoke()?.('renderer_ready', {});
      } else if (prop === 'getPlatform') {
        fn = async () => (await tauriInvoke()?.('get_platform', {})) ?? 'unknown';
      } else if (prop === 'openDialog') {
        fn = (opts: unknown) => tauriInvoke()?.('open_dialog', { opts }) ?? Promise.resolve(null);
      } else if (entry.kind === 'event') {
        // 事件订阅：同步返回退订函数；listen 完成后若已退订则立即卸载
        fn = (cb: (...cbArgs: unknown[]) => void) => {
          let unlisten: (() => void) | null = null;
          let cancelled = false;
          void tauri()?.event?.listen(entry.channel!, (e) => {
            const p = e.payload as Record<string, unknown> | undefined;
            // Electron 版 preload 会把部分事件的 payload 拆成多个回调参数。
            // 这里按方法名复刻同样的解包，否则回调参数错位（如 onConnectionStatus
            // 的 id 收到整个对象、status 为 undefined，导致状态永远停在"连接中"）。
            const unpack = EVENT_UNPACK[prop];
            if (unpack) {
              unpack(cb, p);
            } else if (p && typeof p === 'object' && '__args' in p) {
              // 兼容后端未来可能显式携带的 __args 约定
              (cb as (...a: unknown[]) => void)(...(p.__args as unknown[]));
            } else {
              cb(p);
            }
          }).then((u) => {
            if (cancelled) u();
            else unlisten = u;
          });
          return () => { cancelled = true; unlisten?.(); };
        };
      } else if (entry.kind === 'direct') {
        // 直连方法：前端本地实现
        if (prop === 'setZoomFactor') {
          fn = (factor: number) => {
            const z = Math.min(1.5, Math.max(0.5, factor));
            (document.body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(z);
          };
        } else {
          // pathForFile：Tauri 下拖拽给的是路径字符串而非 File，PoC 阶段返回空串
          fn = () => '';
        }
      } else {
        // invoke / send：统一走 call 命令
        fn = async (...args: unknown[]) => {
          const invoke = tauriInvoke();
          if (!invoke) throw new Error('[Tauri bridge] 未检测到 window.__TAURI__');
          const res = await invoke('call', { channel: entry.channel, args }) as {
            ok: boolean; data?: unknown; error?: string; code?: string; details?: unknown;
          };
          if (!res || res.ok !== true) {
            const err = new Error(res?.error ?? `[Tauri bridge] call 失败: ${entry.channel}`) as Error & { code?: string; details?: unknown };
            if (res?.code) err.code = res.code;
            if (res?.details !== undefined) err.details = res.details;
            throw err;
          }
          return res.data;
        };
      }
      cache.set(prop, fn);
      return fn;
    },
  });
}
