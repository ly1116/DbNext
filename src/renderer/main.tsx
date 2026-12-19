import React from 'react';
import ReactDOM from 'react-dom/client';
import { flushSync } from 'react-dom';
import App from './App';
import { api } from './api';
import './index.css';

/**
 * 渲染进程入口。
 *
 * 职责：
 * 1. 挂载 React 根节点到 `#root`。
 * 2. 启用 StrictMode 以便在开发期暴露副作用问题。
 *
 * 注意：渲染进程不在此处直接 import 'electron'，
 * 所有主进程能力通过 `window.dataroost`（preload 注入）访问。
 *
 * @since 0.1.0
 */
const container = document.getElementById('root');
if (!container) {
  throw new Error('[DataRoost] 未找到 #root 挂载点');
}

// flushSync 强制同步 commit：返回时首屏 DOM 已经挂载完成。
// 否则 createRoot().render() 是异步调度，主窗口可能抢在 React 挂载前显示，
// 只露出 index.html 的纯黑 body（启动期"黑大窗"的根因之一）。
const root = ReactDOM.createRoot(container);
flushSync(() => {
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});

/**
 * 通知主进程「首屏已挂载」，主窗口据此显示；启动阶段屏幕上只有透明启动页。
 *
 * ⚠️ 不能用 requestAnimationFrame：主窗口 show:false 时 Chromium 会暂停隐藏窗口的
 * rAF，导致信号永远发不出去、只能等兜底超时才显示（会露出未渲染完的黑底窗口）。
 * 改用 setTimeout + queueMicrotask，隐藏窗口下依然可靠执行。
 */
const notifyReady = () => {
  try {
    // 统一走 api（Electron 的 window.dataroost / Tauri 的 bridge 都会被正确分派）
    if (typeof api.notifyRendererReady === 'function') {
      api.notifyRendererReady();
      console.info('[DataRoost] renderer-ready 已发送');
    } else {
      console.info('[DataRoost] 无后端桥接，跳过 renderer-ready');
    }
  } catch (e) {
    console.warn('[DataRoost] renderer-ready 发送失败', e);
  }
};
// render 是同步 commit（StrictMode 下会立即挂载），稍延一拍确保 DOM 已就绪
queueMicrotask(() => setTimeout(notifyReady, 0));
// 双保险：极端节流下再补发一次（主进程 reveal 有幂等保护）
setTimeout(notifyReady, 1200);
