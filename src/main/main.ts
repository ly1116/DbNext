import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain } from 'electron';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { registerIpc } from './ipc';
import { pruneAudit } from './services/audit.service';
import { initAutoUpdater } from './auto-update';
import { startAutoSync } from './services/sync.service';
import { disposeAll } from './clients/manager';
import { loadGeneralPrefs } from './services/connection-store';
import { buildMenu } from './menu';
import { createLogger } from './logger';
import { defaultWindowState, loadWindowState, saveWindowState } from './window-state';
import { createSplash, closeSplashNow } from './splash';
import { IPC } from '@shared/ipc-channels';

/**
 * Electron 主进程入口。
 *
 * 职责：
 * 1. 等待 app ready 后创建主窗口
 * 2. 注册 IPC 路由（registerIpc）
 * 3. 构建原生菜单（buildMenu）
 * 4. 根据环境加载渲染内容（dev server 或打包后的静态文件）
 *
 * 安全：contextIsolation 开启、nodeIntegration 关闭，渲染进程只经 preload 白名单通信。
 *
 * @since 0.1.0
 */
const logger = createLogger('main');

// 在 app ready 之前禁用硬件加速：无 GPU / 无显示的沙箱或远程桌面环境下，
// Electron 的 GPU 子进程会反复崩溃并触发 FATAL 退出（"GPU process isn't usable"）。
// 禁用后回退软件渲染，桌面窗口仍可正常创建与交互。
app.disableHardwareAcceleration();

// Windows 任务栏/通知归属：不设置时 dev 模式显示为 "Electron"
app.setAppUserModelId('com.dataroost.app');

/** 主窗口引用（单窗口应用） */
let mainWindow: BrowserWindow | null = null;

/** 启动页引用（仅首启展示一次；重建/激活场景为 null） */
let splash: BrowserWindow | null = null;

/**
 * 「显示主窗口」的待执行回调。
 * 启动时主窗口 show:false 隐藏，只显示透明启动页；渲染层首屏挂载后发出
 * APP_RENDERER_READY，由全局 ipcMain 监听调用本回调放行显示。
 */
let revealMainWindow: (() => void) | null = null;

/** 渲染进程最近一次崩溃原因（用于 window-all-closed 兜底：崩溃导致的关闭不退出应用） */
let lastRenderCrash: { reason: string } | null = null;

/** 系统托盘引用（开启「关闭时最小化到托盘」后创建） */
let tray: Tray | null = null;

/** 正在退出标记：before-quit 置位，close 事件据此放行（否则托盘驻留会拦住退出） */
let quitting = false;

/** 是否开发模式（Vite dev server 运行在 5173） */
const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';

/**
 * 解析窗口/任务栏图标路径。
 *
 * 打包后 Windows 用 exe 内嵌图标、macOS 用 icns，无需显式设置；
 * 开发模式（electron:dev）运行的是裸 electron.exe，必须显式传 icon，
 * 否则任务栏/Alt-Tab 显示默认 Electron 图标。
 */
function resolveWindowIcon(): string | undefined {
  const ico = join(__dirname, '../build/icon.ico');
  return existsSync(ico) ? ico : undefined;
}

/** 解析托盘图标（优先 png；都缺失时空图兜底，Windows 会显示默认图标） */
function resolveTrayIcon() {
  const png = join(__dirname, '../build/icon.png');
  if (existsSync(png)) return nativeImage.createFromPath(png);
  const ico = join(__dirname, '../build/icon.ico');
  if (existsSync(ico)) return nativeImage.createFromPath(ico);
  return nativeImage.createEmpty();
}

/**
 * 从托盘/最小化恢复主窗口：restore → show → focus。
 *
 * 注意：app.disableHardwareAcceleration()（软件渲染）下，Windows 的 hide→show
 * 存在已知的「不重绘」问题 —— 窗口显示出来但内容白屏/花屏，必须主动
 * invalidate() 强制合成器重绘一次才能恢复。
 */
function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.invalidate();
}

/** 创建系统托盘：单击恢复主窗口；右键菜单 = 显示 / 退出 */
function ensureTray(): void {
  if (tray) return;
  tray = new Tray(resolveTrayIcon());
  tray.setToolTip('DataRoost');
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => showMainWindow());
}

/**
 * 关闭事件拦截：开启「关闭时最小化到托盘」且非退出流程时，
 * 隐藏窗口并保持全部连接后台存活；托盘「退出」或未开启时正常关闭。
 *
 * macOS 特例：红黄绿按钮走系统原生行为，直接放行窗口关闭（不拦截、不最小化到托盘）。
 * 否则：(1) 点 X 只把窗口 hide 掉、应用仍驻留，用户感觉「关不掉」；
 *       (2) 原生全屏下对全屏窗口 hide() 会残留黑屏。
 * macOS 窗口关闭后应用仍驻留 Dock（window-all-closed 不 quit），点击 Dock 经 activate 重建窗口，
 * 全部连接保持存活——既符合 mac 习惯，又规避黑屏。
 */
