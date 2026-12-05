import { create } from 'zustand';
import type { ConnectionKind } from '@shared/types';

/**
 * 屏幕标识 —— 顶部导航只保留核心屏。
 *
 * 按专业桌面客户端的信息架构：
 * - 导航常驻：工作台 / SQL 编辑器 / 数据网格 / Redis / 结构对比；
 * - 云同步、AI 配置 → 「设置」弹窗（openOverlay('settings')）；
 * - 传输向导、SFTP 全屏 → 连接树右键菜单 / SFTP 面板按钮；
 * - 连接编辑 → 连接树「+」/ 右键「编辑」弹窗；
 * - AI 深度任务 → AI 侧栏头部按钮；
 * - 堡垒机连接 → 工作台连接树直接管理（无独立屏）。
 * - 双击数据库连接 → 工作台左侧栏切到「数据库」树（不跳独立屏）。
 *
 * @since 0.1.0
 */
export type ScreenId =
  | 'shell' // 工作台（SSH + SFTP + 数据库树 + AI）
  | 'query' // SQL 编辑器
  | 'grid' // 数据网格
  | 'redis' // Redis
  | 'diff'; // 结构对比

/** 工作台左侧栏模式：SSH 连接树 / 数据库对象树 */
export type WbSidebar = 'ssh' | 'db' | 'nacos';

/**
 * 工作台终端标签（XTerminal / FinalShell 风格多会话）。
 *
 * `id` 全局唯一：**同一主机可以开多个终端标签**（各自独立 shell 会话，互不干扰）；
 * `connId` 只表示这个标签连到哪台主机。
 */
/** 终端标签内的一个窗格（分屏用）：每个 pane 一个独立 shell 会话 */
export interface TermPane {
  /** pane 唯一 id（用于 React key 与 sessionKey） */
  id: string;
  /** 传给终端 IPC 的会话键（每 pane 独立，避免串台） */
  sessionKey: string;
}

export interface TermTab {
  /** 标签唯一 id（`term:<connId>:<序号>`） */
  id: string;
  /** 所属 SSH / 堡垒机连接 id */
  connId: string;
  /** 窗格列表（单窗格=未分屏；分屏时多个）。旧标签兼容：undefined 视为单窗格 */
  panes?: TermPane[];
  /** 布局方向：左右 / 上下（仅多 pane 时生效） */
  split?: 'h' | 'v';
  /** 当前激活的 pane id */
  activePane?: string;
}

/** 数据库数据标签页（工作台中间区域，与终端标签并列）。PG：db=模式(schema)，pgDb=实际库名（跨库内省/预览用） */
export type DbTab =
  | { id: string; connId: string; type: 'table'; db?: string; pgDb?: string; table: string; title: string; objectKind?: 'table' | 'view' | 'mview' }
  | { id: string; connId: string; type: 'objlist'; db?: string; pgDb?: string; schema: string; kind: 'table' | 'view' | 'mview'; title: string }
  | { id: string; connId: string; type: 'def'; kind: 'view' | 'mview' | 'function' | 'procedure'; db?: string; pgDb?: string; schema: string; name: string; title: string }
  | { id: string; connId: string; type: 'sequence'; db?: string; pgDb?: string; schema: string; name: string; title: string }
  | { id: string; connId: string; type: 'users'; title: string }
  | { id: string; connId: string; type: 'redis'; title: string; dbIndex?: number }
  | { id: string; connId: string; type: 'query'; title: string; /** 打开时携带的初始 SQL（双击脚本打开） */ sql?: string; /** 初始库：MySQL=库名；Oracle=模式名 */ db?: string; /** 初始库：PG=库名 */ pgDb?: string }
  /** Nacos 配置中心标签（嵌在工作台主区域，同连接幂等；树点命名空间时携带初始空间） */
  | { id: string; connId: string; type: 'nacos'; title: string; /** 初始命名空间（树节点点进来定位；后续切换在浏览器内部完成） */ namespace?: string; /** true = 访问控制（用户和角色）视图，否则为配置中心视图 */ access?: boolean };

/**
 * 远端文件编辑标签（SFTP 里可编辑文件「在新标签打开」创建，与终端/数据库标签并列）。
 * 语法高亮按文件名自动识别（见 utils/file-types.ts）。
 */
export interface EditorTab {
  /** 稳定 id：`edit:${connId}:${path}` */
  id: string;
  /** 所属 SSH / 堡垒机连接 id */
  connId: string;
  /** 远端绝对路径 */
  path: string;
  /** 标签显示名（文件名） */
  title: string;
  /** 预览标签（VSCode 式）：同一时刻只有一个，打开其他文件会替换它；双击标签/再次打开转正式 */
  preview?: boolean;
}

