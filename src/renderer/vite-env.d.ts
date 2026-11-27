/// <reference types="vite/client" />

/**
 * 渲染进程环境声明。
 * 声明 preload 注入的 `window.dataroost` 安全 API 白名单（真实实现，无 mock）。
 *
 * @since 0.1.0
 */
import type { DataroostApi } from '@shared/api';

declare global {
  interface Window {
    dataroost: DataroostApi;
  }
}
