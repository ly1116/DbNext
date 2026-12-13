/**
 * 渲染进程可见的主进程 API 契约（经 contextBridge 暴露白名单）。
 * 定义于 shared 层，供 main/preload、renderer/api、renderer/vite-env 三方共同引用，
 * 避免 main 反向依赖 renderer 的分层污染。
 *
 * @since 0.2.3
 */

import type {
  AiMessage,
  AiSettings,
  ConnectionConfig,
  ConnectionFolder,
  ConnectionStatus,
  ConnectionSummary,
  DbColumn,
  DbColumnSpec,
  DbScript,
  DbColumnAlterSpec,
  DbCreateOptions,
  DbCreateSpec,
  DbForeignKey,
  DbIndex,
  DbObjectDef,
  DbObjectMeta,
  DbSequenceInfo,
  DbTrigger,
  DbUser,
  DbUserPrivilege,
  DbUserPrivEdit,
  DbUserSpec,
  DataTransferSpec,
  DataTransferProgress,
  FileNode,
  GeneralPrefs,
  OtpEntry,
  OtpEntryView,
  OtpPreview,
  QueryResult,
  QueryHistoryItem,
  SqlSnippet,
  RoutineParam,
  RoutineExecResult,
  RoutineDebugState,
  UpdateStatus,
  PagedSqlResult,
  ScriptResult,
  RedisEntry,
  SchemaDiffResult,
  DataDiffRequest,
  DataDiffResult,
  GlobalSearchResult,
  TxStatus,
  AuditEntry,
  MonitorResult,
  DumpRequest,
  DumpResult,
  SshInputRequest,
  SyncConfigView,
  SyncAutoPush,
  SyncResult,
  TransferProgress,
  TransferTask,
  NacosConfigDetail,
  NacosConfigPage,
  NacosConfigSpec,
  NacosHistoryDetail,
  NacosHistoryPage,
  NacosInstanceInfo,
  NacosInstanceSpec,
  NacosNamespace,
  NacosPermissionPage,
  NacosRolePage,
  NacosServiceDetail,
  NacosServicePage,
  NacosUserPage,
} from '@shared/types';

/** 渲染进程可见的主进程 API（经 contextBridge 暴露） */
export interface DataroostApi {
  /** 应用版本 */
  getVersion(): Promise<string>;
  /** 当前操作系统平台（darwin / win32 / linux，浏览器返回 'browser'） */
  getPlatform(): Promise<string>;
  /** 真实窗口控制：最小化 / 最大化-还原 / 关闭（自绘标题栏用） */
  windowControl(action: 'minimize' | 'maximize' | 'close'): Promise<void>;
  /** 新开一个独立 OS 窗口承载指定 SSH 连接的终端会话 */
  openSshWindow(connectionId: string): Promise<void>;
  /** 用系统默认浏览器打开外部 http(s) 链接 */
  openExternal(url: string): Promise<void>;
  /** Nacos 官方控制台外链（尽力携带登录 token） */
  nacosConsoleUrl(connectionId: string): Promise<string>;
  /** 连接列表（脱敏摘要，含运行时状态） */
  listConnections(): Promise<ConnectionSummary[]>;
  /** 保存连接（返回脱敏摘要） */
  saveConnection(cfg: ConnectionConfig): Promise<ConnectionSummary>;
  /** 删除连接 */
  deleteConnection(id: string): Promise<void>;
  /** 真实连通性测试 */
  testConnection(cfg: ConnectionConfig): Promise<{ ok: boolean; message: string; latencyMs?: number }>;
  /** 建立真实连接 */
  connect(id: string): Promise<ConnectionSummary>;
  /** 断开连接 */
  disconnect(id: string): Promise<void>;
  /** 导出连接配置 profile（JSON 文本） */
  exportProfile(ids?: string[]): Promise<string>;
  /** 导入连接配置 profile */
  importProfile(json: string): Promise<ConnectionSummary[]>;

