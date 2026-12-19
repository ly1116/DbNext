# DataRoost 换壳迁移方案（深度①：Tauri 2 + Node sidecar）

> 目标：只解决「包太大」，把安装包从 ~100MB 压到 ~35–45MB，React 界面与全部后端逻辑一行不改。
> 状态：可执行方案，代码尚未改动。调研基准：2026-12-19，实测本地代码。
> 关联文档：`rust-rewrite-evaluation.md`（总体评估）、`react-coding-spec.md`（前端规范）。

---

## 0. 一页结论

| 项 | 结论 |
|---|---|
| 换壳对象 | Electron 外壳 → Tauri 2；Node 主进程打包成 sidecar 随附 |
| 前端改动 | **0 行**（3.9 万行 React 原样保留） |
| 后端改动 | 业务逻辑（28 个 service）**0 行**；只改「传输层」与「Electron API 垫片」 |
| 桥接层改动 | 185 个方法重接，其中 **170 个机械映射**、11 个事件订阅、2 个原生 API、2 个 send |
| 包体预期 | ~100MB → **~35–45MB**（降约 60%） |
| 周期 | 3–5 周（含 PoC 1 周） |
| 最大风险 | 主进程 19 个文件依赖 `electron` 模块（路径/剪贴板/对话框/窗口/推送），需要一层兼容垫片 |
| 回退 | 双栈并行，Electron 构建保留，随时可退回 |

**一句话**：把 Electron 当「窗户+门框」换掉，屋里的人（React + Node 业务代码）不搬家。难点不在 185 个方法本身，而在「Electron 运行时提供的那些便利 API」要在 sidecar 里找到等价物。

---

## 1. 现状基线（实测数据）

### 1.1 代码与依赖规模

| 指标 | 实测值 | 来源 |
|---|---|---|
| 源码总量 | 206 文件 / 约 5.4 万行 | 主进程 1.3 万 / 渲染层 3.9 万 / shared 2438 |
| 主进程 service | 28 个 | `src/main/services/` |
| IPC 通道常量 | 183 个 | `src/shared/ipc-channels.ts` |
| 桥接方法 | 185 个 | `src/main/preload.ts` |
| 生产依赖 | 7 个直接依赖 | electron-updater, ioredis, mysql2, openai, oracledb, pg, ssh2 |

### 1.2 包体构成（实测）

| 构成 | 源码体积 | 进包后（压缩估算） | 占比 |
|---|---|---|---|
| Electron 运行时 | 207 MB（`Electron.app` 197MB） | ~90 MB | **~88%** |
| 你的代码 + 生产依赖 | ~30 MB | ~10–12 MB | ~12% |
| 其中 `openai` | 9.6 MB | — | 可优化点 |
| 其中 `oracledb` | 4.4 MB | — | 原生驱动，保留 |

**结论**：删光自己的代码包也只小 12%。这是壳的税。换壳是唯一的数量级解法。

### 1.3 桥接层方法分类（精确统计）

| 类型 | 数量 | 机制 | 迁移难度 |
|---|---|---|---|
| `invoke`（请求-响应） | 170 | `ipcRenderer.invoke` → 主进程 `handle` | 低：统一收口成 1 个 `call` |
| `on`（主进程推送订阅） | 11 | `ipcRenderer.on` → `webContents.send` | 中：改成 Tauri event/channel |
| `send`（单向通知） | 2 | `ipcRenderer.send` | 低 |
| `direct`（直连 Electron API） | 2 | `webFrame.setZoomFactor` / `webUtils.getPathForFile` | 中：找 Tauri 等价物 |

---

## 2. 目标架构

### 2.1 调用链对比

一张查询在新架构里怎么走：

