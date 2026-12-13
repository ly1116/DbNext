/**
 * IPC 通道常量（单一来源）。
 *
 * 主进程与渲染进程通过 `contextBridge` 暴露的方法名一一对应，
 * 这里集中声明，避免拼写漂移。
 *
 * 命名约定：`领域:动作`
 *
 * 真实实现要点：
 * - 凡涉及「连接某台真实服务器」的动作，均带 `connectionId`，
 *   主进程从客户端管理器取已建立的真实连接（ssh2 / mysql2 / pg / ioredis）。
 * - 流式/进度类（终端输出、传输进度、AI 增量）通过主进程 `sender.send` 推送，
 *   渲染端用 `onXxx` 订阅，断开时移除监听。
 *
 * @since 0.1.0
 */
export const IPC = {
  /** 连接管理 */
  CONNECTION_LIST: 'connection:list',
  CONNECTION_SAVE: 'connection:save',
  CONNECTION_DELETE: 'connection:delete',
  CONNECTION_TEST: 'connection:test',
  /** 建立/断开真实连接（主进程维护客户端生命周期） */
  CONNECTION_CONNECT: 'connection:connect',
  CONNECTION_DISCONNECT: 'connection:disconnect',
  /** 连接配置导出/导入（云同步的本地载体） */
  CONNECTION_EXPORT: 'connection:export',
  CONNECTION_IMPORT: 'connection:import',

  /** SSH 终端（真实 ssh2 shell 流） */
  TERMINAL_CREATE: 'terminal:create',
  TERMINAL_WRITE: 'terminal:write',
  TERMINAL_RESIZE: 'terminal:resize',
  TERMINAL_EXIT: 'terminal:exit',
  /** 主进程 -> 渲染端：终端增量输出 */
  TERMINAL_DATA: 'terminal:data',
  /** 主进程 -> 渲染端：远端 shell 已退出（空闲超时 / TMOUT、主动 exit、服务端踢人等），供渲染端自动重连或提示 */
  TERMINAL_CLOSED: 'terminal:closed',

  /** SFTP 文件树（真实 ssh2 sftp 子系统） */
  SFTP_LIST: 'sftp:list',
  SFTP_STAT: 'sftp:stat',
  SFTP_MKDIR: 'sftp:mkdir',
  SFTP_REMOVE: 'sftp:remove',
  SFTP_RENAME: 'sftp:rename',
  /** 修改文件/目录权限（chmod） */
  SFTP_CHMOD: 'sftp:chmod',
  /** 新建空文件（touch） */
  SFTP_TOUCH: 'sftp:touch',
  /** 读取远端文本文件（内置编辑器） */
  SFTP_READ_TEXT: 'sftp:readText',
  /** 写回远端文本文件（内置编辑器，临时文件 + 原子 rename） */
  SFTP_WRITE_TEXT: 'sftp:writeText',
  /** 远端解压：在 SSH 主机上就地解压 tar.gz/zip 等压缩包（走 exec） */
  SFTP_EXTRACT: 'sftp:extract',

  /** 传输队列（真实 sftp 上传/下载，带进度推送） */
  TRANSFER_UPLOAD: 'transfer:upload',
  TRANSFER_DOWNLOAD: 'transfer:download',
  /** 递归目录上传/下载（自动创建远端/本地目录） */
  TRANSFER_UPLOAD_DIR: 'transfer:uploadDir',
  TRANSFER_DOWNLOAD_DIR: 'transfer:downloadDir',
  TRANSFER_LIST: 'transfer:list',
  /** 取消进行中的传输任务（abort 该任务的 sftp 通道） */
  TRANSFER_CANCEL: 'transfer:cancel',
  /** 清除已完成/失败/取消的任务记录 */
  TRANSFER_CLEAR: 'transfer:clear',
  /** 主进程 -> 渲染端：传输进度 */
  TRANSFER_PROGRESS: 'transfer:progress',

  /** Redis（真实 ioredis） */
  REDIS_KEYS: 'redis:keys',
  REDIS_GET: 'redis:get',
  /** 按类型写回值（值编辑） */
  REDIS_SET: 'redis:set',
  /** 删除 key */
  REDIS_DEL: 'redis:del',
  /** 重命名 key */
  REDIS_RENAME: 'redis:rename',
  /** 设置 TTL（秒，<0 表示永久） */
  REDIS_EXPIRE: 'redis:expire',
  /** Redis 切换数据库 */
  REDIS_SELECT_DB: 'redis:selectDb',
  /** Redis 获取各 db 的 key 数量统计 */
  REDIS_DB_INFO: 'redis:dbInfo',

  /** Nacos（注册与配置中心，Open API v1：登录缓存 + 命名空间 + 配置 CRUD） */
  NACOS_NAMESPACES: 'nacos:namespaces',
  /** 配置列表（模糊搜索 dataId/group + 分页） */
  NACOS_CONFIGS: 'nacos:configs',
  /** 读取配置内容 */
  NACOS_CONFIG_GET: 'nacos:configGet',
  /** 发布配置（新建或更新） */
  NACOS_CONFIG_PUBLISH: 'nacos:configPublish',
  /** 删除配置 */
  NACOS_CONFIG_DELETE: 'nacos:configDelete',
  /** 配置历史列表（按 dataId+group 精确查询，分页） */
  NACOS_HISTORY: 'nacos:history',
  /** 配置历史单版本详情（含当次变更内容） */
  NACOS_HISTORY_DETAIL: 'nacos:historyDetail',
  /** 访问控制：用户列表（username 模糊过滤 + 分页） */
  NACOS_USER_LIST: 'nacos:userList',
  /** 访问控制：新建用户（用户名 + 密码） */
  NACOS_USER_CREATE: 'nacos:userCreate',
  /** 访问控制：删除用户 */
  NACOS_USER_DELETE: 'nacos:userDelete',
  /** 访问控制：重置用户密码 */
  NACOS_USER_PASSWORD: 'nacos:userPassword',
  /** 访问控制：角色绑定列表（可按 username 过滤） */
  NACOS_ROLE_LIST: 'nacos:roleList',
  /** 访问控制：绑定角色到用户 */
  NACOS_ROLE_CREATE: 'nacos:roleCreate',
  /** 访问控制：解绑角色 */
  NACOS_ROLE_DELETE: 'nacos:roleDelete',
  /** 访问控制：权限列表（可按 role 过滤） */
  NACOS_PERM_LIST: 'nacos:permList',
  /** 访问控制：新增权限（角色对资源授权） */
  NACOS_PERM_CREATE: 'nacos:permCreate',
  /** 访问控制：删除权限 */
  NACOS_PERM_DELETE: 'nacos:permDelete',
  /** 服务列表（服务发现：catalog 目录，带集群/实例/健康统计） */
  NACOS_SERVICES: 'nacos:services',
  /** 新建服务（注册一个空服务） */
  NACOS_SERVICE_CREATE: 'nacos:serviceCreate',
  /** 服务详情（保护阈值 + 集群列表） */
  NACOS_SERVICE_DETAIL: 'nacos:serviceDetail',
  /** 服务实例列表 */
  NACOS_INSTANCES: 'nacos:instances',
  /** 服务写操作：删除 / 更新配置 */
  NACOS_SERVICE_DELETE: 'nacos:serviceDelete',
  NACOS_SERVICE_UPDATE: 'nacos:serviceUpdate',
  /** 实例写操作：注册 / 更新 / 注销 */
  NACOS_INSTANCE_REGISTER: 'nacos:instanceRegister',
  NACOS_INSTANCE_UPDATE: 'nacos:instanceUpdate',
  NACOS_INSTANCE_DELETE: 'nacos:instanceDelete',
  /** Nacos 官方控制台外链（尽力携带登录 token，系统默认浏览器打开） */
  NACOS_CONSOLE_URL: 'nacos:consoleUrl',

  /** SQL 执行（真实驱动：mysql2 / pg） */
  SQL_RUN: 'sql:run',
  /** SQL 分页执行（自动 COUNT 总数 + LIMIT/OFFSET 取当页） */
  SQL_RUN_PAGED: 'sql:runPaged',
  /** SQL 脚本执行（多语句顺序跑，遇错停止） */
  SQL_SCRIPT: 'sql:script',
  /** 拉取当前库/模式下所有表的列清单（SQL 编辑器智能提示数据源） */
  SQL_SCHEMA_COLUMNS: 'sql:schemaColumns',
  /** 列出数据库 */
  SQL_DATABASES: 'sql:databases',
  /** 新建数据库（数据库侧「创建目录」） */
  SQL_CREATE_DB: 'sql:createDatabase',
  /** 建库对话框下拉数据源（字符集/排序规则 or PG 角色/表空间/模板库/编码） */
  SQL_DB_CREATE_OPTIONS: 'sql:dbCreateOptions',
  /** 列出库内表（可带 database 参数） */
  SQL_TABLES: 'sql:tables',
  /** 列出表字段 */
  SQL_COLUMNS: 'sql:columns',
  /** 预览单表数据（可带 database 参数） */
  SQL_TABLE_DATA: 'sql:tableData',
  /** 列出库内模式（PG：库 → 模式层级） */
  SQL_SCHEMAS: 'sql:schemas',
  /** 按模式 + 类型列出对象（table/view/mview/sequence/function） */
  SQL_OBJECTS: 'sql:objects',
  /** PG 库节点元数据分类（event_trigger/extension/tablespace/role/sysinfo） */
  SQL_PG_META: 'sql:pgMeta',
  /** 按模式 + 类型列出对象并带注释（表清单页，DBeaver 风格） */
  SQL_OBJECTS_META: 'sql:objectsMeta',
  /** 删除对象（表/视图/物化视图/序列/函数） */
  SQL_DROP_OBJECT: 'sql:dropObject',
  /** 查询删除对象时的依赖对象（确认框提示 CASCADE 会连带删除什么） */
  SQL_OBJECT_DEPENDENTS: 'sql:objectDependents',
  /** 保存视图定义（PG 改列名需事务性 DROP+CREATE；OR REPLACE 不支持改列名） */
  SQL_SAVE_VIEW: 'sql:saveView',
  /** 重命名对象（表/视图/物化视图/序列 → ALTER … RENAME TO） */
  SQL_RENAME_OBJECT: 'sql:renameObject',
  /** 新增表字段（属性页「新增字段」→ ALTER TABLE ADD COLUMN） */
  SQL_ADD_COLUMN: 'sql:addColumn',
  /** 删除表字段（属性页行内删除 → ALTER TABLE DROP COLUMN） */
  SQL_DROP_COLUMN: 'sql:dropColumn',
  /** 修改表字段（属性页双击编辑 → ALTER TABLE 改名/改类型/空性/默认值/注释） */
  SQL_ALTER_COLUMN: 'sql:alterColumn',
  /** 预览修改字段的 SQL（结构页预操作：只生成语句不执行） */
  SQL_ALTER_COLUMN_PREVIEW: 'sql:alterColumnPreview',
  /** 列出表索引（表设计器「索引」子页） */
  SQL_INDEXES: 'sql:indexes',
  /** 列出表外键（表设计器「外键」子页） */
  SQL_FOREIGN_KEYS: 'sql:foreignKeys',
  /** 列出表触发器（表设计器「触发器」子页） */
  SQL_TRIGGERS: 'sql:triggers',
  /** 获取视图/物化视图定义（视图/函数浏览器） */
  SQL_VIEW_DEF: 'sql:viewDef',
  /** 获取函数/存储过程定义（视图/函数浏览器） */
  SQL_FUNCTION_DEF: 'sql:functionDef',
  /** 过程/函数参数元数据（执行器据此生成调用与绑定变量） */
  SQL_ROUTINE_PARAMS: 'sql:routineParams',
  /** 执行存储过程/函数（IN 传入、OUT/INOUT 回填、收集 DBMS_OUTPUT） */
  SQL_ROUTINE_EXEC: 'sql:routineExec',
  /** 启动 DBMS_DEBUG 调试（返回 debugId 与初始状态） */
  SQL_DEBUG_START: 'sql:debugStart',
  /** 推进调试：单步 / 继续，返回当前行与变量值 */
  SQL_DEBUG_STEP: 'sql:debugStep',
  /** 结束调试并释放连接 */
  SQL_DEBUG_STOP: 'sql:debugStop',
  /** 获取序列信息（序列浏览器） */
  SQL_SEQUENCE_INFO: 'sql:sequenceInfo',
  /** 列出用户/角色（用户与权限管理：PG 角色 / MySQL 用户 / Oracle 用户） */
  SQL_USERS: 'sql:users',
  /** 获取用户权限/授权（用户与权限管理） */
  SQL_USER_PRIVS: 'sql:userPrivileges',
  /** 修改用户权限（用户与权限管理：属性/成员角色/系统权限差量） */
  SQL_USER_PRIVS_UPDATE: 'sql:userPrivilegesUpdate',
  /** 新建用户（用户与权限管理） */
  SQL_USER_CREATE: 'sql:createUser',
  /** 删除用户（用户与权限管理） */
  SQL_USER_DROP: 'sql:dropUser',
  /** 取消某连接当前正在执行的查询（超时 / 手动停止用；best-effort，底层驱动级取消） */
  SQL_CANCEL: 'sql:cancel',

  /** 结构对比（真实库内省） */
  DIFF_RUN: 'diff:run',
  /** 结构同步：按对比生成的 DDL 应用到目标库（须先经用户预览确认） */
  DIFF_APPLY_SYNC: 'diff:applySync',
  /** 表数据对比（按主键比对行增删改，生成同步 SQL） */
  DATA_DIFF_RUN: 'dataDiff:run',
  /** 全局跨表按值搜索 */
  GLOBAL_SEARCH: 'globalSearch:run',
  /** SQL 编辑器手动事务控制（独立 client + BEGIN/COMMIT/ROLLBACK） */
  TX_STATUS: 'tx:status',
  TX_BEGIN: 'tx:begin',
  TX_RUN: 'tx:run',
  TX_COMMIT: 'tx:commit',
  TX_ROLLBACK: 'tx:rollback',
  /** 审计日志（写操作按天落盘 JSONL） */
  AUDIT_DAYS: 'audit:days',
  AUDIT_READ: 'audit:read',
  AUDIT_CLEAR: 'audit:clear',
  /** 服务器监控（进程/锁/状态） */
  MONITOR_QUERY: 'monitor:query',
  MONITOR_KILL_SQL: 'monitor:killSql',
  MONITOR_IDENT_COL: 'monitor:identCol',
  /** 整库 SQL 转储 */
  DUMP_RUN: 'dump:run',
  /** 参数化批量 INSERT（模拟数据/导入用） */
  SQL_BULK_INSERT: 'sql:bulkInsert',

  /** 数据传输（跨库表传输：mysql/pg/oracle 任意组合，含结构映射与数据分批拷贝） */
  DATA_TRANSFER_RUN: 'dataTransfer:run',
  DATA_TRANSFER_CANCEL: 'dataTransfer:cancel',
  /** 主进程 -> 渲染端：数据传输进度（当前表 / 行数 / 日志） */
  DATA_TRANSFER_PROGRESS: 'dataTransfer:progress',

  /** AI 助手（OpenAI 兼容，流式） */
  AI_GET_SETTINGS: 'ai:settings:get',
  AI_SET_SETTINGS: 'ai:settings',
  AI_ASK: 'ai:ask',
  /** 主进程 -> 渲染端：AI 增量 / 完成 */
  AI_CHUNK: 'ai:chunk',
  AI_DONE: 'ai:done',

  /** 主进程 -> 渲染端：连接状态变化（广播） */
  CONNECTION_STATUS: 'connection:status',

  /** SQL 脚本（落盘为 userData/scripts/<connId>/*.sql 纯文本文件） */
  SCRIPT_LIST: 'script:list',
  /** 新增 / 覆盖保存（同名覆盖内容） */
  SCRIPT_SAVE: 'script:save',
  /** 删除脚本 */
  SCRIPT_DELETE: 'script:delete',
  /** 重命名脚本（旧名文件内容搬到新名文件，删除旧文件） */
  SCRIPT_RENAME: 'script:rename',
  /** 在系统文件管理器中定位脚本文件（右侧选中高亮） */
  SCRIPT_REVEAL: 'script:reveal',
  /** 在系统文件管理器中打开脚本目录（connId 可选，缺省打开脚本根目录） */
  SCRIPT_OPEN_FOLDER: 'script:openFolder',

  /** SQL 查询历史（落盘、收藏、检索） */
  HISTORY_LIST: 'history:list',
  HISTORY_ADD: 'history:add',
  HISTORY_FAVORITE: 'history:favorite',
  HISTORY_DELETE: 'history:delete',
  HISTORY_CLEAR: 'history:clear',
  /** SQL 片段库（落盘 snippets.json） */
  SNIPPET_LIST: 'snippet:list',
  SNIPPET_SAVE: 'snippet:save',
  SNIPPET_DELETE: 'snippet:delete',

  /** 本地文件系统（渲染端只读浏览，用于 SFTP 本地栏 / 传输选择本地路径） */
  FS_LOCAL_LIST: 'fs:localList',
  /** 探测本地文件是否可真正读出字节（上传前拦截照片图库/云盘占位文件） */
  FS_PROBE_LOCAL: 'fs:probeLocal',
  /** 读取本地文本文件（云同步导入） */
  FS_READ: 'fs:read',
  /** 写入本地文本文件（云同步导出） */
  FS_WRITE: 'fs:write',
  /** 系统文件选择对话框（打开文件 / 文件夹 / 保存） */
  DIALOG_OPEN: 'dialog:open',

  /** 应用级 */
  APP_VERSION: 'app:version',
  /**
   * 渲染端 -> 主进程：React 首屏已挂载完成。
   * 主窗口据此才 show，启动期间只显示透明启动页（避免露出黑底大窗 + 交通灯）。
   */
  APP_RENDERER_READY: 'app:renderer-ready',
  APP_TOGGLE_DEVTOOLS: 'app:toggle-devtools',
  /** 当前操作系统平台（渲染端据此决定原生/自绘窗口控制按钮） */
  APP_PLATFORM: 'app:platform',
  /** 通用偏好（设置表单即时生效） */
  PREFS_GET: 'prefs:get',
  PREFS_SET: 'prefs:set',
  /** 连接树自定义文件夹（持久化于 userData/folders.json） */
  FOLDERS_GET: 'folders:get',
  FOLDERS_SET: 'folders:set',
  /** 云同步（Gitee gist 代码片段）：读取/保存配置、推送、拉取 */
  SYNC_GET_CONFIG: 'sync:getConfig',
  SYNC_SET_CONFIG: 'sync:setConfig',
  SYNC_RESET: 'sync:reset',
  SYNC_PUSH: 'sync:push',
  SYNC_PULL: 'sync:pull',
  /** 主进程 -> 渲染端：自动同步（定时/改动即传/启动拉取）完成后广播结果，渲染端据此刷新连接与偏好 */
  SYNC_CHANGED: 'sync:changed',
  /** 窗口控制（minimize|maximize|close，真实操作 BrowserWindow） */
  WINDOW_CONTROL: 'window:control',
  /** 主进程 -> 渲染端：窗口最大化状态变化（同步标题栏按钮图标） */
  WINDOW_MAXIMIZED: 'window:maximized',
  /** 渲染端 -> 主进程：设置原生窗口背景色（frameless 窗口在 HTML 加载前的底色，跟随主题） */
  WINDOW_SET_BG: 'window:setBg',
  /** 渲染端 -> 主进程：新开一个独立 OS 窗口承载指定 SSH 连接的终端会话（?ssh=<connectionId> 传参） */
  OPEN_SSH_WINDOW: 'window:openSsh',
  /** 渲染端 -> 主进程：用系统默认浏览器打开外部链接（shell.openExternal） */
  OPEN_EXTERNAL: 'shell:openExternal',
  /** 系统剪贴板：读取（终端 Ctrl+V / 右键粘贴用，走主进程 electron.clipboard 最稳） */
  CLIPBOARD_READ: 'clipboard:read',
  /** 系统剪贴板：写入（终端 Ctrl+C / 右键复制用） */
  CLIPBOARD_WRITE: 'clipboard:write',
  /** 系统剪贴板：读取「复制的文件/文件夹」对应的本地绝对路径（SFTP 粘贴上传用） */
  CLIPBOARD_FILES: 'clipboard:files',

  /** SSH 二次验证（keyboard-interactive / TOTP）：主进程 -> 渲染端 推送输入请求 */
  SSH_INPUT_REQUEST: 'ssh:inputRequest',
  /** 渲染端 -> 主进程：回传二次验证答案（answers=null 表示取消 / 超时） */
  SSH_INPUT_RESPONSE: 'ssh:inputResponse',

  /** OTP 动态码条目（TOTP 因子库；secret 加密落盘，列表为脱敏视图） */
  OTP_LIST: 'otp:list',
  /** 保存 OTP 条目（编辑时 secret 留空 = 沿用已存密钥），返回脱敏列表 */
  OTP_SAVE: 'otp:save',
  /** 删除 OTP 条目 */
  OTP_DELETE: 'otp:delete',
  /** 预览当前验证码（校验密钥正确性；支持传 entryId 或直接传 secret） */
  OTP_PREVIEW: 'otp:preview',

  /** 自动更新：渲染端 → 主进程：手动检查更新 */
  UPDATE_CHECK: 'update:check',
  /** 自动更新：渲染端 → 主进程：下载更新包 */
  UPDATE_DOWNLOAD: 'update:download',
  /** 自动更新：渲染端 → 主进程：重启并安装更新 */
  UPDATE_INSTALL: 'update:install',
  /** 自动更新：主进程 → 渲染端：更新状态推送（checking/available/progress/downloaded/error…） */
  UPDATE_STATUS: 'update:status',
} as const;

/** IPC 通道类型（字符串字面量联合），用于类型守卫 */
export type IpcChannel = (typeof IPC)[keyof typeof IPC];