function handleMainWindowClose(e: Electron.Event): void {
  if (quitting) return;
  if (process.platform === 'darwin') return; // macOS：红黄绿走原生关闭，不拦截
  let closeToTray = false;
  try {
    closeToTray = loadGeneralPrefs().closeToTray === true;
  } catch {
    /* 偏好读取失败按默认行为关闭 */
  }
  if (closeToTray) {
    e.preventDefault();
    mainWindow?.hide();
    ensureTray();
  }
}

/** 创建主窗口：恢复上次的尺寸/位置/最大化状态（真实桌面应用标准行为） */
function createWindow(splashArg?: BrowserWindow | null): void {
  const saved = loadWindowState();
  const state = saved ?? defaultWindowState();

  mainWindow = new BrowserWindow({
    title: 'DataRoost',
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#0d0d0d',
    // 首帧绘制前不显示，避免空白/黑屏闪现；显示时机交由 ready-to-show 接管
    show: false,
    ...(resolveWindowIcon() ? { icon: resolveWindowIcon() } : {}),
    // 窗口 chrome 按平台走真实系统行为：
    // - macOS: hiddenInset 隐藏标题栏，系统原生红黄绿按钮显示在左上角（真实系统控件）
    // - Windows/Linux: frame:false 去掉原生标题栏，由渲染层 TitleBar 提供真实的最小化/最大化/关闭（IPC → BrowserWindow）
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : { frame: false }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // ⚠️ 绝不能在 show 前调用 maximize()：Electron 的 maximize() 会**隐式显示窗口**，
  // 即使构造时 show:false 也会立刻露出尚未挂载 React 的纯黑主窗口（带交通灯的大黑窗），
  // 与透明启动页叠加成「黑底 + 中间 logo」——正是要消除的启动画面。
  // 构造时已按存档 width/height 建窗（尺寸本就接近最大化），故无需提前 maximize；
  // 真正的 maximize() 延后到 reveal() 中 show() 之后执行，视觉上无小窗闪动。

  // 拖动 / 缩放：防抖持久化窗口状态；最大化切换：即时推送渲染端同步按钮图标
  let saveTimer: NodeJS.Timeout | null = null;
  const persist = () => {
    if (!mainWindow) return;
    saveWindowState({ ...mainWindow.getBounds(), isMaximized: mainWindow.isMaximized() });
  };
  const schedulePersist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, 400);
  };
  mainWindow.on('resize', schedulePersist);
  mainWindow.on('move', schedulePersist);
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send(IPC.WINDOW_MAXIMIZED, true);
    persist();
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send(IPC.WINDOW_MAXIMIZED, false);
    schedulePersist();
  });
  mainWindow.on('close', (e) => handleMainWindowClose(e));
  mainWindow.on('close', persist);

  // 启动期间主窗口保持隐藏：ready-to-show 只代表「首帧可绘制」，此时 React 往往还没挂载，
  // 若此刻 show 会露出带交通灯的纯黑大窗，透明启动页浮在中间（正是要去掉的「外面那一圈」）。
  // 改为等渲染层首屏挂载完成的 APP_RENDERER_READY 信号；并加兜底超时防止渲染异常时窗口永不出现。
  let revealed = false;
  const reveal = (source: 'renderer' | 'fallback' | 'ready-to-show' = 'renderer') => {
    if (revealed || !mainWindow || mainWindow.isDestroyed()) return;
    revealed = true;
    revealMainWindow = null;
    logger.info(`主窗口显示（触发=${source}）`);
    // 原子切换：先销毁启动页，再显示主窗口，绝不让两个窗口同时可见
    // （dismissSplash 的淡出会造成「黑底大窗 + logo 小窗」叠加约 1 秒）
    closeSplashNow(splashArg ?? null);
    mainWindow.show();
    // 最大化必须在 show 之后调用（见上方 createWindow 注释）
    if (state.isMaximized) mainWindow.maximize();
    mainWindow.focus();
  };
  if (splashArg) {
    // 首启：等渲染层首屏挂载信号，启动期间屏幕上只有透明启动页
    revealMainWindow = reveal;
  } else {
    // 重建窗口（Dock 点击 / 崩溃恢复）：没有启动页，首帧可绘制即显示，避免点了没反应
    mainWindow.once('ready-to-show', () => reveal('ready-to-show'));
  }
  // 兜底：渲染层脚本报错 / Vite 冷启动异常缓慢时强制显示。
  // 注意 dev 模式 Vite 首次依赖预构建可能耗时数十秒，8 秒太短会在 React 挂载前
  // 提前露出纯黑主窗口（正是要消除的现象），故放到 45 秒；正常启动由 renderer 信号提前放行。
  const fallback = setTimeout(() => reveal('fallback'), 45000);
  mainWindow.once('closed', () => {
    clearTimeout(fallback);
    if (revealMainWindow === reveal) revealMainWindow = null;
  });

  // 加载渲染内容
  if (isDev) {
    // 统一使用 IPv4 地址，与 Vite dev server 的 host: '127.0.0.1' 保持一致
    mainWindow.loadURL('http://127.0.0.1:5173');
  } else {
    mainWindow.loadFile(join(__dirname, '../dist/index.html'));
  }

  buildMenu(mainWindow);
  mainWindow.on('closed', () => (mainWindow = null));
  // 诊断用：捕获渲染进程消失。
  // 防御性兜底：Windows 下 app.on('window-all-closed') 会直接 app.quit()，
  // 若渲染进程崩溃并导致窗口销毁，整应用会「启动一下就退出」。
  // 故崩溃（非主动退出）时先尝试重建渲染上下文，而不是任由应用退出。
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`渲染进程消失（reason=${details.reason}, exitCode=${details.exitCode}）`);
    if (quitting) return;
    if (details.reason !== 'clean-exit') {
      logger.warn('渲染进程异常，尝试重建窗口…');
      lastRenderCrash = { reason: details.reason };
      try {
        if (isDev) mainWindow?.loadURL('http://127.0.0.1:5173');
        else mainWindow?.loadFile(join(__dirname, '../dist/index.html'));
        // reload 已触发：若窗口仍存活则清除崩溃标记；若窗口已被销毁，
        // loadURL 会抛错被 catch，标记保留，转由 window-all-closed 兜底重建。
        lastRenderCrash = null;
      } catch (e) {
        logger.error(`重建窗口失败: ${e}`);
      }
    }
  });
}