```mermaid
sequenceDiagram
    participant UI as React 界面（不变）
    participant API as api.ts（薄适配）
    participant Tauri as Tauri 壳（Rust 几十行）
    participant Side as Node sidecar（原主进程）
    participant DB as 数据库/SSH/Redis

    UI->>API: api.runSql(connId, sql, db)
    API->>Tauri: invoke('call', {method:'runSql', args:[...]})
    Tauri->>Side: stdin 写一行 JSON（或本地 HTTP POST）
    Side->>DB: 复用现有 pg/mysql2/oracledb 驱动
    DB-->>Side: 结果
    Side-->>Tauri: stdout 一行 JSON（ correlates id）
    Tauri-->>API: Promise resolve
    API-->>UI: QueryResult
```

### 2.2 分层变化

```mermaid
graph TB
    subgraph 现在["现在：Electron"]
        A1["React 渲染层 3.9万行"] --> A2["api.ts (window.dataroost)"]
        A2 --> A3["preload.ts contextBridge"]
        A3 --> A4["ipcMain 183 通道"]
        A4 --> A5["28 个 service + 7 依赖"]
        A6["Electron 运行时 207MB"] -.承载.-> A1
        A6 -.承载.-> A5
    end
    subgraph 目标["目标：Tauri 2 + sidecar"]
        B1["React 渲染层 3.9万行（不变）"] --> B2["api.ts 薄适配（改）"]
        B2 --> B3["window.__TAURI__ invoke"]
        B3 --> B4["Tauri 壳：1 个 call 命令（新写）"]
        B4 --> B5["Node sidecar（原主进程）"]
        B5 --> B6["28 个 service + 7 依赖（不变）"]
        B7["Tauri 壳 ~5MB + WebView 系统自带"] -.承载.-> B1
        B8["Node 运行时 ~30MB"] -.承载.-> B6
    end
```

**关键设计**：**不要让 Tauri 写 185 个转发命令**。让 `api.ts` 把所有调用打包成 `{method, args}` 发给唯一的 `call` 命令，Tauri 原样转给 sidecar，sidecar 里复用现有 `IPC` 分发逻辑。这样 Rust 侧代码只有几十行。

---

## 3. 迁移清单（185 方法全量）

> 图例：**[机械]** = 位置参数打包成数组即可；**[事件]** = 改 Tauri event/channel；**[垫片]** = 需 Electron API 等价物；**[特殊]** = 需单独设计。
> 迁移统一走 `api.ts` 的薄适配层：`invoke('call', { method: '<IPC常量>', args: [...] })`，业务调用点（约 200 处）零改动。

### 3.1 应用与窗口（8 个：4 特殊 + 2 垫片 + 1 事件 + 1 机械）

| # | 方法 | 通道 | 参数 | 分类 | 迁移说明 |
|---|---|---|---|---|---|
| 1 | `getVersion` | APP_VERSION | — | [机械] | sidecar 读 package.json 版本 |
| 2 | `getPlatform` | APP_PLATFORM | — | [垫片] | `process.platform` → `win32/linux/darwin` |
| 3 | `notifyRendererReady` | APP_RENDERER_READY | — | [特殊] | 原为主进程 show 窗口；Tauri 用 `getCurrentWindow().show()` |
| 4 | `windowControl` | WINDOW_CONTROL | action | [特殊] | minimize/maximize/close → Tauri `Window` API |
| 157 | `setZoomFactor` | (直连) | factor | [垫片] | `webFrame.setZoomFactor` → Tauri `WebviewWindow.setZoom` 或 CSS zoom |
| 162 | `toggleDevTools` | APP_TOGGLE_DEVTOOLS | — | [特殊] | Tauri 用 `WebviewWindow.openDevTools()`（debug build） |
| 175 | `setNativeBackgroundColor` | WINDOW_SET_BG | color | [特殊] | Tauri `WebviewWindow.setBackgroundColor` |
| 164 | `onMaximized` | WINDOW_MAXIMIZED | cb | [事件] | Tauri window resize 事件 + 主动 emit |

### 3.2 连接管理（12 个：9 机械 + 1 特殊 + 2 垫片）