/** 单个导航项元数据（用于顶部导航渲染） */
export interface NavItem {
  id: ScreenId;
  label: string;
  /** 序号角标，如 "①" */
  badge: string;
}

/** 顶部导航项列表（顺序即展示顺序） */
export const NAV_ITEMS: NavItem[] = [
  { id: 'shell', label: '工作台', badge: '①' },
  { id: 'query', label: 'SQL 编辑器', badge: '②' },
  { id: 'grid', label: '数据网格', badge: '③' },
  { id: 'redis', label: 'Redis', badge: '④' },
  { id: 'diff', label: '结构对比', badge: '⑤' },
];

/** 全局弹层种类（模态覆盖层，非屏幕跳转） */
export type OverlayKind = 'settings' | 'about' | 'transfer' | 'sftpfull' | 'aitask' | 'diff' | 'data-diff' | 'global-search' | 'audit' | 'monitor' | 'er-diagram' | 'import' | 'dump' | 'connection-edit' | 'create-table';

/** 打开的弹层；connectionId 为可选上下文（如右键某条连接触发的传输/全屏/编辑） */
export interface Overlay {
  kind: OverlayKind;
  connectionId?: string;
  /** connection-edit 预置表单值
   * - 悬停文件夹下新建 → 预置 group；
   * - 按侧栏分类新建 → 预置 kind（默认类型）+ kindScope（类型选择器可选项范围）。 */
  preset?: {
    group?: string;
    kind?: ConnectionKind;
    kindScope?: ConnectionKind[];
    // create-table 预置值
    db?: string;
    schema?: string;
    objectKind?: 'table' | 'view' | 'mview' | 'sequence' | 'function';
    editName?: string;
  };
}

/** 底部状态栏状态 */
export interface StatusState {
  /** 当前活跃连接名 */
  activeConnection?: string;
  /** 网络延迟（ms） */
  latencyMs?: number;
  /** 是否录制中 */
  recording: boolean;
  /** SFTP 是否跟随终端 */
  sftpFollowing: boolean;
  /** AI 是否就绪 */
  aiReady: boolean;
}

/** 数据库树选中节点携带的查询上下文（工具栏「新建查询」据此把查询直接落到该连接的该库/模式）
 * - db：MySQL=库名；PG=库名（对应标签的 pgDb）；
 * - schema：PG=模式名；Oracle=模式（Oracle 的库列表即模式列表）。 */
export interface TreeQueryCtx {
  connId: string;
  db?: string;
  schema?: string;
}