  /** 创建终端会话（真实 ssh2 shell；sessionKey 区分同一连接的多个终端实例，防 StrictMode 双挂载孤儿会话） */
  terminalCreate(connectionId: string, opts?: { cols?: number; rows?: number; term?: string }, sessionKey?: string): Promise<boolean>;
  /** 写入终端输入 */
  terminalWrite(connectionId: string, data: string, sessionKey?: string): void;
  /** 改变终端尺寸 */
  terminalResize(connectionId: string, dims: { cols: number; rows: number }, sessionKey?: string): void;
  /** 退出终端会话 */
  terminalExit(connectionId: string, sessionKey?: string): void;
  /** 订阅终端输出（connectionId, sessionKey, data） */
  onTerminalData(cb: (connectionId: string, sessionKey: string, data: string) => void): () => void;
  /** 订阅「远端 shell 已退出」事件（connectionId, sessionKey） */
  onTerminalClosed(cb: (connectionId: string, sessionKey: string) => void): () => void;

  /** SFTP 列目录 */
  listDir(connectionId: string, path: string): Promise<FileNode[]>;
  /** SFTP stat */
  stat(connectionId: string, path: string): Promise<FileNode>;
  /** SFTP 建目录 */
  mkdir(connectionId: string, path: string): Promise<void>;
  /** SFTP 删除 */
  remove(connectionId: string, path: string, recursive?: boolean): Promise<void>;
  /** SFTP 重命名 */
  rename(connectionId: string, oldPath: string, newPath: string): Promise<void>;
  /** SFTP 修改权限（chmod，3~4 位八进制字符串如 '644'/'0755'） */
  chmod(connectionId: string, path: string, modeOctal: string): Promise<void>;
  /** SFTP 新建空文件（等价 touch） */
  touch(connectionId: string, path: string): Promise<void>;
  /** 读取远端文本文件（内置编辑器用）；超过 4MB 会抛错 */
  readTextFile(connectionId: string, path: string): Promise<{ content: string; size: number }>;
  /** 写回远端文本文件（临时文件 + 原子 rename，保留原权限） */
  writeTextFile(connectionId: string, path: string, content: string): Promise<void>;
  /** 远端解压：在 SSH 主机上就地解压 tar.gz/zip 等压缩包（走 exec）；targetDir 省略则解压到压缩包所在目录 */
  extractArchive(connectionId: string, remotePath: string, targetDir?: string): Promise<{ stdout: string; stderr: string; code: number | null }>;

  /** 过程/函数参数元数据（执行器据此生成调用与绑定变量；非 Oracle 返回空数组） */
  getRoutineParams(connectionId: string, schema: string, name: string, db?: string): Promise<RoutineParam[]>;
  /** 执行存储过程/函数：IN 传值、OUT/INOUT 回填、收集过程内 DBMS_OUTPUT */
  execRoutine(req: { connectionId: string; schema: string; name: string; args: Record<string, string>; autoCommit?: boolean }): Promise<RoutineExecResult>;
  /** 启动 DBMS_DEBUG 调试，返回会话 id 与初始状态（过程需以 DEBUG 权限编译） */
  debugStart(connectionId: string, schema: string, name: string, args: Record<string, string>): Promise<{ debugId: string; state: RoutineDebugState }>;
  /** 推进调试：step=单步，continue=运行到下一断点；返回当前行与作用域内变量值 */
  debugStep(debugId: string, action: 'step' | 'continue'): Promise<RoutineDebugState>;
  /** 结束调试并释放独占连接 */
  debugStop(debugId: string): Promise<void>;