| # | 方法 | 通道 | 参数 | 分类 |
|---|---|---|---|---|
| 5 | `openSshWindow` | OPEN_SSH_WINDOW | connectionId | [特殊] 新开窗口 → Tauri `WebviewWindow` 创建 |
| 6 | `openExternal` | OPEN_EXTERNAL | url | [垫片] `shell.openExternal` → Tauri `open` 插件 |
| 7 | `nacosConsoleUrl` | NACOS_CONSOLE_URL | connectionId | [垫片] 同上（external browser） |
| 8 | `listConnections` | CONNECTION_LIST | — | [机械] |
| 9 | `saveConnection` | CONNECTION_SAVE | cfg | [机械] |
| 10 | `deleteConnection` | CONNECTION_DELETE | id | [机械] |
| 11 | `testConnection` | CONNECTION_TEST | cfg | [机械] |
| 12 | `connect` | CONNECTION_CONNECT | id | [机械] |
| 13 | `disconnect` | CONNECTION_DISCONNECT | id | [机械] |
| 14 | `exportProfile` | CONNECTION_EXPORT | ids | [机械] |
| 15 | `importProfile` | CONNECTION_IMPORT | json | [机械] |
| 163 | `onConnectionStatus` | CONNECTION_STATUS | cb | [事件] sidecar 主动 emit |

### 3.3 SSH 终端（6 个，含 2 事件 1 特殊）

| # | 方法 | 通道 | 参数 | 分类 | 说明 |
|---|---|---|---|---|---|
| 16 | `terminalCreate` | TERMINAL_CREATE | connectionId, opts, sessionKey | [特殊] | 依赖 `event.sender` 定位窗口；改成 session 级 channel |
| 17 | `terminalWrite` | TERMINAL_WRITE | connectionId, data, sessionKey | [机械] | |
| 18 | `terminalResize` | TERMINAL_RESIZE | connectionId, dims, sessionKey | [机械] | |
| 19 | `terminalExit` | TERMINAL_EXIT | connectionId, sessionKey | [机械] | |
| 20 | `onTerminalData` | TERMINAL_DATA | cb | [事件] | 高频流，用 Tauri Channel 而非 event（性能） |
| 21 | `onTerminalClosed` | TERMINAL_CLOSED | cb | [事件] | |

> ⚠️ 终端是**高频推送**场景（每 keystroke 回声），事件总线会掉帧。必须用 Tauri v2 `Channel` 或 sidecar→Tauri 的专用流式通道，实测验收。

### 3.4 SFTP 文件树（10 个，全机械）

| # | 方法 | 通道 | 参数 |
|---|---|---|---|
| 22 | `listDir` | SFTP_LIST | connectionId, path |
| 23 | `stat` | SFTP_STAT | connectionId, path |
| 24 | `mkdir` | SFTP_MKDIR | connectionId, path |
| 25 | `remove` | SFTP_REMOVE | connectionId, path, recursive |
| 26 | `rename` | SFTP_RENAME | connectionId, oldPath, newPath |
| 27 | `chmod` | SFTP_CHMOD | connectionId, path, modeOctal |
| 28 | `touch` | SFTP_TOUCH | connectionId, path |
| 29 | `readTextFile` | SFTP_READ_TEXT | connectionId, path |
| 30 | `writeTextFile` | SFTP_WRITE_TEXT | connectionId, path, content |
| 31 | `extractArchive` | SFTP_EXTRACT | connectionId, remotePath, targetDir |

### 3.5 传输队列（8 个，含 1 事件）

| # | 方法 | 通道 | 参数 | 分类 |
|---|---|---|---|---|
| 32 | `upload` | TRANSFER_UPLOAD | connectionId, localPath, remotePath | [机械] |
| 33 | `download` | TRANSFER_DOWNLOAD | connectionId, remotePath, localPath | [机械] |
| 34 | `uploadDir` | TRANSFER_UPLOAD_DIR | connectionId, localPath, remotePath | [机械] |
| 35 | `downloadDir` | TRANSFER_DOWNLOAD_DIR | connectionId, remotePath, localPath | [机械] |
| 36 | `listTransfers` | TRANSFER_LIST | — | [机械] |
| 37 | `cancelTransfer` | TRANSFER_CANCEL | id | [机械] |
| 38 | `clearTransfers` | TRANSFER_CLEAR | — | [机械] |
| 39 | `onTransferProgress` | TRANSFER_PROGRESS | cb | [事件] 进度流，用 Channel |

