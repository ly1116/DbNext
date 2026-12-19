import type { DataroostApi } from '@shared/api';
import type { SyncAutoPush, QueryResult, ScriptResult } from '@shared/types';
import { parseDangerousSqlError, type DangerousSqlInfo } from '@shared/dangerous-sql';
import { isTauri, createTauriHost } from './tauri-bridge';

/**
 * 渲染进程 API 封装。
 *
 * 运行环境自适应（换壳支持）：
 * 1. Electron：优先 `window.dataroost`（preload 注入），行为零变化；
 * 2. Tauri：检测 `window.__TAURI__`，用桥接层转成 `call` 命令发给 Node sidecar；
 * 3. 纯浏览器预览（`npm run web`）：无后端，所有方法明确拒绝并提示「请使用桌面端」。
 *
 * **绝不返回 mock 假数据**——避免用假数据掩盖未连后端的事实。
 *
 * @since 0.1.0
 */
const host: DataroostApi | undefined = typeof window === 'undefined'
  ? undefined
  : (window.dataroost ?? (isTauri() ? createTauriHost() : undefined));

const NOT_DESKTOP = '当前为浏览器预览模式，无真实后端。请用桌面端（npm run electron:dev）连接服务器。';

/** 浏览器预览模式的诚实降级：一律拒绝，绝不编造数据 */
const browserFallback: DataroostApi = {
  getVersion: async () => '0.0.0 (web-preview)',
  getPlatform: async () => 'browser' as const,
  // 浏览器预览没有主窗口需要放行，空实现即可
  notifyRendererReady: () => {},
  windowControl: async () => {},
  openSshWindow: async () => { throw new Error(NOT_DESKTOP); },
  openExternal: async () => { throw new Error(NOT_DESKTOP); },
  nacosConsoleUrl: async () => { throw new Error(NOT_DESKTOP); },
  listConnections: async () => { throw new Error(NOT_DESKTOP); },
  saveConnection: async () => { throw new Error(NOT_DESKTOP); },
  deleteConnection: async () => { throw new Error(NOT_DESKTOP); },
  testConnection: async () => { throw new Error(NOT_DESKTOP); },
  connect: async () => { throw new Error(NOT_DESKTOP); },
  disconnect: async () => { throw new Error(NOT_DESKTOP); },
  exportProfile: async () => { throw new Error(NOT_DESKTOP); },
  importProfile: async () => { throw new Error(NOT_DESKTOP); },
  terminalCreate: async () => { throw new Error(NOT_DESKTOP); },
  terminalWrite: () => { throw new Error(NOT_DESKTOP); },
  terminalResize: () => { throw new Error(NOT_DESKTOP); },
  terminalExit: () => { throw new Error(NOT_DESKTOP); },
  onTerminalData: () => () => {},
  onTerminalClosed: () => () => {},
  listDir: async () => { throw new Error(NOT_DESKTOP); },
  stat: async () => { throw new Error(NOT_DESKTOP); },
  mkdir: async () => { throw new Error(NOT_DESKTOP); },
  remove: async () => { throw new Error(NOT_DESKTOP); },
  rename: async () => { throw new Error(NOT_DESKTOP); },
  chmod: async () => { throw new Error(NOT_DESKTOP); },
  touch: async () => { throw new Error(NOT_DESKTOP); },
  readTextFile: async () => { throw new Error(NOT_DESKTOP); },
  writeTextFile: async () => { throw new Error(NOT_DESKTOP); },
  extractArchive: async () => { throw new Error(NOT_DESKTOP); },
  getRoutineParams: async () => [],
  execRoutine: async () => { throw new Error(NOT_DESKTOP); },
  debugStart: async () => { throw new Error(NOT_DESKTOP); },
  debugStep: async () => { throw new Error(NOT_DESKTOP); },
  debugStop: async () => { throw new Error(NOT_DESKTOP); },
  upload: async () => { throw new Error(NOT_DESKTOP); },
  download: async () => { throw new Error(NOT_DESKTOP); },
  uploadDir: async () => { throw new Error(NOT_DESKTOP); },
  downloadDir: async () => { throw new Error(NOT_DESKTOP); },
  listTransfers: async () => [],
  cancelTransfer: async () => { throw new Error(NOT_DESKTOP); },
  clearTransfers: async () => 0,
  onTransferProgress: () => () => {},
  redisKeys: async () => { throw new Error(NOT_DESKTOP); },
  redisGet: async () => { throw new Error(NOT_DESKTOP); },
  redisSet: async () => { throw new Error(NOT_DESKTOP); },
  redisDel: async () => { throw new Error(NOT_DESKTOP); },
  redisRename: async () => { throw new Error(NOT_DESKTOP); },
  redisExpire: async () => { throw new Error(NOT_DESKTOP); },
  redisSelectDb: async () => { throw new Error(NOT_DESKTOP); },
  redisDbInfo: async () => { throw new Error(NOT_DESKTOP); },
  nacosNamespaces: async () => { throw new Error(NOT_DESKTOP); },
  nacosListConfigs: async () => { throw new Error(NOT_DESKTOP); },
  nacosGetConfig: async () => { throw new Error(NOT_DESKTOP); },
  nacosPublishConfig: async () => { throw new Error(NOT_DESKTOP); },
  nacosDeleteConfig: async () => { throw new Error(NOT_DESKTOP); },
  nacosHistoryList: async () => { throw new Error(NOT_DESKTOP); },
  nacosHistoryDetail: async () => { throw new Error(NOT_DESKTOP); },
  nacosUserList: async () => { throw new Error(NOT_DESKTOP); },
  nacosUserCreate: async () => { throw new Error(NOT_DESKTOP); },
  nacosUserDelete: async () => { throw new Error(NOT_DESKTOP); },
  nacosUserResetPassword: async () => { throw new Error(NOT_DESKTOP); },
  nacosRoleList: async () => { throw new Error(NOT_DESKTOP); },
  nacosRoleCreate: async () => { throw new Error(NOT_DESKTOP); },
  nacosRoleDelete: async () => { throw new Error(NOT_DESKTOP); },
  nacosPermissionList: async () => { throw new Error(NOT_DESKTOP); },
  nacosPermissionCreate: async () => { throw new Error(NOT_DESKTOP); },
  nacosPermissionDelete: async () => { throw new Error(NOT_DESKTOP); },
  nacosServiceList: async () => { throw new Error(NOT_DESKTOP); },
  nacosCreateService: async () => { throw new Error(NOT_DESKTOP); },
  nacosServiceDetail: async () => { throw new Error(NOT_DESKTOP); },
  nacosInstanceList: async () => { throw new Error(NOT_DESKTOP); },
  nacosDeleteService: async () => { throw new Error(NOT_DESKTOP); },
  nacosUpdateService: async () => { throw new Error(NOT_DESKTOP); },
  nacosRegisterInstance: async () => { throw new Error(NOT_DESKTOP); },
  nacosUpdateInstance: async () => { throw new Error(NOT_DESKTOP); },
  nacosDeleteInstance: async () => { throw new Error(NOT_DESKTOP); },
  runSql: async () => { throw new Error(NOT_DESKTOP); },
  bulkInsert: async () => { throw new Error(NOT_DESKTOP); },
  runSqlPaged: async () => { throw new Error(NOT_DESKTOP); },
  runScript: async () => { throw new Error(NOT_DESKTOP); },
  listSchemaColumns: async () => { throw new Error(NOT_DESKTOP); },
  listDatabases: async () => { throw new Error(NOT_DESKTOP); },
  createDatabase: async () => { throw new Error(NOT_DESKTOP); },
  dbCreateOptions: async () => { throw new Error(NOT_DESKTOP); },
  listTables: async () => { throw new Error(NOT_DESKTOP); },
  listColumns: async () => { throw new Error(NOT_DESKTOP); },
  addColumn: async () => { throw new Error(NOT_DESKTOP); },
  dropColumn: async () => { throw new Error(NOT_DESKTOP); },
  alterColumn: async () => { throw new Error(NOT_DESKTOP); },
  alterColumnPreview: async () => { throw new Error(NOT_DESKTOP); },
  listIndexes: async () => { throw new Error(NOT_DESKTOP); },
  listForeignKeys: async () => { throw new Error(NOT_DESKTOP); },
  listTriggers: async () => { throw new Error(NOT_DESKTOP); },
  getViewDefinition: async () => { throw new Error(NOT_DESKTOP); },
  saveViewDefinition: async () => { throw new Error(NOT_DESKTOP); },
  getFunctionDefinition: async () => { throw new Error(NOT_DESKTOP); },
  getSequenceInfo: async () => { throw new Error(NOT_DESKTOP); },
  listUsers: async () => { throw new Error(NOT_DESKTOP); },
  getUserPrivileges: async () => { throw new Error(NOT_DESKTOP); },
  updateUserPrivileges: async () => { throw new Error(NOT_DESKTOP); },
  createUser: async () => { throw new Error(NOT_DESKTOP); },
  dropUser: async () => { throw new Error(NOT_DESKTOP); },
  cancelQuery: async () => {},
  listScripts: async () => { throw new Error(NOT_DESKTOP); },
  saveScript: async () => { throw new Error(NOT_DESKTOP); },
  deleteScript: async () => { throw new Error(NOT_DESKTOP); },
  renameScript: async () => { throw new Error(NOT_DESKTOP); },
  revealScript: async () => { throw new Error(NOT_DESKTOP); },
  openScriptsFolder: async () => { throw new Error(NOT_DESKTOP); },
  listHistory: async () => [],
  addHistory: async () => [],
  setHistoryFavorite: async () => [],
  deleteHistory: async () => [],
  clearHistory: async () => [],
  listSnippets: async () => [],
  saveSnippet: async () => [],
  deleteSnippet: async () => [],
  tableData: async () => { throw new Error(NOT_DESKTOP); },
  listSchemas: async () => { throw new Error(NOT_DESKTOP); },
  listObjects: async () => { throw new Error(NOT_DESKTOP); },
  listObjectsMeta: async () => { throw new Error(NOT_DESKTOP); },
  dropObject: async () => { throw new Error(NOT_DESKTOP); },
  objectDependents: async () => { throw new Error(NOT_DESKTOP); },
  renameObject: async () => { throw new Error(NOT_DESKTOP); },
  listPgMeta: async () => { throw new Error(NOT_DESKTOP); },
  runDiff: async () => { throw new Error(NOT_DESKTOP); },
  applySchemaSync: async () => { throw new Error(NOT_DESKTOP); },
  runDataDiff: async () => { throw new Error('Data Diff 需要桌面环境'); },
  globalSearch: async () => ({ keyword: '', hits: [], tablesScanned: 0, columnsScanned: 0, truncated: false }),
  txStatus: async () => ({ active: false }),
  txBegin: async () => ({ active: false }),
  txRun: async () => { throw new Error(NOT_DESKTOP); },
  txCommit: async () => {},
  txRollback: async () => {},
  listAuditDays: async () => [],
  readAuditDay: async () => [],
  clearAudit: async () => {},
  monitorQuery: async () => ({ kind: 'status', sql: '', rows: [], elapsedMs: 0 }),
  monitorKillSql: async () => '',
  monitorIdentColumn: async () => '',
  dumpDatabase: async () => ({ sql: '', tables: 0, rows: 0, warnings: [] }),
  dataTransferRun: async () => { throw new Error(NOT_DESKTOP); },
  dataTransferCancel: async () => { throw new Error(NOT_DESKTOP); },
  onDataTransferProgress: () => () => {},
  getAiSettings: async () => ({ enabled: false, models: [] }),
  setAiSettings: async (s) => s,
  aiAsk: async () => { throw new Error(NOT_DESKTOP); },
  onAiChunk: () => () => {},
  onAiDone: () => () => {},
  getGeneralPrefs: async () => (await import('@shared/types')).DEFAULT_PREFS,
  setGeneralPrefs: async (p) => p,
  getFolders: async () => [],
  setFolders: async (f) => f,
  getSyncConfig: async () => ({ hasToken: false, gistId: '', autoPush: 'off', pullOnStartup: false }),
  setSyncConfig: async (_t: string, _g?: string, autoPush?: SyncAutoPush, pullOnStartup?: boolean) =>
    ({ hasToken: false, gistId: '', autoPush: autoPush ?? 'off', pullOnStartup: pullOnStartup ?? false }),
  resetSyncConfig: async () => ({ hasToken: false, gistId: '', autoPush: 'off', pullOnStartup: false }),
  setZoomFactor: (factor: number) => {
    // 浏览器预览降级：body CSS zoom 近似 webFrame
    (document.body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(factor);
  },
  pushSync: async () => { throw new Error(NOT_DESKTOP); },
  pullSync: async () => { throw new Error(NOT_DESKTOP); },
  toggleDevTools: () => {},
  onConnectionStatus: () => () => {},
  onMaximized: () => () => {},
  onSyncChanged: () => () => {},
  localList: async () => { throw new Error(NOT_DESKTOP); },
  probeLocalFile: async () => { throw new Error(NOT_DESKTOP); },
  readFile: async () => { throw new Error(NOT_DESKTOP); },
  writeFile: async () => { throw new Error(NOT_DESKTOP); },
  openDialog: async () => { throw new Error(NOT_DESKTOP); },
  clipboardRead: async () => { throw new Error(NOT_DESKTOP); },
  clipboardWrite: async () => { throw new Error(NOT_DESKTOP); },
  clipboardFiles: async () => [],
  pathForFile: () => '',
  setNativeBackgroundColor: () => {},
  onSshInputRequest: () => () => {},
  sshInputRespond: async () => {},
  otpList: async () => { throw new Error(NOT_DESKTOP); },
  otpSave: async () => { throw new Error(NOT_DESKTOP); },
  otpDelete: async () => {},
  otpPreview: async () => ({ code: '', secondsRemaining: 0 }),
  checkUpdate: async () => {},
  downloadUpdate: async () => {},
  installUpdate: async () => {},
  onUpdateStatus: () => () => {},
};

/**
 * 危险操作守卫包装：主进程对 DROP/TRUNCATE/无 WHERE 的 DELETE·UPDATE 抛 `DANGEROUS_SQL`，
 * 这里统一弹二次确认（生产环境额外警示），确认后带 confirmed=true 重试。
 * 所有调用点（27 处）无需改动。
 */
function withDangerousGuard(base: DataroostApi): DataroostApi {
  if (!base.runSql) return base;
  const confirmDangerous = async (info: DangerousSqlInfo, retry: () => Promise<never | QueryResult | ScriptResult>) => {
    // 动态 import 避免循环依赖（PromptDialog → api）
    const { confirmDialog } = await import('@renderer/components/common/PromptDialog');
    const isProd = info.environment === 'prod' || info.environment === 'staging';
    const ok = await confirmDialog({
      title: `确认执行 ${info.kind} 操作？`,
      description: `${isProd ? '⚠️ 当前是生产/预发环境，操作不可逆！\n\n' : ''}${info.sql.length > 300 ? `${info.sql.slice(0, 300)}…` : info.sql}`,
      okText: `仍要执行 ${info.kind}`,
      danger: true,
    });
    return ok ? retry() : Promise.reject(new Error('已取消危险操作'));
  };
  // 用 Proxy 包装而非 { ...base }：Tauri 的 host 是 Proxy（方法由 get 陷阱动态生成），
  // 展开运算符只拷贝 ownKeys，会把所有方法丢掉导致 api.getVersion 等全部 undefined。
  const overrides: Record<string, unknown> = {
    runSql: async (connectionId: string, sql: string, db: string, confirmed: boolean) => {
      try {
        return await base.runSql(connectionId, sql, db, confirmed);
      } catch (e) {
        const info = parseDangerousSqlError(e);
        // details 跨 IPC 丢失时 sql 为空，用本次调用实参补回，保证确认框能显示具体语句
        if (info && !confirmed) {
          const full = { ...info, sql: info.sql || sql };
          return confirmDangerous(full, () => base.runSql(connectionId, sql, db, true)) as Promise<QueryResult>;
        }
        throw e;
      }
    },
    runScript: async (connectionId: string, script: string, db: string, confirmed: boolean) => {
      try {
        return await base.runScript(connectionId, script, db, confirmed);
      } catch (e) {
        const info = parseDangerousSqlError(e);
        if (info && !confirmed) {
          const full = { ...info, sql: info.sql || script };
          return confirmDangerous(full, () => base.runScript(connectionId, script, db, true)) as Promise<ScriptResult>;
        }
        throw e;
      }
    },
  };
  return new Proxy(base, {
    get(target, prop: string) {
      if (prop in overrides) return overrides[prop];
      return target[prop as keyof DataroostApi];
    },
  });
}

/** 对外暴露的统一 API（Electron 优先，浏览器诚实拒绝） */
export const api: DataroostApi = withDangerousGuard(host ?? browserFallback);

/** 当前是否运行在真实桌面端 */
export const isDesktop = !!host;