  /** 上传文件 */
  upload(connectionId: string, localPath: string, remotePath: string): Promise<{ id: string; total: number }>;
  /** 下载文件 */
  download(connectionId: string, remotePath: string, localPath: string): Promise<{ id: string; total: number }>;
  /** 递归上传目录（自动逐级创建远端目录） */
  uploadDir(connectionId: string, localPath: string, remotePath: string): Promise<{ id: string; total: number }>;
  /** 递归下载目录 */
  downloadDir(connectionId: string, remotePath: string, localPath: string): Promise<{ id: string; total: number }>;
  /** 传输任务快照 */
  listTransfers(): Promise<TransferTask[]>;
  /** 取消进行中的传输任务 */
  cancelTransfer(id: string): Promise<void>;
  /** 清除已完成/失败/取消的任务记录，返回清除数量 */
  clearTransfers(): Promise<number>;
  /** 订阅传输进度 */
  onTransferProgress(cb: (p: TransferProgress) => void): () => void;

  /** Redis key 列表（含类型/TTL） */
  redisKeys(connectionId: string, pattern: string): Promise<RedisEntry[]>;
  /** Redis 取值（format='java' 表示已反序列化，raw 为原始 HEX 预览） */
  redisGet(connectionId: string, key: string): Promise<{ type: string; value: string; format?: string; raw?: string }>;
  /** Redis 按类型写回值（值编辑） */
  redisSet(connectionId: string, key: string, type: string, value: string): Promise<void>;
  /** Redis 删除 key */
  redisDel(connectionId: string, key: string): Promise<void>;
  /** Redis 重命名 key */
  redisRename(connectionId: string, key: string, newKey: string): Promise<void>;
  /** Redis 设置 TTL（秒；<0 = 永久） */
  redisExpire(connectionId: string, key: string, ttl: number): Promise<void>;
  /** Redis 切换数据库 */
  redisSelectDb(connectionId: string, dbIndex: number): Promise<void>;
  /** Redis 获取各 db 的 key 数量统计 */
  redisDbInfo(connectionId: string): Promise<Record<number, number>>;

  /** Nacos 命名空间列表（含各空间配置数） */
  nacosNamespaces(connectionId: string): Promise<NacosNamespace[]>;
  /** Nacos 配置模糊搜索（dataId/group/appName 可空 = 全部；tenant=命名空间 ID，public 传空串） */
  nacosListConfigs(connectionId: string, tenant: string, opts?: { dataId?: string; group?: string; appName?: string; pageNo?: number; pageSize?: number }): Promise<NacosConfigPage>;
  /** 读取 Nacos 配置内容 */
  nacosGetConfig(connectionId: string, tenant: string, dataId: string, group: string): Promise<NacosConfigDetail>;
  /** 发布 Nacos 配置（存在则更新） */
  nacosPublishConfig(connectionId: string, spec: NacosConfigSpec): Promise<void>;
  /** 删除 Nacos 配置 */
  nacosDeleteConfig(connectionId: string, tenant: string, dataId: string, group: string): Promise<void>;
  /** Nacos 配置历史列表（按 dataId+group 精确查询，分页） */
  nacosHistoryList(connectionId: string, tenant: string, dataId: string, group: string, opts?: { pageNo?: number; pageSize?: number }): Promise<NacosHistoryPage>;
  /** Nacos 配置历史单版本详情（含当次变更完整内容） */
  nacosHistoryDetail(connectionId: string, tenant: string, dataId: string, group: string, nid: string): Promise<NacosHistoryDetail>;
  /** 访问控制：用户列表（username 模糊过滤 + 分页） */
  nacosUserList(connectionId: string, opts?: { username?: string; pageNo?: number; pageSize?: number }): Promise<NacosUserPage>;
  /** 访问控制：新建用户 */
  nacosUserCreate(connectionId: string, username: string, password: string): Promise<void>;
  /** 访问控制：删除用户 */
  nacosUserDelete(connectionId: string, username: string): Promise<void>;
  /** 访问控制：重置用户密码 */
  nacosUserResetPassword(connectionId: string, username: string, newPassword: string): Promise<void>;
  /** 访问控制：角色绑定列表（可按 username 过滤） */
  nacosRoleList(connectionId: string, opts?: { username?: string; pageNo?: number; pageSize?: number }): Promise<NacosRolePage>;
  /** 访问控制：绑定角色到用户（角色不存在时服务端自动创建） */
  nacosRoleCreate(connectionId: string, role: string, username: string): Promise<void>;
  /** 访问控制：解绑角色（username 省略 = 按角色删除全部绑定） */
  nacosRoleDelete(connectionId: string, role: string, username?: string): Promise<void>;
  /** 访问控制：权限列表（可按 role 过滤） */
  nacosPermissionList(connectionId: string, opts?: { role?: string; pageNo?: number; pageSize?: number }): Promise<NacosPermissionPage>;
  /** 访问控制：新增权限（角色对资源授权） */
  nacosPermissionCreate(connectionId: string, role: string, resource: string, action: string): Promise<void>;
  /** 访问控制：删除权限 */
  nacosPermissionDelete(connectionId: string, role: string, resource: string, action: string): Promise<void>;
  /** Nacos 服务列表（服务发现，带集群/实例/健康统计；opts 可传分组/服务名过滤 + 分页） */
  nacosServiceList(connectionId: string, tenant: string, opts?: { group?: string; serviceName?: string; pageNo?: number; pageSize?: number }): Promise<NacosServicePage>;
  /** 新建 Nacos 服务（注册一个空服务） */
  nacosCreateService(connectionId: string, tenant: string, spec: { name: string; group: string; protectThreshold?: number; metadata?: Record<string, string> }): Promise<void>;
  /** Nacos 服务详情（保护阈值 + 集群列表） */
  nacosServiceDetail(connectionId: string, tenant: string, serviceName: string, group: string): Promise<NacosServiceDetail>;
  /** Nacos 服务实例列表 */
  nacosInstanceList(connectionId: string, tenant: string, serviceName: string, group: string): Promise<NacosInstanceInfo[]>;
  /** Nacos 服务写操作：删除 / 更新配置 */
  nacosDeleteService(connectionId: string, tenant: string, serviceName: string, group: string): Promise<void>;
  nacosUpdateService(connectionId: string, tenant: string, spec: { name: string; group: string; protectThreshold?: number; metadata?: Record<string, string> }): Promise<void>;
  /** Nacos 实例写操作：注册 / 更新 / 注销 */
  nacosRegisterInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void>;
  nacosUpdateInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void>;
  nacosDeleteInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void>;