/**
 * 创建独立 SSH 会话窗口：与主窗口同一渲染应用，通过 `?ssh=<connectionId>`
 * 告知渲染端启动后自动打开该主机的终端会话（见 App.tsx 启动逻辑）。
 * 不接管 mainWindow / 托盘 / 启动页，关闭行为等同普通窗口。
 */
function createSessionWindow(connectionId: string): BrowserWindow {
  const win = new BrowserWindow({
    title: 'DataRoost · 终端会话',
    width: 980,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0d0d0d',
    show: false,
    ...(resolveWindowIcon() ? { icon: resolveWindowIcon() } : {}),
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : { frame: false }),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  const qs = `ssh=${encodeURIComponent(connectionId)}`;
  if (isDev) {
    void win.loadURL(`http://127.0.0.1:5173/?${qs}`);
  } else {
    void win.loadFile(join(__dirname, '../dist/index.html'), { search: qs });
  }
  buildMenu(win);
  return win;
}

// 诊断用：主进程未捕获异常 / 未处理的 Promise 拒绝，一律打印，避免静默退出
process.on('uncaughtException', (err) => {
  logger.error(`主进程未捕获异常: ${(err as Error).stack || err}`);
});
process.on('unhandledRejection', (reason) => {
  logger.error(`主进程未处理的拒绝: ${reason}`);
});
app.on('quit', (_event, exitCode) => {
  logger.info(`app quit, exitCode=${exitCode}`);
});

// 应用就绪后启动
app.whenReady().then(() => {
  registerIpc();
  pruneAudit();
  // 渲染层首屏挂载完成 → 显示主窗口（启动期间只有透明启动页可见）
  ipcMain.on(IPC.APP_RENDERER_READY, () => {
    logger.info('收到渲染层就绪信号');
    if (revealMainWindow) revealMainWindow();
    else logger.info('就绪信号到达时主窗口已显示，忽略');
  });
  initAutoUpdater();
  // 云同步自动任务：定时上传 / 改动即传 / 启动自动拉取（按 sync-config 配置生效）
  startAutoSync();
  // 独立 SSH 会话窗口（右键主机 →「在新窗口打开」）
  ipcMain.handle(IPC.OPEN_SSH_WINDOW, (_e, connectionId: string) => {
    createSessionWindow(String(connectionId));
  });
  splash = createSplash();
  createWindow(splash);

  // macOS 开发模式：打包后用 icns，开发时裸 Electron 需显式设置 Dock 图标
  if (process.platform === 'darwin' && app.dock) {
    const png = join(__dirname, '../build/icon.png');
    if (existsSync(png)) app.dock.setIcon(png);
  }

  // macOS：点击 dock 图标重建窗口
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// 除 macOS 外，所有窗口关闭即退出；但若窗口是因渲染进程崩溃被销毁，
// 则重建窗口而非退出，避免「启动一下就自动退出」的糟糕体验。
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return; // macOS 保留窗口/应用驻留
  if (!quitting && lastRenderCrash) {
    logger.warn(`窗口因渲染崩溃（${lastRenderCrash.reason}）关闭，重建窗口而非退出应用`);
    lastRenderCrash = null;
    createWindow();
    return;
  }
  app.quit();
});

// 退出前清理所有真实连接（SSH/DB/Redis），避免资源泄漏
app.on('before-quit', () => {
  quitting = true;
  tray?.destroy();
  tray = null;
  disposeAll();
});

logger.info(`DataRoost 启动 (dev=${isDev})`);