/** 应用全局 UI 状态 */
interface AppState {
  /** 当前激活屏幕 */
  activeScreen: ScreenId;
  /** 当前打开的全局弹层（null=无） */
  overlay: Overlay | null;
  /** 全局轻提示弹窗内容（null=隐藏；工具栏操作前置条件不满足时的提示） */
  info: string | null;
  /** 全局命令面板（⌘K）开关 */
  commandPaletteOpen: boolean;
  /** AI 助手侧栏开关（默认关闭，标题栏按钮切换） */
  aiSidebarOpen: boolean;
  /** AI 助手预填提示词（菜单「生成 SQL / 解释 / 优化」触发，侧栏消费后清空） */
  aiPrefill: string | null;
  /** 工作台左侧栏当前模式（SSH 连接树 / 数据库对象树） */
  wbSidebar: WbSidebar;
  /** 工作台中间区打开的数据库标签页（终端为常驻第一个标签） */
  dbTabs: DbTab[];
  /** 数据库树中最近选中的节点上下文（选中连接/库/模式/对象时更新；新建查询据此定位库） */
  treeQueryCtx: TreeQueryCtx | null;
  /** 当前激活的数据库标签页 id */
  activeDbTab: string | null;
  /** 每个标签页的刷新计数（标签右键「刷新」时自增，内容组件以 key 绑定 tick 强制重挂载重新加载数据） */
  dbTabTick: Record<string, number>;
  /** 已打开的终端会话标签（每个 SSH/堡垒机连接一个，XTerminal 风格） */
  termTabs: TermTab[];
  /** 已打开的远端文件编辑标签（SFTP 双击/右键打开） */
  editorTabs: EditorTab[];
  /** 当前激活的文件编辑标签 id（null=未激活编辑标签，显示终端） */
  activeEditor: string | null;
  /** 当前激活的终端标签连接 id（null=无激活终端，显示数据库标签或空态） */
  activeTerm: string | null;
  /** 底部状态栏 */
  status: StatusState;
  /** 切换屏幕（并关闭弹层） */
  setScreen: (id: ScreenId) => void;
  /** 切换工作台左侧栏模式 */
  setWbSidebar: (m: WbSidebar) => void;
  /**
   * 打开一个新的终端标签（**总是新开**：同一主机可同时开多个终端，各自独立会话）。
   * 双击左侧主机树 / 标签栏「+」都走这里。
   */
  openTerminal: (connId: string) => void;
  /** 关闭指定终端标签（按标签 id） */
  closeTerminal: (id: string) => void;
  /** 激活指定终端标签（按标签 id） */
  setActiveTerm: (id: string | null) => void;
  /** 终端分屏：在指定标签中新增一个窗格（dir=左右/上下） */
  splitTerminal: (tabId: string, dir: 'h' | 'v') => void;
  /** 关闭终端标签中的指定窗格（最后一个 pane 时关闭整个标签） */
  closeTermPane: (tabId: string, paneId: string) => void;
  /** 激活终端标签中的指定窗格 */
  setActiveTermPane: (tabId: string, paneId: string) => void;
  /** 打开/聚焦数据库标签页（同 id 幂等） */
  openDbTab: (t: DbTab) => void;
  /** 打开/聚焦 Nacos 配置中心标签（**每个命名空间独立标签页**，同 id 幂等；侧栏切到「注册与配置」） */
  openNacosTab: (connId: string, title: string, namespace?: string) => void;
  /** 打开/聚焦 Nacos 访问控制（用户和角色）标签（同连接幂等） */
  openNacosAccessTab: (connId: string, title: string) => void;
  /** 更新数据库树选中节点的查询上下文（null=清除，如选中 Redis 连接） */
  setTreeQueryCtx: (ctx: TreeQueryCtx | null) => void;
  /** 关闭数据库标签页 */
  closeDbTab: (id: string) => void;
  /** 关闭除指定标签外的所有数据库标签页（标签右键「关闭其他」） */
  closeOtherDbTabs: (id: string) => void;
  /** 刷新数据库标签页内容（右键「刷新」：tick 自增触发内容组件重挂载重新加载） */
  refreshDbTab: (id: string) => void;
  /** 激活某个数据库标签页 */
  setActiveDbTab: (id: string | null) => void;
  /** 打开一个远端文件编辑标签（同 connId+path 幂等；会切到 SSH 模式并停用终端标签）。
   *  preview=true 为 VSCode 式预览标签：复用/替换现有预览标签，不新增；再次打开同文件或显式 preview=false 转正式。 */
  openEditor: (tab: { connId: string; path: string; title: string; preview?: boolean }) => void;
  /** 关闭一个文件编辑标签 */
  closeEditor: (id: string) => void;
  /** 激活某个文件编辑标签（null=回到终端视图） */
  setActiveEditor: (id: string | null) => void;
  /** 打开全局弹层 */
  openOverlay: (o: Overlay) => void;
  /** 显示/关闭全局轻提示弹窗 */
  setInfo: (msg: string | null) => void;
  /** 关闭全局弹层 */
  closeOverlay: () => void;
  /** 切换命令面板 */
  toggleCommandPalette: (open?: boolean) => void;
  /** 切换 AI 侧栏；不传参时取反 */
  toggleAiSidebar: (open?: boolean) => void;
  /** 设置 AI 侧栏预填提示词（null=清空） */
  setAiPrefill: (text: string | null) => void;
  /** 更新状态栏 */
  setStatus: (patch: Partial<StatusState>) => void;
}

/**
 * 应用全局状态 store。
 *
 * 仅保存 UI 级状态（当前屏幕、弹层、面板开关、状态栏），
 * 领域数据（连接、文件树、结果集）由各业务 store 持有，避免单点膨胀。
 *
 * @since 0.1.0
 */

/** 终端标签自增序号（模块级，保证同一主机的多个标签 id 唯一） */
let termSeq = 0;