### 3.6 Redis（8 个，全机械）

`redisKeys` / `redisGet` / `redisSet` / `redisDel` / `redisRename` / `redisExpire` / `redisSelectDb` / `redisDbInfo`（#40–47）。参数均为位置参数，直接打包。

### 3.7 Nacos（26 个，全机械）

`nacosNamespaces` / `nacosListConfigs` / `nacosGetConfig` / `nacosPublishConfig` / `nacosDeleteConfig` / `nacosHistoryList` / `nacosHistoryDetail` / `nacosUserList` / `nacosUserCreate` / `nacosUserDelete` / `nacosUserResetPassword` / `nacosRoleList` / `nacosRoleCreate` / `nacosRoleDelete` / `nacosPermissionList` / `nacosPermissionCreate` / `nacosPermissionDelete` / `nacosServiceList` / `nacosCreateService` / `nacosServiceDetail` / `nacosInstanceList` / `nacosDeleteService` / `nacosUpdateService` / `nacosRegisterInstance` / `nacosUpdateInstance` / `nacosDeleteInstance`（#48–73）。

> 走 Open API v1，纯 HTTP，sidecar 里 `fetch` 直连，无 Electron 依赖——**这 26 个是最容易迁的一组**。

### 3.8 SQL 与数据库内省（40 个，全机械）

`runSql` / `runSqlPaged` / `runScript` / `bulkInsert` / `listSchemaColumns` / `listDatabases` / `createDatabase` / `dbCreateOptions` / `listTables` / `listColumns` / `tableData` / `listSchemas` / `listObjects` / `listObjectsMeta` / `dropObject` / `objectDependents` / `renameObject` / `listPgMeta` / `addColumn` / `dropColumn` / `alterColumn` / `alterColumnPreview` / `listIndexes` / `listForeignKeys` / `listTriggers` / `getViewDefinition` / `saveViewDefinition` / `getFunctionDefinition` / `getRoutineParams` / `execRoutine` / `debugStart` / `debugStep` / `debugStop` / `getSequenceInfo` / `listUsers` / `getUserPrivileges` / `updateUserPrivileges` / `createUser` / `dropUser` / `cancelQuery`（#74–113）。

> 危险 SQL 二次确认（`withDangerousGuard`）在 `api.ts` 层，**与传输层无关，不用改**。

### 3.9 脚本 / 历史 / 片段（14 个，含 2 垫片）

| # | 方法 | 通道 | 分类 | 说明 |
|---|---|---|---|---|
| 114–119 | `listScripts` / `saveScript` / `deleteScript` / `renameScript` / `openScriptsFolder` | SCRIPT_* | [机械]+[垫片] | 存储路径 `app.getPath('userData')` → 垫片；`revealScript` 用 shell |
| 120–124 | `listHistory` / `addHistory` / `setHistoryFavorite` / `deleteHistory` / `clearHistory` | HISTORY_* | [机械] | |
| 125–127 | `listSnippets` / `saveSnippet` / `deleteSnippet` | SNIPPET_* | [机械] | |

### 3.10 对比 / 事务 / 监控 / 转储（16 个，全机械）

`runDiff` / `applySchemaSync` / `runDataDiff` / `globalSearch` / `txStatus` / `txBegin` / `txRun` / `txCommit` / `txRollback` / `listAuditDays` / `readAuditDay` / `clearAudit` / `monitorQuery` / `monitorKillSql` / `monitorIdentColumn` / `dumpDatabase`（#128–143）。

### 3.11 数据传输（3 个，含 1 事件）

`dataTransferRun` / `dataTransferCancel`（#144–145）[机械]；`onDataTransferProgress`（#146）[事件]。

### 3.12 AI 助手（5 个，含 2 事件）

