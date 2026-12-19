/* eslint-disable @typescript-eslint/no-var-requires -- 垫片需按运行时条件 require，避免在 sidecar 加载 electron */
/**
 * Electron API 垫片（换壳关键）。
 *
 * 目的：让原本 `import { app } from 'electron'` 的 service 在两种外壳下都能跑：
 * - electron 模式：完全转发真实 electron 模块（行为零变化）。
 * - sidecar 模式（纯 Node，无 electron 运行时）：提供等价实现。
 *
 * 用法：把 service 顶部的 `from 'electron'` 改为 `from '@main/electron-shim'`。
 * 现阶段只迁「存储路径 / 平台 / shell」这类无 UI 依赖的能力；
 * clipboard / dialog / BrowserWindow 等仍需 UI 的能力由 Tauri 侧命令提供（见 docs）。
 *
 * 判定依据：环境变量 DATAROOST_TRANSPORT=sidecar（与 transport.ts 一致）。
 *
 * @since 0.2.0
 */
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

const isSidecar = process.env.DATAROOST_TRANSPORT === 'sidecar';

/** 纯 Node 实现的 userData 目录（对齐 Electron 各平台约定） */
function nodeUserData(): string {
  switch (process.platform) {
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'DataRoost');
    case 'win32':
      return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'DataRoost');
    default:
      return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'DataRoost');
  }
}

/** 纯 Node 实现的 shell（用系统默认程序打开） */
async function nodeOpen(target: string): Promise<string> {
  const { execFile } = await import('node:child_process');
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', target] : [target];
  return new Promise((resolve) => {
    execFile(cmd, args, (err) => resolve(err ? String(err.message ?? err) : ''));
  });
}

/**
 * app 垫片。electron 模式直接返回真实 app；sidecar 模式返回等价对象。
 * 用 getter 延迟取 electron，避免 sidecar 下 require('electron') 报错。
 */
export const app: {
  getPath: (name: string) => string;
  isPackaged: boolean;
  getVersion: () => string;
  getAppPath?: () => string;
} = isSidecar
  ? {
      getPath: (name: string) => {
        if (name === 'userData') return nodeUserData();
        if (name === 'home') return homedir();
        // 其它路径按需映射；未覆盖的回退到 userData 下的同名目录
        return join(nodeUserData(), name);
      },
      isPackaged: process.env.DATAROOST_PACKAGED === '1',
      getVersion: () => process.env.DATAROOST_VERSION ?? '0.0.0',
      getAppPath: () => process.cwd(),
    }
  : require('electron').app;

/**
 * shell 垫片。electron 模式转发真实 shell；sidecar 模式用系统命令实现 openExternal/openPath/showItemInFolder。
 */
export const shell: {
  openExternal: (url: string) => Promise<void>;
  openPath: (path: string) => Promise<string>;
  showItemInFolder: (path: string) => void;
} = isSidecar
  ? {
      openExternal: async (url: string) => { await nodeOpen(url); },
      openPath: async (path: string) => nodeOpen(path),
      showItemInFolder: (path: string) => {
        // 文件管理器选中：macOS 用 open -R，Linux 打开所在目录，Windows 用 explorer /select
        const { execFile } = require('node:child_process');
        if (process.platform === 'darwin') execFile('open', ['-R', path]);
        else if (process.platform === 'win32') execFile('explorer', ['/select,', path]);
        else execFile('xdg-open', [require('node:path').dirname(path)]);
      },
    }
  : require('electron').shell;

/**
 * safeStorage 垫片。
 * - electron 模式：转发真实 safeStorage（OS 密钥环加密）。
 * - sidecar 模式：PoC 阶段降级为不可用 → vault.ts 走「明文 + 文件权限 0600」路径并告警。
 *   生产化时可接入 macOS `security` / libsecret / Windows DPAPI（见 docs 风险项）。
 */
export const safeStorage: {
  isEncryptionAvailable: () => boolean;
  encryptString: (text: string) => Buffer;
  decryptString: (buffer: Buffer) => string;
} = isSidecar
  ? {
      isEncryptionAvailable: () => false,
      encryptString: (text: string) => Buffer.from(text, 'utf8'),
      decryptString: (buffer: Buffer) => buffer.toString('utf8'),
    }
  : require('electron').safeStorage;

/** 平台常量（electron 模式等价于 process.platform） */
export const electronPlatform = platform();

/** 当前是否运行在 sidecar 模式 */
export { isSidecar };