export const useAppStore = create<AppState>((set) => ({
  activeScreen: 'shell',
  overlay: null,
  info: null,
  commandPaletteOpen: false,
  aiSidebarOpen: false,
  aiPrefill: null,
  wbSidebar: 'db',
  dbTabs: [],
  treeQueryCtx: null,
  activeDbTab: null,
  dbTabTick: {},
  termTabs: [],
  editorTabs: [],
  activeEditor: null,
  activeTerm: null,
  status: {
    recording: false,
    sftpFollowing: false,
    aiReady: false,
  },

  /** 切换激活屏幕，并关闭命令面板与弹层 */
  setScreen: (id) => set({ activeScreen: id, overlay: null, commandPaletteOpen: false }),

  setWbSidebar: (m) =>
    set((s) => {
      if (s.wbSidebar === m) return {};
      if (m === 'ssh') return { wbSidebar: m };
      // db / nacos：切换「页面」时把激活标签同步到该域下的第一个标签，
      // 保证左树、标签栏、内容三者同域；该域无标签则清空激活（显示空态）。
      const want =
        m === 'nacos'
          ? s.dbTabs.find((t) => t.type === 'nacos')
          : s.dbTabs.find((t) => t.type !== 'nacos');
      return { wbSidebar: m, activeDbTab: want ? want.id : null };
    }),

  setInfo: (msg) => set({ info: msg }),

  openDbTab: (t) =>
    set((s) => ({
      dbTabs: s.dbTabs.some((x) => x.id === t.id) ? s.dbTabs : [...s.dbTabs, t],
      activeDbTab: t.id,
      wbSidebar: 'db',
    })),

  openNacosTab: (connId, title, namespace) =>
    set((s) => {
      // 每个命名空间独立标签页（对齐参考系统多 tab：Nacos_90kt|howso / Nacos_90kt|jmy201…），同 id 幂等
      const id = `nacos:${connId}:${namespace ?? ''}`;
      const exists = s.dbTabs.some((x) => x.id === id);
      const tabs = exists ? s.dbTabs : [...s.dbTabs, { id, connId, type: 'nacos' as const, title, namespace }];
      return { dbTabs: tabs, activeDbTab: id, wbSidebar: 'nacos' as const };
    }),

  openNacosAccessTab: (connId, title) =>
    set((s) => {
      // 访问控制（用户和角色）标签：同连接幂等
      const id = `nacos:${connId}:__access__`;
      const exists = s.dbTabs.some((x) => x.id === id);
      const tabs = exists ? s.dbTabs : [...s.dbTabs, { id, connId, type: 'nacos' as const, title, access: true }];
      return { dbTabs: tabs, activeDbTab: id, wbSidebar: 'nacos' as const };
    }),

  setTreeQueryCtx: (ctx) => set({ treeQueryCtx: ctx }),

  closeDbTab: (id) =>
    set((s) => {
      const tabs = s.dbTabs.filter((t) => t.id !== id);
      return {
        dbTabs: tabs,
        activeDbTab: s.activeDbTab === id ? (tabs[tabs.length - 1]?.id ?? null) : s.activeDbTab,
      };
    }),

  closeOtherDbTabs: (id) =>
    set((s) => ({
      dbTabs: s.dbTabs.filter((t) => t.id === id),
      activeDbTab: id,
    })),

  refreshDbTab: (id) =>
    set((s) => ({ dbTabTick: { ...s.dbTabTick, [id]: (s.dbTabTick[id] ?? 0) + 1 } })),

  setActiveDbTab: (id) =>
    set((s) => {
      if (!id) return { activeDbTab: id };
      // 侧栏跟随激活标签的「域」：nacos 类标签切到注册与配置树，其余切到数据库树，
      // 避免点击 nacos 标签后左侧导航仍停在数据库树（db/nacos 共用同一标签栏，见 WorkbenchScreen）。
      const sidebar = s.dbTabs.find((t) => t.id === id)?.type === 'nacos' ? 'nacos' : 'db';
      return { activeDbTab: id, wbSidebar: sidebar };
    }),

  /** 终端标签自增序号（保证同一主机的多个标签 id 唯一） */
  openTerminal: (connId) =>
    set((s) => {
      // 总是新开标签：同一主机可同时开多个终端，每个标签一个独立 shell 会话
      const id = `term:${connId}:${++termSeq}`;
      const paneId = `p${++termSeq}`;
      return {
        termTabs: [...s.termTabs, { id, connId, panes: [{ id: paneId, sessionKey: paneId }], activePane: paneId }],
        activeTerm: id,
        activeEditor: null,
        activeDbTab: null,
        wbSidebar: 'ssh',
      };
    }),

  closeTerminal: (id) =>
    set((s) => {
      const tabs = s.termTabs.filter((t) => t.id !== id);
      // 关的是激活标签 → 顺延到最后一个；全关则回到空态
      const activeTerm = s.activeTerm === id ? (tabs[tabs.length - 1]?.id ?? null) : s.activeTerm;
      return { termTabs: tabs, activeTerm };
    }),

  setActiveTerm: (id) =>
    set((s) => ({
      activeTerm: id,
      // 激活终端标签时退出文件编辑态；保持 / 切入 SSH 模式
      activeEditor: id ? null : s.activeEditor,
      activeDbTab: null,
      wbSidebar: id ? 'ssh' : s.wbSidebar,
    })),

  splitTerminal: (tabId, dir) =>
    set((s) => ({
      termTabs: s.termTabs.map((t) => {
        if (t.id !== tabId) return t;
        const paneId = `p${++termSeq}`;
        const panes = [...(t.panes ?? [{ id: 'p0', sessionKey: 'p0' }]), { id: paneId, sessionKey: paneId }];
        return { ...t, panes, split: dir, activePane: paneId };
      }),
    })),

  closeTermPane: (tabId, paneId) =>
    set((s) => {
      const tab = s.termTabs.find((t) => t.id === tabId);
      if (!tab) return s;
      const panes = (tab.panes ?? []).filter((p) => p.id !== paneId);
      if (panes.length === 0) {
        const tabs = s.termTabs.filter((t) => t.id !== tabId);
        return { termTabs: tabs, activeTerm: s.activeTerm === tabId ? (tabs[tabs.length - 1]?.id ?? null) : s.activeTerm } as typeof s;
      }
      return {
        termTabs: s.termTabs.map((t) => t.id === tabId
          ? { ...t, panes, activePane: t.activePane === paneId ? panes[panes.length - 1].id : t.activePane }
          : t),
      };
    }),

  setActiveTermPane: (tabId, paneId) =>
    set((s) => ({
      termTabs: s.termTabs.map((t) => t.id === tabId ? { ...t, activePane: paneId } : t),
    })),

  openEditor: ({ connId, path, title, preview }) =>
    set((s) => {
      const id = `edit:${connId}:${path}`;
      let editorTabs = s.editorTabs;
      const existingIdx = editorTabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        // 已打开：预览打开仅聚焦；正式打开（双击标签/菜单）把预览标签转正式
        if (!preview && editorTabs[existingIdx].preview) {
          editorTabs = editorTabs.map((t) => (t.id === id ? { ...t, preview: false } : t));
        }
      } else if (preview) {
        // 预览打开：复用并替换现有预览标签（同屏仅一个），否则追加
        const prevIdx = editorTabs.findIndex((t) => t.preview);
        if (prevIdx >= 0) {
          editorTabs = editorTabs.map((t, i) => (i === prevIdx ? { id, connId, path, title, preview: true } : t));
        } else {
          editorTabs = [...editorTabs, { id, connId, path, title, preview: true }];
        }
      } else {
        // 正式打开：若已有预览标签恰好就是本文件则原位转正，否则追加新标签
        editorTabs = [...editorTabs, { id, connId, path, title }];
      }
      return {
        editorTabs,
        // 打开文件时聚焦该编辑标签（activeTerm 置空，终端标签随之隐藏但会话保持）
        activeEditor: id,
        activeTerm: null,
        activeDbTab: null,
        wbSidebar: 'ssh',
      };
    }),

  closeEditor: (id) =>
    set((s) => {
      const editorTabs = s.editorTabs.filter((t) => t.id !== id);
      // 关闭的是激活标签 → 顺延到最后一个；全关则回到终端视图
      const activeEditor = s.activeEditor === id ? (editorTabs[editorTabs.length - 1]?.id ?? null) : s.activeEditor;
      return { editorTabs, activeEditor };
    }),

  setActiveEditor: (id) => set((s) => ({ activeEditor: id, activeTerm: id ? null : s.activeTerm })),

  /** 打开弹层（同屏只保留一个） */
  openOverlay: (o) => set({ overlay: o, commandPaletteOpen: false }),

  /** 关闭弹层 */
  closeOverlay: () => set({ overlay: null }),

  /** 打开/关闭命令面板；不传参时取反 */
  toggleCommandPalette: (open) =>
    set((s) => ({ commandPaletteOpen: open ?? !s.commandPaletteOpen })),

  /** 打开/关闭 AI 助手侧栏；不传参时取反 */
  toggleAiSidebar: (open) => set((s) => ({ aiSidebarOpen: open ?? !s.aiSidebarOpen })),

  /** 设置 AI 助手预填提示词（null=清空，由侧栏消费） */
  setAiPrefill: (text) => set({ aiPrefill: text }),

  /** 局部更新状态栏 */
  setStatus: (patch) => set((s) => ({ status: { ...s.status, ...patch } })),
}));