  /** 执行 SQL（真实驱动） */
  /** confirmed：危险操作（DROP/TRUNCATE/无 WHERE DELETE·UPDATE）经渲染层二次确认后传 true 重试 */
  runSql(connectionId: string, sql: string, db?: string, confirmed?: boolean): Promise<QueryResult>;
  /** SQL 分页执行（自动 COUNT 总数 + LIMIT/OFFSET 取当页） */
  runSqlPaged(connectionId: string, sql: string, offset: number, limit: number, db?: string): Promise<PagedSqlResult>;
  /** SQL 脚本执行（多语句顺序跑，遇错停止，逐条返回状态） */
  runScript(connectionId: string, script: string, db?: string, confirmed?: boolean): Promise<ScriptResult>;
  /** 参数化批量 INSERT（返回实际插入行数） */
  bulkInsert(connectionId: string, table: string, cols: DbColumn[], rows: Record<string, unknown>[], db?: string): Promise<number>;
  /** 拉取当前库/模式下所有表的列清单（SQL 编辑器智能提示数据源） */
  listSchemaColumns(connectionId: string, db?: string): Promise<Record<string, string[]>>;
  /** 列出数据库 */
  listDatabases(connectionId: string): Promise<string[]>;
  /** 新建数据库（方言化表单：MySQL=字符集/排序规则；PG=属主/编码/排序规则/模板/表空间/连接数上限） */
  createDatabase(connectionId: string, spec: DbCreateSpec): Promise<void>;
  /** 建库对话框下拉数据源（字符集/排序规则 or PG 角色/表空间/模板库/编码/排序规则清单） */
  dbCreateOptions(connectionId: string): Promise<DbCreateOptions>;
  /** 列出表（可指定 database/schema） */
  listTables(connectionId: string, database?: string, pgDb?: string): Promise<string[]>;
  /** 列出表字段（真实 information_schema 内省；PG：schema=模式、db=库名可跨库） */
  listColumns(connectionId: string, schema: string, table: string, db?: string): Promise<DbColumn[]>;
  /** 新增表字段（属性页「新增字段」→ ALTER TABLE ADD COLUMN；PG：schema=模式、db=库名可跨库） */
  addColumn(connectionId: string, schema: string | undefined, table: string, col: DbColumnSpec, db?: string): Promise<void>;
  /** 删除表字段（ALTER TABLE DROP COLUMN） */
  dropColumn(connectionId: string, schema: string | undefined, table: string, column: string, db?: string): Promise<void>;
  /** 修改表字段（属性页双击编辑 → 仅提交变化的字段：name/fullType/nullable/defaultValue/comment） */
  alterColumn(connectionId: string, schema: string | undefined, table: string, column: string, spec: DbColumnAlterSpec, db?: string): Promise<void>;
  /** 预览修改字段的 SQL（结构页预操作：只生成语句不执行） */
  alterColumnPreview(connectionId: string, schema: string | undefined, table: string, column: string, spec: DbColumnAlterSpec, db?: string): Promise<string[]>;
  /** 列出表索引（表设计器「索引」子页） */
  listIndexes(connectionId: string, schema: string, table: string, db?: string): Promise<DbIndex[]>;
  /** 列出表外键（表设计器「外键」子页） */
  listForeignKeys(connectionId: string, schema: string, table: string, db?: string): Promise<DbForeignKey[]>;
  /** 列出表触发器（表设计器「触发器」子页） */
  listTriggers(connectionId: string, schema: string, table: string, db?: string): Promise<DbTrigger[]>;
  /** 获取视图/物化视图定义（视图/函数浏览器） */
  getViewDefinition(connectionId: string, kind: 'view' | 'mview', schema: string, name: string, db?: string): Promise<DbObjectDef>;
  /** 获取函数/存储过程定义（视图/函数浏览器） */
  getFunctionDefinition(connectionId: string, schema: string, name: string, db?: string): Promise<DbObjectDef>;
  /** 获取序列信息（序列浏览器） */
  getSequenceInfo(connectionId: string, schema: string, name: string, db?: string): Promise<DbSequenceInfo>;
  /** 列出用户/角色（用户与权限管理：PG 角色 / MySQL 用户 / Oracle 用户） */
  listUsers(connectionId: string): Promise<DbUser[]>;
  /** 获取用户权限/授权（用户与权限管理） */
  getUserPrivileges(connectionId: string, name: string, host?: string): Promise<DbUserPrivilege[]>;
  /** 修改用户权限（用户与权限管理：属性/成员角色/系统权限差量） */
  updateUserPrivileges(connectionId: string, name: string, host: string | undefined, edit: DbUserPrivEdit): Promise<void>;
  /** 新建用户（用户与权限管理） */
  createUser(connectionId: string, spec: DbUserSpec): Promise<void>;
  /** 删除用户（用户与权限管理） */
  dropUser(connectionId: string, name: string, host?: string): Promise<void>;
  /** 取消某连接当前正在执行的查询（超时 / 手动停止；best-effort，底层驱动级取消） */
  cancelQuery(connectionId: string, db?: string): Promise<void>;

