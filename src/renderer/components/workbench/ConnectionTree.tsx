import { useEffect, useMemo, useState } from 'react';
import { api } from '@renderer/api';
import { useAppStore } from '@renderer/store/appStore';
import { useConnections } from '@renderer/store/connectionStore';
import type { ConnectionFolder, ConnectionSummary, EnvironmentTag } from '@shared/types';
import { folderScope } from '@shared/types';
import { StatusDot } from '@renderer/components/common/States';
import { ContextMenu, type MenuItem } from '@renderer/components/common/ContextMenu';
import { Icon } from '@renderer/components/common/icons';
import { TreeConnIcon } from '@renderer/components/common/KindIcon';

/**
 * 左侧连接树（真实实现）。
 *
 * 展示层级：**自定义文件夹（新建文件夹按钮创建，真实持久化）→ 环境/分组**。
 * 连接通过右键「移动到文件夹」归入自定义文件夹；未归入的按环境分组展示。
 *
 * 交互：
 * - 头部「📁+」新建文件夹：树内出现内联命名输入，Enter 确认 / Esc 取消；
 * - 文件夹右键：重命名（内联输入）/ 删除文件夹（内部连接移出为未分组，不删连接）；
 * - 连接右键：连接 / 编辑 / 新建会话 / 在新窗口打开 / SFTP 全屏 / 移动到文件夹 / 删除。
 *
 * @since 0.1.0
 */
