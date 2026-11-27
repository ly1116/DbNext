import { BrowserWindow } from 'electron';

/**
 * 启动页（Splash）内容：纯 CSS 动画，无脚本，规避白屏/黑屏闪现。
 *
 * 风格与 darcula 暗色主题同源：单一利落蓝强调（#4d8dff）+ 朴素克制
 * （单一呼吸光环 + 细进度条），不引入渐变/彩色光球等花哨装饰。
 *
 * 窗口本身透明（transparent:true + backgroundColor 全透明）、无边框/交通灯、尺寸紧贴内容，
 * 因此四角自然透出桌面；但窗口内绘制一块**深色圆角卡片**作为启动页底板，
 * 让浅色名称/副标题有依托（全透明会让文字直接压在背后的白底内容上，几乎看不清）。
 * 卡片只有 224×168，绝不是「全屏黑底大窗」——那个是主窗口，已由 main.ts 保证启动期间隐藏。
 * 主窗口显示时由 closeSplashNow 原子销毁。
 *
 * 注意：本文件属主进程，改后必须 `npm run build:main` 重编译
 * `dist-electron/main.cjs`，否则 Electron 仍跑旧的带黑底/边框的产物。
 */

const SPLASH_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden;
  font-family: -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-user-select: none; user-select: none; }
/* 紧凑深色圆角卡片：启动页自己的底板。窗口四角仍透明，故呈现悬浮圆角卡片而非矩形黑窗 */
.card { position: absolute; inset: 12px; border-radius: 16px;
  background: linear-gradient(160deg, #1b2230 0%, #121721 100%);
  border: 1px solid rgba(255,255,255,0.09);
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.05), 0 14px 38px rgba(0,0,0,0.42);
  display: flex; flex-direction: column; align-items: center; justify-content: center; }
.mark { width: 46px; height: 46px; border-radius: 13px; background: rgba(38,48,64,0.95);
  border: 1px solid rgba(90,110,140,0.45); position: relative; display: flex; align-items: center; justify-content: center; box-shadow: 0 6px 18px rgba(0,0,0,0.35); }
.mark::before { content: ""; width: 18px; height: 18px; border: 2px solid #4d8dff; border-radius: 5px; transform: rotate(45deg); }
.mark::after { content: ""; position: absolute; width: 18px; height: 18px; border: 2px solid #4d8dff;
  border-radius: 5px; transform: rotate(45deg); opacity: .22; animation: pulse 1.5s ease-in-out infinite; }
@keyframes pulse { 0%,100% { transform: rotate(45deg) scale(1); opacity: .22; } 50% { transform: rotate(45deg) scale(1.55); opacity: .04; } }
.name { margin-top: 14px; color: #e6eaf1; font-size: 19px; font-weight: 600; letter-spacing: .5px; }
.sub { margin-top: 5px; color: #93a1b5; font-size: 10px; letter-spacing: 3px; text-transform: uppercase; }
.bar { margin-top: 16px; width: 160px; height: 3px; border-radius: 3px; background: #2a3444; overflow: hidden; }
.bar > i { display: block; height: 100%; width: 42%; border-radius: 3px; background: #4d8dff;
  animation: load 1.1s ease-in-out infinite; }
@keyframes load { 0% { transform: translateX(-110%); } 100% { transform: translateX(330%); } }
</style></head><body>
<div class="card">
  <div class="mark"></div>
  <div class="name">DataRoost</div>
  <div class="sub">Database Workbench</div>
  <div class="bar"><i></i></div>
</div>
</body></html>`;

/** 启动页首次可见时刻，用于保证最短展示时长（避免一闪而过） */
let splashShownAt = 0;

/**
 * 创建启动页窗口（frame:false、置顶、居中、不进任务栏）。
 * 内容经 data URL 即时渲染，远快于主窗口（dev 需等 Vite、prod 需等 React 挂载），
 * 故主窗口加载期间由它覆盖，杜绝空白/黑屏闪现。
 */
export function createSplash(): BrowserWindow {
  const splash = new BrowserWindow({
    width: 244,
    height: 192,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    center: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SPLASH_HTML));
  splash.once('ready-to-show', () => {
    splashShownAt = Date.now();
    splash.show();
  });
  return splash;
}

/**
 * 立即销毁启动页（无最短展示、无淡出）。
 *
 * 主窗口显示**之前**调用：若先 show 主窗口再淡出启动页，会出现约 1 秒的
 * 「黑底大窗 + 透明 logo 小窗叠加」，正是要消除的启动画面。故切换必须是原子式的：
 * 先销毁启动页，再显示主窗口，二者绝不同时可见。
 */
export function closeSplashNow(splash: BrowserWindow | null): void {
  if (!splash || splash.isDestroyed()) return;
  try {
    splash.destroy();
  } catch {
    /* 忽略已销毁 */
  }
}

/**
 * 主窗口就绪后平滑淡出并销毁启动页。
 * @param splash       启动页窗口（可能为 null：非首启、重建窗口等场景不展示）
 * @param minVisibleMs 最短展示时长，保证动画至少被感知一次
 */
export function dismissSplash(splash: BrowserWindow | null, minVisibleMs = 720): void {
  if (!splash || splash.isDestroyed()) return;
  const elapsed = Date.now() - splashShownAt;
  const wait = elapsed >= minVisibleMs ? 0 : minVisibleMs - elapsed;
  setTimeout(() => {
    if (!splash || splash.isDestroyed()) return;
    // 尚未可见（极端快速加载下）：直接销毁，避免露出一帧即消失的突兀感
    if (!splash.isVisible()) {
      try { splash.destroy(); } catch { /* noop */ }
      return;
    }
    // 软件渲染下逐帧降低不透明度，做平滑淡出
    let opacity = 1;
    const fade = () => {
      opacity -= 0.12;
      if (opacity <= 0) {
        try { splash.destroy(); } catch { /* noop */ }
        return;
      }
      try {
        splash.setOpacity(opacity);
      } catch {
        try { splash.destroy(); } catch { /* noop */ }
        return;
      }
      setTimeout(fade, 24);
    };
    fade();
  }, wait);
}