  /** 列出某连接的 SQL 脚本（.sql 文件） */
  listScripts(connId: string): Promise<DbScript[]>;
  /** 新增 / 覆盖保存脚本（同名覆盖内容），返回保存后的元数据 */
  saveScript(connId: string, name: string, sql: string): Promise<DbScript>;
  /** 删除脚本（按名） */
  deleteScript(connId: string, name: string): Promise<void>;
  /** 重命名脚本（旧名内容搬到新名文件，删除旧文件） */
  renameScript(connId: string, oldName: string, newName: string): Promise<DbScript>;
  /** 在系统文件管理器中定位并选中脚本文件（文件不存在时打开所在目录） */
  revealScript(connId: string, name: string): Promise<void>;
  /** 在系统文件管理器中打开脚本目录（connId 缺省打开脚本根目录） */
  openScriptsFolder(connId?: string): Promise<void>;
  /** SQL 查询历史（落盘、收藏） */
  listHistory(connId: string): Promise<QueryHistoryItem[]>;
  addHistory(connId: string, sql: string, opts?: { elapsedMs?: number; ok?: boolean }): Promise<QueryHistoryItem[]>;
  setHistoryFavorite(connId: string, id: string, favorite: boolean): Promise<QueryHistoryItem[]>;
  deleteHistory(connId: string, id: string): Promise<QueryHistoryItem[]>;
  clearHistory(connId: string): Promise<QueryHistoryItem[]>;
  /** SQL 片段库 */
  listSnippets(): Promise<SqlSnippet[]>;
  saveSnippet(input: Omit<SqlSnippet, 'id' | 'at'> & { id?: string }): Promise<SqlSnippet[]>;
  deleteSnippet(id: string): Promise<SqlSnippet[]>;
  /** 预览表数据（PG：schema=模式、db=库名可跨库） */
  tableData(connectionId: string, schema: string | undefined, table: string, limit?: number, db?: string, offset?: number, filter?: { where?: string; orderBy?: string }): Promise<QueryResult>;
  /** 列出库内模式（PG 专有层级：库 → 模式；MySQL 返回空数组；db 指定跨库目标） */
  listSchemas(connectionId: string, db?: string): Promise<string[]>;
  /** 按模式 + 类型列出对象（table/view/mview/sequence/function；db 指定跨库目标） */
  listObjects(connectionId: string, kind: 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure', schema: string, db?: string): Promise<string[]>;
  /** 按模式 + 类型列出对象并附注释（表/视图清单页；db 指定跨库目标） */
  listObjectsMeta(connectionId: string, kind: 'table' | 'view' | 'mview', schema: string, db?: string): Promise<DbObjectMeta[]>;
  /** 删除对象（表/视图/物化视图/序列/函数）；cascade=true 时连带删除依赖对象 */
  dropObject(connectionId: string, kind: 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure', schema: string, name: string, db?: string, cascade?: boolean): Promise<void>;
  /** 查询删除对象会连带影响的依赖对象（用于确认框提示） */
  objectDependents(connectionId: string, kind: 'table' | 'view' | 'mview' | 'sequence' | 'function' | 'procedure', schema: string, name: string, db?: string): Promise<string[]>;
  /** 保存视图定义（PG 事务性 DROP+CREATE 以支持改列名；其余方言直接 OR REPLACE） */
  saveViewDefinition(connectionId: string, kind: 'view' | 'mview', schema: string, name: string, ddl: string, db?: string): Promise<void>;
  /** 重命名对象（表/视图/物化视图/序列；MySQL 用 RENAME TABLE，PG 用 ALTER … RENAME TO） */
  renameObject(connectionId: string, kind: 'table' | 'view' | 'mview' | 'sequence', schema: string, name: string, newName: string, db?: string): Promise<void>;
  /** PG 库节点元数据分类（事件触发器/扩展/存储/角色/系统信息） */
  listPgMeta(connectionId: string, kind: 'event_trigger' | 'extension' | 'tablespace' | 'role' | 'sysinfo', db?: string): Promise<string[]>;

  /** 结构对比（可分别为两侧指定目标：PG=库+模式，MySQL=库；不传=连接默认） */
  runDiff(leftId: string, rightId: string, leftOpts?: { database?: string; schema?: string }, rightOpts?: { database?: string; schema?: string }): Promise<SchemaDiffResult>;
  /** 结构同步：按预览确认的 DDL 应用到目标库 */
  applySchemaSync(connectionId: string, statements: string[], database?: string): Promise<{ executed: number; total: number; error?: string }>;
  /** 表数据对比：按主键比对两侧行差异，返回差异清单与同步 SQL */
  runDataDiff(req: DataDiffRequest): Promise<DataDiffResult>;
  /** 全局跨表按值搜索 */
  globalSearch(opts: { connId: string; keyword: string; schema?: string; db?: string; maxTables?: number; perColumnLimit?: number }): Promise<GlobalSearchResult>;
  /** 手动事务控制 */
  txStatus(connId: string): Promise<TxStatus>;
  txBegin(connId: string, db?: string): Promise<TxStatus>;
  txRun(connId: string, sql: string): Promise<QueryResult>;
  txCommit(connId: string): Promise<void>;
  txRollback(connId: string): Promise<void>;
  /** 审计日志（写操作按天落盘） */
  listAuditDays(): Promise<string[]>;
  readAuditDay(day: string): Promise<AuditEntry[]>;
  clearAudit(day?: string): Promise<void>;
  /** 服务器监控：进程/锁/状态 */
  monitorQuery(connId: string, kind: 'process' | 'lock' | 'status'): Promise<MonitorResult>;
  monitorKillSql(connId: string, ident: string): Promise<string>;
  monitorIdentColumn(connId: string): Promise<string>;
  /** 整库 SQL 转储 */
  dumpDatabase(req: DumpRequest): Promise<DumpResult>;

  /** 数据传输：执行一次跨库表传输（进度经 onDataTransferProgress 推送；taskId 由主进程生成并回填事件） */
  dataTransferRun(spec: DataTransferSpec, taskIdHint?: string): Promise<{ tables: number; rows: number; errors: string[] }>;
  /** 请求取消一次进行中的数据传输 */
  dataTransferCancel(taskId: string): Promise<void>;
  /** 订阅数据传输进度（当前表/行数/日志行） */
  onDataTransferProgress(cb: (p: DataTransferProgress) => void): () => void;

  /** 读取 AI 设置（含模型列表） */
  getAiSettings(): Promise<AiSettings>;
  /** 保存 AI 设置（每条模型 apiKey 落盘前加密） */
  setAiSettings(s: AiSettings): Promise<AiSettings>;
  /** AI 流式对话；modelId 可选，不传则用默认模型。
   *  conn 传入当前连接上下文：SSH 连接可执行命令；数据库连接（mysql/postgres/oracle）可执行只读 SQL 查真实数据（db = 当前选中的库，AI 查询固定在该库）。返回完整文本 */
  aiAsk(history: AiMessage[], context?: string[], modelId?: string, conn?: { id: string; label: string; kind?: string; db?: string }): Promise<string>;
  /** 订阅 AI 增量 */
  onAiChunk(cb: (delta: string) => void): () => void;
  /** 订阅 AI 完成 */
  onAiDone(cb: () => void): () => void;

  /** 读取通用偏好（设置表单即时生效） */
  getGeneralPrefs(): Promise<GeneralPrefs>;
  /** 保存通用偏好 */
  setGeneralPrefs(p: GeneralPrefs): Promise<GeneralPrefs>;
  /** 读取连接树自定义文件夹 */
  getFolders(): Promise<ConnectionFolder[]>;
  /** 保存连接树自定义文件夹（全量覆盖） */
  setFolders(folders: ConnectionFolder[]): Promise<ConnectionFolder[]>;

  /** 读取云同步配置视图（敏感字段不回传） */
  getSyncConfig(): Promise<SyncConfigView>;
  /** 保存云同步配置（token/gistId 空串表示沿用已存值；autoPush/pullOnStartup 总是覆盖） */
  setSyncConfig(token: string, gistId?: string, autoPush?: SyncAutoPush, pullOnStartup?: boolean): Promise<SyncConfigView>;
  resetSyncConfig(): Promise<SyncConfigView>;
  /** 设置界面整体缩放（webFrame，1 = 100%） */
  setZoomFactor(factor: number): void;
  /** 推送本地到 Gitee 分片段 gist（可选覆盖 token） */
  pushSync(token?: string): Promise<SyncResult>;
  /** 从 Gitee 分片段 gist 拉取并合并到本地 */
  pullSync(token?: string): Promise<SyncResult>;

  /** 切换开发者工具 */
  toggleDevTools(): void;
  /** 订阅连接状态变化（id, status） */
  onConnectionStatus(cb: (id: string, status: ConnectionStatus) => void): () => void;
  /** 订阅窗口最大化状态变化（同步标题栏最大化/还原图标） */
  onMaximized(cb: (maximized: boolean) => void): () => void;
  /** 订阅自动同步完成事件（启动拉取 / 定时上传 / 改动即传后广播） */
  onSyncChanged(cb: (result: SyncResult) => void): () => void;

  /** 列出本地目录（真实 node:fs，用于 SFTP 本地栏 / 选择本地路径） */
  localList(dir: string): Promise<{ name: string; path: string; isDir: boolean; size: number; modifiedAt: string }[]>;
  /** 探测本地文件是否可真正读出字节（上传前拦截占位文件） */
  probeLocalFile(path: string): Promise<{ ok: boolean; isDir: boolean; size: number; error: string }>;
  /** 读取本地文本文件（云同步导入） */
  readFile(path: string): Promise<string>;
  /** 写入本地文本文件（云同步导出） */
  writeFile(path: string, content: string): Promise<void>;
  /** 系统文件选择对话框：kind=file|folder|save，返回选中路径或 null */
  openDialog(opts: { kind: 'file' | 'folder' | 'save'; title?: string; defaultPath?: string }): Promise<string | null>;
  /** 读取系统剪贴板文本（终端 Ctrl+V / 右键粘贴） */
  clipboardRead(): Promise<string>;
  /** 写入系统剪贴板文本（终端 Ctrl+C / 右键复制） */
  clipboardWrite(text: string): Promise<void>;
  /** 读取系统剪贴板中「复制的文件/文件夹」对应的本地绝对路径（SFTP 粘贴上传用） */
  clipboardFiles(): Promise<string[]>;
  /** 解析拖入 File 的本地绝对路径（Electron webUtils；浏览器预览返回空串） */
  pathForFile(file: File): string;
  /** 设置原生窗口背景色（frameless 窗口在 HTML 加载前的底色，跟随主题；浏览器预览为 no-op） */
  setNativeBackgroundColor(color: string): void;

  /** 订阅 SSH 二次验证请求（keyboard-interactive / TOTP），收到后弹窗收集答案 */
  onSshInputRequest(cb: (req: SshInputRequest) => void): () => void;
  /** 回传二次验证答案（answers 为 null 表示取消 / 超时） */
  sshInputRespond(requestId: string, answers: string[] | null): Promise<void>;

  /** 列出 OTP 动态码条目（脱敏视图，不含 secret） */
  otpList(): Promise<OtpEntryView[]>;
  /** 保存 OTP 条目（编辑时 secret 留空 = 沿用已存密钥），返回脱敏列表 */
  otpSave(entry: Partial<OtpEntry>): Promise<OtpEntryView[]>;
  /** 删除 OTP 条目 */
  otpDelete(id: string): Promise<void>;
  /** 预览当前验证码（传 entryId 用已存密钥；或直接传 secret 校验） */
  otpPreview(target: { entryId?: string; secret?: string; algorithm?: OtpEntry['algorithm']; digits?: number; period?: number }): Promise<OtpPreview>;

  /**
   * 通知主进程「React 首屏已挂载完成」，主窗口据此显示。
   * 启动期间主窗口保持隐藏，只显示透明启动页；渲染层挂载后由本信号放行。
   */
  notifyRendererReady(): void;

  /** 手动检查更新（自动更新） */
  checkUpdate(): Promise<void>;
  /** 下载更新包（自动更新） */
  downloadUpdate(): Promise<void>;
  /** 重启并安装更新（自动更新） */
  installUpdate(): Promise<void>;
  /** 订阅更新状态（主进程推送；详情见 shared/types UpdateStatus） */
  onUpdateStatus(cb: (status: UpdateStatus) => void): () => void;
}
