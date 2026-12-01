import { useRef } from 'react';

/**
 * 常驻挂载标签页的可见性守卫。
 *
 * DbDataTabs 用 `hidden`（display:none）切换 tab，组件不卸载——
 * 于是隐藏 tab 里的 window 监听/定时器/补全 provider 仍会响应全局事件，
 * 造成「隐藏 tab 误改数据 / 抢占焦点 / 后台轮询查库」。
 *
 * 用法：把返回的 ref 挂在组件根容器上，在全局回调首行调用 `isHidden()` 跳过。
 */
export function useTabVisible<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T>(null);
  /** 组件当前不可见（父容器 display:none 时 offsetParent 为 null） */
  const isHidden = () => ref.current?.offsetParent === null;
  return { ref, isHidden };
}