export function ConnectionTree({ width = 252 }: { width?: number }) {
  const connections = useConnections((s) => s.connections);
  const folders = useConnections((s) => s.folders);
  const initialized = useConnections((s) => s.initialized);
  const load = useConnections((s) => s.load);
  const selectedId = useConnections((s) => s.selectedId);
  const select = useConnections((s) => s.select);
  const removeConn = useConnections((s) => s.remove);
  const setStatus = useConnections((s) => s.setStatus);
  const addFolder = useConnections((s) => s.addFolder);
  const renameFolder = useConnections((s) => s.renameFolder);
  const removeFolder = useConnections((s) => s.removeFolder);
  const moveToFolder = useConnections((s) => s.moveToFolder);
  const appSetStatus = useAppStore((s) => s.setStatus);
  const openOverlay = useAppStore((s) => s.openOverlay);

  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  /** 刷新进行中：头部刷新按钮图标旋转 */
  const [refreshing, setRefreshing] = useState(false);
  /** 新建文件夹：内联命名输入 */
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  /** 正在重命名的文件夹（内联输入） */
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  /** 右键菜单：连接 / 文件夹 */
  const [menu, setMenu] = useState<{ conn: ConnectionSummary; x: number; y: number } | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ folder: ConnectionFolder; x: number; y: number } | null>(null);
  /** 鼠标当前悬停的文件夹：点「+ 新建连接」时新连接直接归入该文件夹 */
  const [hoverFolderName, setHoverFolderName] = useState<string | null>(null);
  /** 拖拽归组：正在拖动的连接 id / 拖拽悬停的目标文件夹 id */
  const [dragConn, setDragConn] = useState<string | null>(null);
  const [dropFolderId, setDropFolderId] = useState<string | null>(null);

  useEffect(() => {
    if (!initialized) void load();
  }, [initialized, load]);

  /** 数据隔离：本树只显示 SSH / 堡垒机连接（数据库连接只在「数据库」树可见） */
  const sshConns = useMemo(() => connections.filter((c) => c.kind === 'ssh' || c.kind === 'bastion'), [connections]);

  /** 本侧栏专属文件夹（SSH / 堡垒机作用域，不显示数据库侧的文件夹） */
  const myFolders = useMemo(() => folders.filter((f) => folderScope(f) === 'ssh'), [folders]);
  /** 归属于本侧栏自定义文件夹的连接名集合（环境分组里排除这些） */
  const folderedNames = useMemo(() => new Set(myFolders.map((f) => f.name)), [myFolders]);
  const groups = useMemo(() => groupByEnvironment(sshConns, filter, folderedNames), [sshConns, filter, folderedNames]);
  const toggle = (key: string) => setCollapsed((c) => ({ ...c, [key]: !c[key] }));

  /** 选中连接：联动底部状态栏 + 全局选中态 */
  const selectConn = (c: ConnectionSummary) => {
    select(c.id);
    appSetStatus({ activeConnection: c.name, aiReady: true });
  };

  const toggleConn = async (c: ConnectionSummary) => {
    if (c.status === 'connected') {
      await api.disconnect(c.id).catch(() => undefined);
      setStatus(c.id, 'disconnected');
    } else {
      setStatus(c.id, 'connecting');
      try {
        const s = await api.connect(c.id);
        select(s.id);
        if (c.kind === 'ssh' || c.kind === 'bastion') {
          useAppStore.getState().openTerminal(c.id);
        }
      } catch {
        setStatus(c.id, 'error');
        appSetStatus({ activeConnection: `${c.name}：连接失败` });
      }
    }
  };

  /** 双击连接：数据库类型 → 左侧栏切到「数据库」树（连接如未连则先连）；SSH → 连接/断开切换 */
  const openConn = async (c: ConnectionSummary) => {
    if (c.kind !== 'mysql' && c.kind !== 'postgres') {
      void toggleConn(c);
      return;
    }
    select(c.id);
    appSetStatus({ activeConnection: c.name, aiReady: true });
    if (c.status !== 'connected') {
      setStatus(c.id, 'connecting');
      try {
        const s = await api.connect(c.id);
        select(s.id);
      } catch {
        setStatus(c.id, 'error');
        appSetStatus({ activeConnection: `${c.name}：连接失败` });
        return;
      }
    }
    useAppStore.getState().setWbSidebar('db');
  };

  /** 提交「新建文件夹」内联输入 */
  const submitCreate = () => {
    if (newName.trim()) void addFolder(newName, 'ssh');
    setNewName('');
    setCreating(false);
  };

  /** 提交「重命名」内联输入 */
  const submitRename = () => {
    if (renaming && renaming.name.trim()) void renameFolder(renaming.id, renaming.name);
    setRenaming(null);
  };

  /** 组装连接右键菜单项（按连接类型动态裁剪） */
  const menuItems = (c: ConnectionSummary): MenuItem[] => {
    const isSshLike = c.kind === 'ssh' || c.kind === 'bastion';
    const currentFolder = folders.find((f) => f.name === c.group);
    return [
      {
        label: c.status === 'connected' ? '断开' : '连接',
        onClick: () => void toggleConn(c),
      },
      {
        label: '编辑…',
        onClick: () =>
          openOverlay({
            kind: 'connection-edit',
            connectionId: c.id,
            // 编辑时类型选择器只显示与该连接同类别的选项（SSH 栏只给 SSH，数据库栏只给 4 种库）
            preset: { kindScope: isSshLike ? ['ssh'] : ['mysql', 'postgres', 'oracle', 'redis'] },
          }),
      },
      ...(isSshLike
        ? ([
            { separator: true, label: '' },
            {
              label: '新建会话',
              // 已连：当前窗口新开一个终端标签页；未连：先连接（toggleConn 成功后自动开终端）
              onClick: () => {
                if (c.status === 'connected') useAppStore.getState().openTerminal(c.id);
                else void toggleConn(c);
              },
            },
            {
              label: '在新窗口打开',
              // 独立 OS 新窗口承载该主机的终端会话（未连则先连接）
              onClick: () => {
                void (async () => {
                  if (c.status !== 'connected') {
                    try {
                      await api.connect(c.id);
                    } catch {
                      /* 连接失败仍打开窗口，由终端面板自行提示 */
                    }
                  }
                  await api.openSshWindow(c.id);
                })();
              },
            },
            { separator: true, label: '' },
            {
              label: 'SFTP 全屏',
              disabled: c.status !== 'connected',
              onClick: () => openOverlay({ kind: 'sftpfull', connectionId: c.id }),
            },
          ] as MenuItem[])
        : []),
      { separator: true, label: '' },
      {
        label: '移动到文件夹',
        children: [
          ...myFolders.map((f) => ({
            label: `${f.name}${currentFolder?.id === f.id ? ' ✓' : ''}`,
            onClick: () => void moveToFolder(c.id, f.id),
          })),
          ...(myFolders.length === 0 ? ([{ label: '（暂无文件夹，先在树上方新建）', disabled: true }] as MenuItem[]) : []),
          ...(currentFolder
            ? ([
                { separator: true, label: '' },
                { label: '移出文件夹', onClick: () => void moveToFolder(c.id, null) },
              ] as MenuItem[])
            : []),
        ],
      },
      { separator: true, label: '' },
      {
        label: '删除',
        danger: true,
        onClick: () => {
          void api.deleteConnection(c.id).catch(() => undefined);
          removeConn(c.id);
        },
      },
    ];
  };

  /** 文件夹右键菜单 */
  const folderMenuItems = (f: ConnectionFolder): MenuItem[] => [
    // 本树仅承载 SSH/堡垒机连接（数据库连接在「数据库」树）：新建时限定 SSH 类型，与头部 + 按钮一致
    { label: '新建 SSH 连接（归入此文件夹）', onClick: () => openOverlay({ kind: 'connection-edit', preset: { kind: 'ssh', kindScope: ['ssh'], group: f.name } }) },
    { separator: true, label: '' },
    { label: '重命名…', onClick: () => setRenaming({ id: f.id, name: f.name }) },
    { separator: true, label: '' },
    {
      label: '删除文件夹',
      danger: true,
      onClick: () => void removeFolder(f.id),
    },
  ];

  return (
    <div className="flex shrink-0 flex-col bg-background" style={{ width }}>
      {/* 头部：与「数据库」「注册与配置」两棵树完全同规格（同高度/同标题字号/同按钮尺寸），避免三棵树观感不一致 */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="text-[length:calc(var(--pref-fs)*0.786)] font-semibold uppercase tracking-wider text-muted-foreground">连接</span>
        <div className="ml-auto flex items-center gap-1">
          <button
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title={refreshing ? '正在刷新…' : '刷新'}
            onClick={() => {
              setRefreshing(true);
              void load().finally(() => setRefreshing(false));
            }}
          >
            <span className={`flex ${refreshing ? 'animate-spin' : ''}`}>
              <RefreshIcon />
            </span>
          </button>
          {/* 新建文件夹：树内内联命名 */}
          <button
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            title="新建文件夹"
            aria-label="新建文件夹"
            onClick={() => {
              setCreating(true);
              setNewName('');
            }}
          >
            <FolderPlusIcon />
          </button>
          <button
            className="flex h-6 w-6 items-center justify-center rounded bg-primary text-primary-foreground transition-colors hover:bg-primary/90"
            title={hoverFolderName ? `新建 SSH 连接（归入文件夹「${hoverFolderName}」）` : '新建 SSH 连接'}
            onClick={() =>
              openOverlay({
                kind: 'connection-edit',
                preset: { kind: 'ssh', kindScope: ['ssh'], ...(hoverFolderName ? { group: hoverFolderName } : {}) },
              })
            }
          >
            <PlusIcon />
          </button>
        </div>
      </div>

      {/* 筛选框：按连接名 / 主机过滤（同数据库树「筛选连接」） */}
      <div className="shrink-0 border-b border-border px-2 py-2">
        <div className="flex h-6 items-center gap-2 rounded border border-border bg-background px-2">
          <SearchIcon />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选主机…"
            className="flex-1 bg-transparent text-[length:calc(var(--pref-fs)*0.786)] text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
      </div>

      {/* 新建文件夹内联命名输入（Enter 确认 / Esc 取消） */}
      {creating && (
        <div className="shrink-0 border-b border-border px-2 py-2">
          <div className="flex h-6 items-center gap-1.5 rounded border border-primary bg-background px-2">
            <FolderIcon className="shrink-0 text-primary" />
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitCreate();
                if (e.key === 'Escape') {
                  setCreating(false);
                  setNewName('');
                }
              }}
              onBlur={submitCreate}
              placeholder="文件夹名称，Enter 确认"
              className="flex-1 bg-transparent text-[length:calc(var(--pref-fs)*0.786)] text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>
      )}

      <div
        className="flex-1 overflow-y-auto px-1 py-1 text-[length:calc(var(--pref-fs)*0.857)]"
        onDragOver={(e) => {
          // 拖动连接经过树的空白/分组区域：允许放置 = 移出文件夹
          if (!dragConn) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
        }}
        onDrop={(e) => {
          const id = e.dataTransfer.getData('text/dataroost-conn') || dragConn;
          if (id) void moveToFolder(id, null);
          setDragConn(null);
          setDropFolderId(null);
        }}
      >
        {initialized && sshConns.length === 0 && myFolders.length === 0 && (
          <div className="px-3 py-4 text-[length:calc(var(--pref-fs)*0.786)] text-muted-foreground">
            暂无连接，点击右上「+」新建。
          </div>
        )}

        {/* —— 自定义文件夹（SSH / 堡垒机作用域，不与数据库侧互通）—— */}
        {myFolders.map((f) => {
          const items = sshConns.filter(
            (c) => c.group === f.name && (!filter || c.name.toLowerCase().includes(filter.trim().toLowerCase()) || c.host.toLowerCase().includes(filter.trim().toLowerCase())),
          );
          const renamingThis = renaming?.id === f.id;
          return (
            <div key={f.id}>
              {renamingThis ? (
                /* 重命名内联输入 */
                <div className="flex items-center gap-1.5 px-2 py-1">
                  <FolderIcon className="shrink-0 text-primary" />
                  <input
                    autoFocus
                    value={renaming.name}
                    onChange={(e) => setRenaming({ id: f.id, name: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitRename();
                      if (e.key === 'Escape') setRenaming(null);
                    }}
                    onBlur={submitRename}
                    className="flex-1 rounded border border-primary bg-background px-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.857)] text-foreground outline-none"
                  />
                </div>
              ) : (
                <button
                  onClick={() => toggle(f.id)}
                  onMouseEnter={() => setHoverFolderName(f.name)}
                  onMouseLeave={() => setHoverFolderName((cur) => (cur === f.name ? null : cur))}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setFolderMenu({ folder: f, x: e.clientX, y: e.clientY });
                  }}
                  onDragOver={(e) => {
                    if (!dragConn) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'move';
                    setDropFolderId(f.id);
                  }}
                  onDragLeave={() => setDropFolderId((cur) => (cur === f.id ? null : cur))}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const id = e.dataTransfer.getData('text/dataroost-conn') || dragConn;
                    if (id) void moveToFolder(id, f.id);
                    setDropFolderId(null);
                    setDragConn(null);
                  }}
                  className={`tree-row flex w-full items-center gap-1 pl-2 pr-2 py-[3px] text-left ${hoverFolderName === f.name ? 'bg-secondary' : ''} ${dropFolderId === f.id ? 'ring-1 ring-primary' : ''}`}
                  title="拖动连接到此可归入文件夹；右键：重命名 / 删除"
                >
                  <Chevron open={!collapsed[f.id]} />
                  <FolderIcon className="shrink-0 text-primary" open={!collapsed[f.id]} />
                  <span className="truncate font-medium text-foreground">{f.name}</span>
                  <span className="cnt-pill">{items.length}</span>
                </button>
              )}

              {!collapsed[f.id] &&
                (items.length === 0 ? (
                  <div className="py-0.5 pl-[1.5rem] pr-2 text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">（空）右键连接 → 移动到文件夹</div>
                ) : (
                  items.map((c) => (
                    <ConnectionRow
                      key={c.id}
                      conn={c}
                      active={selectedId === c.id}
                      onSelect={() => selectConn(c)}
                      onToggle={() => void toggleConn(c)}
                      onOpen={() => void openConn(c)}
                      onContextMenu={(x, y) => setMenu({ conn: c, x, y })}
                      onDragState={setDragConn}
                    />
                  ))
                ))}
            </div>
          );
        })}

        {/* —— 未归入文件夹的连接：按环境分组 —— */}
        {groups.map((g) => (
          <div key={g.key}>
            <button onClick={() => toggle(g.key)} className="tree-row flex w-full items-center gap-1 pl-2 pr-2 py-[3px] text-left">
              <Chevron open={!collapsed[g.key]} />
              <EnvIcon env={g.env} />
              <span className="font-medium text-foreground">{g.label}</span>
              <span className="cnt-pill">{g.items.length}</span>
            </button>

            {!collapsed[g.key] &&
              g.items.map((c) => (
                <ConnectionRow
                  key={c.id}
                  conn={c}
                  active={selectedId === c.id}
                  onSelect={() => selectConn(c)}
                  onToggle={() => void toggleConn(c)}
                  onOpen={() => void openConn(c)}
                  onContextMenu={(x, y) => setMenu({ conn: c, x, y })}
                  onDragState={setDragConn}
                />
              ))}
          </div>
        ))}
      </div>

      <div className="statusbar" style={{ height: 26 }}>
        {sshConns.length} 个连接 · {sshConns.filter((c) => c.environment === 'prod').length} 个生产
      </div>

      {/* 连接右键菜单（编辑 / 传输 / SFTP 全屏 / 移动到文件夹 / 删除） */}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.conn)}
          onClose={() => setMenu(null)}
        />
      )}
      {/* 文件夹右键菜单（重命名 / 删除文件夹） */}
      {folderMenu && (
        <ContextMenu
          x={folderMenu.x}
          y={folderMenu.y}
          items={folderMenuItems(folderMenu.folder)}
          onClose={() => setFolderMenu(null)}
        />
      )}
    </div>
  );
}