`getAiSettings` / `setAiSettings` / `aiAsk`（#147–149）[机械]；`onAiChunk` / `onAiDone`（#160–161）[事件]，流式输出建议用 Channel。

### 3.13 偏好 / 同步 / OTP（16 个，全机械）

`getGeneralPrefs` / `setGeneralPrefs` / `getFolders` / `setFolders` / `getSyncConfig` / `setSyncConfig` / `resetSyncConfig` / `pushSync` / `pullSync`（#150–156, 158–159）；`onSyncChanged`（#165）[事件]；`otpList` / `otpSave` / `otpDelete` / `otpPreview`（#178–181）。

> 存储路径涉及 `app.getPath('userData')` 垫片；云同步走 Gitee gist HTTP，无需 Electron。

### 3.14 本地文件系统与对话框（6 个，含 2 特殊）

| # | 方法 | 通道 | 分类 | 说明 |
|---|---|---|---|---|
| 166 | `localList` | FS_LOCAL_LIST | [机械] | `fs.readdir` |
| 167 | `probeLocalFile` | FS_PROBE_LOCAL | [机械] | |
| 168 | `readFile` | FS_READ | [机械] | |
| 169 | `writeFile` | FS_WRITE | [机械] | |
| 170 | `openDialog` | DIALOG_OPEN | [垫片] | `dialog.showOpenDialog` → Tauri `dialog` 插件 |
| 173 | `clipboardFiles` | CLIPBOARD_FILES | [垫片] | `clipboard.readBuffer` 解析文件 URL |

### 3.15 剪贴板（3 个，含 1 特殊）

| # | 方法 | 通道 | 分类 | 说明 |
|---|---|---|---|---|
| 171 | `clipboardRead` | CLIPBOARD_READ | [垫片] | → Tauri `clipboard` 插件 |
| 172 | `clipboardWrite` | CLIPBOARD_WRITE | [垫片] | 同上 |
| 174 | `pathForFile` | (直连) | [特殊] | `webUtils.getPathForFile` 无直接对应；需前端改造用 Tauri 拖拽路径 API |

### 3.16 SSH 二次验证（2 个，含 1 事件）

`onSshInputRequest`（#176）[事件] / `sshInputRespond`（#177）[机械]。

### 3.17 自动更新（4 个，含 1 事件）

`checkUpdate` / `downloadUpdate` / `installUpdate`（#182–184）[特殊]；`onUpdateStatus`（#185）[事件]。

> ⚠️ `electron-updater` 完全不能用。Tauri 用 `@tauri-apps/plugin-updater` + 自建更新清单，需单独设计（见 §5.4）。

### 3.18 迁移难度汇总

| 分类 | 数量 | 占比 | 工作量 |
|---|---|---|---|
| [机械] 直接打包 | ~150 | 81% | 脚本半自动生成，1–2 周 |
| [事件] 改 Tauri event/channel | 11 | 6% | 逐个改，3–5 天 |
| [垫片] Electron API 等价物 | ~14 | 8% | 垫片层，1 周 |
| [特殊] 窗口/更新/拖拽/终端 | ~10 | 5% | 单独设计，1 周 |

---

## 4. Electron API 垫片层（关键风险点）

主进程 **19 个文件** `import electron`，不止 `ipcMain`。sidecar 里没有 electron 运行时，这些必须替换。做一层 `electron-shim.ts`，导出同名 API，让业务代码 `import { app } from '@main/electron-shim'` 即可，**service 逻辑不动**。

### 4.1 依赖清单（实测使用点）

| Electron API | 使用次数 | 用途 | sidecar 等价物 | 难度 |
|---|---|---|---|---|
| `app.getPath('userData')` | 7 | 连接/历史/脚本/片段/审计/同步/OTP 落盘 | `process.env.XDG_CONFIG_HOME` 或 `~/Library/Application Support/DataRoost` | 低 |
| `app.isPackaged` | 7 | 区分开发/生产路径 | sidecar 环境变量 `DATAROOST_PACKAGED=1` | 低 |
| `app.quit` / `app.on` | 8 | 生命周期 | 改由 Tauri 管理；sidecar 收到 shutdown 信号退出 | 中 |
| `clipboard.read*` / `writeText` | 9 | 终端复制粘贴 / 文件路径 | `clipboardy` 包或 Tauri 插件（经桥接） | 中 |
| `clipboard.availableFormats` | 1 | 判断剪贴板是否有文件 | 平台相关，需实测 | 中高 |
| `shell.openExternal` / `openPath` / `showItemInFolder` | 4 | 外链 / 定位脚本 | `open` npm 包（`open`, `xdg-open`） | 低 |
| `dialog.showOpenDialog` | 1 | 文件选择 | Tauri `dialog` 插件（经桥接，sidecar 无法直接弹窗） | 中 |
| `BrowserWindow.fromWebContents(e.sender)` | 3 | 对话框/窗口控制的宿主窗口 | 去掉窗口绑定，改由 Tauri 侧处理 | 中 |
| `webContents.send` / `e.sender.send` | 11 | 主动推送（终端/进度/AI/状态） | sidecar stdout 写 JSON → Tauri emit | 中高 |
| `nativeImage.createFromPath` | 3 | 窗口图标 | 移走，Tauri 侧配置图标 | 低 |
| `Menu.buildFromTemplate` / `setApplicationMenu` | 2 | 应用菜单 | Tauri `menu` 配置 | 低 |
| `screen.*` | 3 | 屏幕信息（窗口状态） | Tauri 侧处理 | 低 |
| `app.dock` | 2 | macOS Dock 图标 | Tauri 侧处理 | 低 |

### 4.2 垫片设计

```ts
// src/main/electron-shim.ts（新增，sidecar 专用）
import { homedir } from 'node:os';
import { join } from 'node:path';

export const app = {
  getPath: (name: 'userData') =>
    process.env.DATAROOST_USER_DATA ?? join(homedir(), 'Library', 'Application Support', 'DataRoost'),
  isPackaged: process.env.DATAROOST_PACKAGED === '1',
  getVersion: () => process.env.DATAROOST_VERSION ?? '0.0.0',
  // quit/on 由 sidecar 生命周期管理
};

/** 主进程 → 渲染端推送：统一走 stdout 的 JSON 行 */
export function emit(channel: string, payload: unknown): void {
  process.stdout.write(JSON.stringify({ __evt: channel, payload }) + '\n');
}
```

**改动方式**：把 19 个文件里的 `from 'electron'` 批量替换为 `from '@main/electron-shim'`（或建 tsconfig paths 别名），`webContents.send` / `e.sender.send` 替换为 `emit()`。**这 19 个文件的 import 行要改，但业务逻辑不动。**

### 4.3 传输层改造

| 端 | 改动 |
|---|---|
| `api.ts` | 185 方法改为 `invoke('call', {method, args})`；11 个 `on*` 改为 `listen(event, cb)` |
| Tauri Rust | 1 个 `call` 命令：spawn/复用 sidecar 子进程，stdin 写请求、stdout 读响应，按 id 匹配 Promise |
| sidecar 入口 | 新增 `sidecar.ts`：读 stdin 每行 JSON → 查 `IPC` 表 → 调现有 handler → stdout 写回；`emit()` 推送事件 |
| `_shared.ts` | `handle()` 包装器保持；`IpcMainInvokeEvent` 类型改成自定义 `InvokeCtx`（含 `emit`） |

**关键**：sidecar 里要**复用 `src/main/ipc/*.ts` 的 170 个 handler**，不是重写。因为 handler 只依赖 `handle()` 和 `emit()`，垫片后即可原样跑。

---

## 5. 打包方案

### 5.1 Tauri externalBin 机制

Tauri 用 `externalBin` 把 Node 运行时 + sidecar 脚本作为外部二进制随包分发：

```json
// src-tauri/tauri.conf.json
{
  "bundle": {
    "externalBin": ["binaries/node-sidecar"]
  }
}
```