function ConnectionRow({
  conn,
  active,
  onSelect,
  onToggle,
  onOpen,
  onContextMenu,
  onDragState,
}: {
  conn: ConnectionSummary;
  active: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onOpen: () => void;
  onContextMenu: (x: number, y: number) => void;
  onDragState: (id: string | null) => void;
}) {
  const isDb = conn.kind === 'mysql' || conn.kind === 'postgres';
  return (
    <div
      className={`tree-row flex w-full items-center gap-1.5 py-[3px] pl-[1.5rem] pr-2 ${active ? 'active' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e.clientX, e.clientY);
      }}
      onDoubleClick={isDb ? onOpen : onToggle}
      title={isDb ? '双击打开数据库树' : conn.status === 'connected' ? '双击断开连接' : '双击连接'}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/dataroost-conn', conn.id);
        e.dataTransfer.effectAllowed = 'move';
        onDragState(conn.id);
      }}
      onDragEnd={() => onDragState(null)}
    >
      <button onClick={onSelect} className="flex flex-1 items-center gap-1.5 text-left">
        <span className="w-3 shrink-0" />
        <StatusDot status={conn.status} />
        <KindIcon kind={conn.kind} />
        <span className={conn.environment === 'prod' ? 'text-destructive' : conn.environment === 'staging' ? 'text-warning' : active ? 'text-foreground' : 'text-muted-foreground'}>{conn.name}</span>
        {conn.environment === 'prod' && <span className="shrink-0 rounded-sm bg-destructive/15 px-1 text-[9px] font-semibold leading-4 text-destructive" title="生产环境：写操作请格外谨慎">PROD</span>}
      </button>
    </div>
  );
}

/* —— 分组与图标 —— */
interface Group { key: string; label: string; env: EnvironmentTag; items: ConnectionSummary[]; }

/** 按环境分组（已归入自定义文件夹的连接不重复出现） */
function groupByEnvironment(list: ConnectionSummary[], filter: string, folderedNames: Set<string>): Group[] {
  const kw = filter.trim().toLowerCase();
  const matched = (kw ? list.filter((c) => c.name.toLowerCase().includes(kw) || c.host.toLowerCase().includes(kw)) : list).filter(
    (c) => !c.group || !folderedNames.has(c.group),
  );
  const order: EnvironmentTag[] = ['prod', 'staging', 'dev', 'bastion'];
  return order
    .map((env) => ({ key: env, label: envLabel(env), env, items: matched.filter((c) => c.environment === env) }))
    .filter((g) => g.items.length > 0);
}
function envLabel(env: EnvironmentTag): string {
  return { prod: '生产环境', staging: '预发环境', dev: '开发环境', bastion: '堡垒机' }[env];
}
function Chevron({ open }: { open: boolean }) {
  return (
    <Icon name="caretRight" className={`chev h-3 w-3 text-muted-foreground ${open ? 'open' : ''}`}  />
  );
}
function FolderIcon({ className, open }: { className?: string; open?: boolean }) {
  return (
    <Icon name={open ? 'folderOpen' : 'folder'} className={`h-3.5 w-3.5 ${className ?? ''}`} strokeWidth={1.7} />
  );
}
function EnvIcon({ env }: { env: EnvironmentTag }) {
  const color = env === 'prod' ? 'text-destructive' : env === 'bastion' ? 'text-warning' : 'text-success';
  return (
    <Icon name="folder" className={`h-3.5 w-3.5 shrink-0 ${color}`} strokeWidth={1.7} />
  );
}
/** 连接图标：与数据库树/Nacos 树共用统一单色线性风格，避免各树风格不一 */
function KindIcon({ kind }: { kind: ConnectionSummary['kind'] }) {
  return <TreeConnIcon kind={kind} />;
}
function RefreshIcon() {
  return (
    <Icon name="refresh-4" className="h-3.5 w-3.5"  />
  );
}
function PlusIcon() {
  return (
    <Icon name="plus" className="h-3.5 w-3.5" strokeWidth={2.4} />
  );
}
function FolderPlusIcon() {
  return (
    <Icon name="folder-2" className="h-3.5 w-3.5" strokeWidth={1.8} />
  );
}
function SearchIcon() {
  return (
    <Icon name="search-2" className="h-3 w-3 text-muted-foreground"  />
  );
}