**sidecar 交付物**：`node-sidecar` 是一个已打包的可执行文件（Node 运行时 + 你的 main.cjs + 生产依赖）。两种做法：

| 方案 | 做法 | 体积 | 优缺点 |
|---|---|---|---|
| A. Node 运行时 + 独立文件 | externalBin 放 `node` 可执行文件，依赖 `resources` 带 node_modules | ~40MB | 简单；但 node_modules 散落，路径处理麻烦 |
| B. 单文件 pkg/SEA | 用 `pkg` 或 Node 22 SEA 把 main.cjs + 依赖打成一个二进制 | ~35MB | 分发干净；`oracledb`/`ssh2` 原生模块需额外处理 |

**推荐 A 起步**（PoC 阶段），稳定后再考虑 B。

### 5.2 Node 运行时裁剪（可选优化）

| 手段 | 收益 | 风险 |
|---|---|---|
| 用 `node --snapshot` 预编译启动脚本 | 启动快，体积不变 | 低 |
| 剔除未用 node_modules（`openai` 9.6MB → 用 fetch 直连） | ~9MB | 中（要重写 AI 调用） |
| `oracledb` 改为 thin mode 或按需 require | ~3MB | 低 |
| 纯 JS 依赖用 esbuild 打进单文件（已有 `build-main.mjs`） | 减少文件数 | 低 |

### 5.3 原生驱动处理（必须验证）

`oracledb`（4.4MB，含原生 .node）、`ssh2`（纯 JS）、`mysql2`（纯 JS）：

- **oracledb**：Node 版 thin mode 无需 Instant Client，sidecar 里照常跑（这是保留 Node 的最大理由）
- **ssh2**：纯 JS，无问题
- **跨架构**：macOS Intel/ARM、Windows x64 需分别打包 Node + 原生模块

### 5.4 自动更新（Electron 专用，需替换）

`electron-updater` 不可用。Tauri 方案：

- 用 `@tauri-apps/plugin-updater` + `https://updater.<domain>/{{target}}/{{arch}}/{{version}}.json` 清单
- 4 个方法（check/download/install + status）改走插件
- CI 需产出 `.sig` 签名文件（`tauri signer generate`）
- **可延后**：PoC 阶段先禁用更新（4 个方法返回 no-op），P3 再补

### 5.5 构建脚本变化

| 现状 | 目标 |
|---|---|
| `npm run build` → `dist/` | 不变（前端产物 Tauri 直接加载） |
| `npm run build:main` → `dist-electron/main.cjs` | 改为 → `dist-sidecar/sidecar.cjs` |
| `npm run dist` → electron-builder | 改为 → `tauri build` + sidecar 打包 |

---

## 6. PoC 验收标准（1 周，Go/No-Go 门槛）

> 不写生产代码，只验证 4 个问题。任一不过，退回对应模块用 Node 实现或放弃换壳。

| # | 验证项 | 通过标准 | 不通过后果 |
|---|---|---|---|
| P0-1 | 现有 `dist/` 能否在 Tauri 窗口直接加载 | React 界面完整渲染，主题/字体/布局与 Electron 一致 | 前端 WebView 兼容问题 → 评估 polyfill 或放弃 |
| P0-2 | 桥接层 3 个代表方法 | 普通查询（`listConnections`）+ 流式（终端输出）+ 对话框（`openDialog`）全部跑通 | 桥接设计不成立 → 调整方案 |
| P0-3 | sidecar 打包与启动 | externalBin 随包分发，Windows/macOS/ARM 均可启动，Node 驱动可用 | 打包不可行 → 退回 Node-only 方案 |
| P0-4 | 高频推送性能 | 终端连续输出 1000 行无卡顿/丢帧；传输进度实时更新 | 事件总线性能不足 → 改 Channel 或保留 Electron |

**额外验收**：包体实测 ≤ 50MB（未压缩 dmg/msi），否则收益不达预期，重新评估。

---

## 7. 分阶段路线图

```mermaid
gantt
    title 换壳迁移阶段
    dateFormat YYYY-MM-DD
    axisFormat %m/%d
    section 验证
    P0 PoC 可行性       :p0, 2026-12-26, 7d
    section 基础改造
    P1 桥接层+垫片      :p1, after p0, 10d
    P2 Electron API 垫片 :p2, after p1, 5d
    section 打包
    P3 sidecar 打包+更新 :p3, after p2, 7d
    section 收尾
    P4 双栈比对+切换    :p4, after p3, 5d
```

| 阶段 | 内容 | 产出 | 可回退 |
|---|---|---|---|
| **P0** PoC（1 周） | 加载 dist + 3 代表方法 + sidecar 打包 | Go/No-Go 结论 | 天然 |
| **P1** 桥接层（10 天） | 185 方法改 `call`；11 事件改 channel；脚本半自动生成 | Tauri 壳 + api.ts 适配 | 保留 Electron 构建 |
| **P2** API 垫片（5 天） | 19 文件 import 替换；`emit()` 替换推送 | sidecar 可跑全部 service | 保留 Electron 构建 |
| **P3** 打包（7 天） | externalBin、原生驱动跨架构、自动更新 | 可分发安装包 | 保留 Electron 打包 |
| **P4** 双栈比对（5 天） | 同测试集跑新旧两版，逐域验收后切换 | 正式版 | 最后一天才切 |

**总周期**：3–5 周（不含 PoC 若顺利可压缩到 3 周）。

---

## 8. 风险登记

| 风险 | 等级 | 缓解 |
|---|---|---|
| 主进程 19 文件 Electron 依赖 | 🔴 高 | 垫片层集中处理；PoC 阶段先验证 `app.getPath` + `clipboard` |
| 高频推送（终端/进度）性能 | 🟠 中高 | 用 Tauri Channel；P0-4 实测 |
| `webUtils.getPathForFile` 拖拽路径 | 🟠 中高 | 前端改造，Tauri 拖拽给的是路径字符串而非 File |
| `dialog` 需从 sidecar 弹窗 | 🟠 中 | 改由 Tauri 侧弹窗，结果回传 sidecar |
| 自动更新（electron-updater） | 🟠 中 | 可延后；用 Tauri updater + 签名清单 |
| 原生驱动跨架构 | 🟡 中低 | oracledb thin mode；每架构单独打包 |
| 剪贴板文件格式（clipboardFiles） | 🟡 中低 | 平台实测；必要时保留 Electron 分支 |
| Tauri WebView 与 Chromium 差异 | 🟡 中低 | P0-1 验证；Linux WebKitGTK 需单独测 |

---

## 9. 决策门槛与下一步

**Go 条件**：PoC 4 项全过 + 包体 ≤ 50MB。
**No-Go 条件**：桥接层或打包任一不通，或包体 > 60MB（收益不足）。

**下一步动作**（等用户确认 + 本机装好 Rust 后）：
1. 装 Rust 工具链：`brew install rustup && rustup-init -y`（本机 brew + Xcode CLT 已具备）
2. 搭最小 Tauri 工程：`npm create tauri-app@latest`（选 React 已有的 dist，不重建前端）
3. 按 §6 做 4 项 PoC，产出 Go/No-Go 报告
4. Go 后按 §7 分阶段实施

---

## 附录 A：方法索引（按编号快速定位）

完整 185 方法见 `src/main/preload.ts`（185 行），本方案 §3 已按域全量列出。对应关系：
`api.ts` 方法名 ↔ `preload.ts` 方法名 ↔ `ipc-channels.ts` 通道常量，三者一一对应，迁移时以 IPC 常量为唯一锚点。

## 附录 B：不需要改的部分（明确边界）

- React 界面 3.9 万行（含虚拟表格、Monaco、内联编辑、主题令牌）
- 28 个 service 的业务逻辑（连接/查询/终端/SFTP/Redis/Nacos/AI/OTP…）
- `api.ts` 的 `withDangerousGuard` 危险 SQL 二次确认
- 所有类型定义（`src/shared/`）
- UI 组件库（`src/renderer/components/ui/`）
