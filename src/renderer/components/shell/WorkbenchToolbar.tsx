import { useEffect, useRef, useState } from 'react';
import { useConnections } from '@renderer/store/connectionStore';
import { useAppStore } from '@renderer/store/appStore';
import { api } from '@renderer/api';
import { Icon } from '@renderer/components/common/icons';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';

/**
 * 工作台工具栏 —— 渲染在标题栏（TitleBar）中间，不再单独占一栏。
 *
 * 采用「模式感知菜单栏」：DB / SSH 两种模式下，各菜单的下拉内容随当前模式联动，
 * 仅保留系统真实具备的动作（不虚构功能）：
 *   - 运行 / 终端：新建查询 / 新建连接（DB）；打开终端 / 新建主机（SSH）
 *   - 工具：用户 / 结构同步 / 数据传输 / 导入 / 导出（DB）
 *   - 视图：切换 数据库 / SSH 侧栏、刷新连接树、AI 助手、连接-断开
 *   - AI：切换右侧 AI 助手侧栏
 *   - 帮助：关于、键盘快捷键
 *
 * 状态全部来自 store（connections / wbSidebar / treeQueryCtx），与工作台解耦；
 * 窗口控制按钮由 TitleBar 自管理。
 *
 * @since 0.4.0
 */
export function WorkbenchToolbar() {
  const connections = useConnections((s) => s.connections);
  const selectedId = useConnections((s) => s.selectedId);
  const setStatus = useConnections((s) => s.setStatus);

  const wbSidebar = useAppStore((s) => s.wbSidebar);
  const setWbSidebar = useAppStore((s) => s.setWbSidebar);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const setInfo = useAppStore((s) => s.setInfo);
  const info = useAppStore((s) => s.info);
  const treeQueryCtx = useAppStore((s) => s.treeQueryCtx);
  const openDbTab = useAppStore((s) => s.openDbTab);
  const aiSidebarOpen = useAppStore((s) => s.aiSidebarOpen);
  const toggleAiSidebar = useAppStore((s) => s.toggleAiSidebar);
  const setAiPrefill = useAppStore((s) => s.setAiPrefill);

  const selected = connections.find((c) => c.id === selectedId) ?? null;

  const [open, setOpen] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const newConnection = (kind: 'mysql' | 'ssh') =>
    openOverlay({
      kind: 'connection-edit',
      preset: kind === 'ssh' ? { kind: 'ssh', kindScope: ['ssh'] } : { kind: 'mysql', kindScope: ['mysql', 'postgres', 'oracle', 'redis'] },
    });

  const newQuery = () => {
    const ctxConn = treeQueryCtx ? connections.find((c) => c.id === treeQueryCtx.connId) : null;
    const conn =
      (ctxConn && (ctxConn.kind === 'mysql' || ctxConn.kind === 'postgres' || ctxConn.kind === 'oracle') ? ctxConn : null) ??
      (selected && (selected.kind === 'mysql' || selected.kind === 'postgres' || selected.kind === 'oracle') ? selected : null);
    if (!conn || conn.status !== 'connected') {
      setInfo('请先在左侧连接导航器选中一个已连接的数据库（MySQL / PostgreSQL / Oracle），再新建查询。');
      return;
    }
    const ctx = treeQueryCtx && treeQueryCtx.connId === conn.id ? treeQueryCtx : null;
    const pgDb = ctx && conn.kind === 'postgres' ? ctx.db : undefined;
    const mysqlDb = ctx && conn.kind === 'mysql' ? ctx.db : undefined;
    const oraSchema = ctx && conn.kind === 'oracle' ? ctx.schema : undefined;
    const dbLabel = pgDb ?? mysqlDb ?? oraSchema;
    openDbTab({
      id: `q:${conn.id}:${Date.now()}`,
      connId: conn.id,
      type: 'query',
      title: dbLabel ? `查询 ${conn.name} · ${dbLabel}` : `查询 ${conn.name}`,
      db: mysqlDb ?? oraSchema,
      pgDb,
    });
  };

  const openUsers = () => {
    const conn = selected && (selected.kind === 'mysql' || selected.kind === 'postgres' || selected.kind === 'oracle') ? selected : null;
    if (!conn || conn.status !== 'connected') {
      setInfo('请先选中一个已连接的数据库，再打开「用户」。');
      return;
    }
    openDbTab({ id: `users:${conn.id}`, connId: conn.id, type: 'users', title: '用户' });
  };

  const toggleSelectedConn = async () => {
    if (!selected) return;
    if (selected.status === 'connected') {
      await api.disconnect(selected.id).catch(() => undefined);
      setStatus(selected.id, 'disconnected');
    } else {
      setStatus(selected.id, 'connecting');
      try {
        await api.connect(selected.id);
      } catch {
        setStatus(selected.id, 'error');
      }
    }
  };

  const refreshTree = () => window.dispatchEvent(new Event('dataroost:refresh-tree'));
  const openTransfer = () => openOverlay({ kind: 'transfer', connectionId: selectedId ?? undefined });
  const openDiff = () => openOverlay({ kind: 'diff', connectionId: selectedId ?? undefined });
  const openTerminalForSelected = () => {
    const c = selected && (selected.kind === 'ssh' || selected.kind === 'bastion') ? selected : null;
    if (!c) {
      setInfo('请先在左侧导航器选中一个 SSH / 堡垒机主机，再打开命令列界面。');
      return;
    }
    useAppStore.getState().openTerminal(c.id);
  };

  const isDb = wbSidebar === 'db';
  const isNacos = wbSidebar === 'nacos';
  const close = () => setOpen(null);

  /** Nacos 模式下优先用选中的 Nacos 连接，否则取列表中第一个 Nacos 连接 */
  const nacosConn =
    (selected && selected.kind === 'nacos' ? selected : null) ??
    connections.find((c) => c.kind === 'nacos') ??
    null;

  const openNacosConsole = () => {
    const c = nacosConn;
    if (!c) {
      setInfo('请先在左侧「注册与配置」选择（或新建）一个 Nacos 连接，再打开控制台。');
      return;
    }
    void api.openExternal(`http://${c.host}:${c.port}/nacos`);
  };
  const newNacosConfig = () => {
    const c = nacosConn;
    if (!c) {
      setInfo('请先在左侧「注册与配置」选择（或新建）一个 Nacos 连接，再新建配置。');
      return;
    }
    useAppStore.getState().openNacosTab(c.id, c.name);
    window.dispatchEvent(new Event('dataroost:nacos-new-config'));
  };
  const refreshNacos = () => window.dispatchEvent(new Event('dataroost:nacos-refresh'));
  const openNacosSync = () => window.dispatchEvent(new Event('dataroost:nacos-sync'));
  const toggle = (id: string) => setOpen((o) => (o === id ? null : id));

  return (
    <div ref={ref} className="flex items-center gap-0.5">
      {/* 运行 / 终端：模式相关 */}
      <div className="relative">
        <MenuBtn active={open === 'run'} onClick={() => toggle('run')}>
          <span>{isDb ? '运行' : '终端'}</span>
          <Caret />
        </MenuBtn>
        {open === 'run' && (
          <Dropdown>
            {isDb ? (
              <>
                <Item icon={<SqlGlyph />} label="新建查询" onClick={() => { newQuery(); close(); }} />
                <Item icon={<PlusIcon />} label="新建连接" onClick={() => { newConnection('mysql'); close(); }} />
              </>
            ) : isNacos ? (
              <>
                <Item icon={<PlusIcon />} label="新建配置" onClick={() => { newNacosConfig(); close(); }} />
                <Item icon={<GlobeGlyph />} label="打开控制台" onClick={() => { openNacosConsole(); close(); }} />
              </>
            ) : (
              <>
                <Item icon={<TermGlyph />} label="打开终端" onClick={() => { openTerminalForSelected(); close(); }} />
                <Item icon={<PlusIcon />} label="新建主机" onClick={() => { newConnection('ssh'); close(); }} />
              </>
            )}
          </Dropdown>
        )}
      </div>

      {/* 工具 */}
      <div className="relative">
        <MenuBtn active={open === 'tools'} onClick={() => toggle('tools')}>
          <span>工具</span>
          <Caret />
        </MenuBtn>
        {open === 'tools' && (
          <Dropdown>
            {isDb ? (
              <>
                <Item icon={<UsersGlyph />} label="用户管理" onClick={() => { openUsers(); close(); }} />
                <Item icon={<DiffGlyph />} label="结构同步" onClick={() => { openDiff(); close(); }} />
                <Item icon={<DiffGlyph />} label="数据对比" onClick={() => { openOverlay({ kind: 'data-diff', connectionId: selectedId ?? undefined }); close(); }} />
                <Item icon={<DiffGlyph />} label="全局搜索" onClick={() => { openOverlay({ kind: 'global-search', connectionId: selectedId ?? undefined }); close(); }} />
                <Item icon={<DiffGlyph />} label="审计日志" onClick={() => { openOverlay({ kind: 'audit' }); close(); }} />
                <Item icon={<DiffGlyph />} label="服务器监控" onClick={() => { openOverlay({ kind: 'monitor', connectionId: selectedId ?? undefined }); close(); }} />
                <Item icon={<DiffGlyph />} label="ER 关系图" onClick={() => { openOverlay({ kind: 'er-diagram', connectionId: selectedId ?? undefined }); close(); }} />
                <Item icon={<TransferGlyph />} label="数据传输" onClick={() => { openTransfer(); close(); }} />
                <Item icon={<ImportGlyph />} label="导入向导" onClick={() => { openOverlay({ kind: 'import', connectionId: selectedId ?? undefined }); close(); }} />
                <Item icon={<ExportGlyph />} label="整库转储" onClick={() => { openOverlay({ kind: 'dump', connectionId: selectedId ?? undefined }); close(); }} />
              </>
            ) : isNacos ? (
              <>
                <Item icon={<RefreshIcon />} label="刷新配置" onClick={() => { refreshNacos(); close(); }} />
                <Item icon={<SyncGlyph />} label="配置同步" onClick={() => { openNacosSync(); close(); }} />
              </>
            ) : (
              <Item icon={<RefreshIcon />} label="刷新连接树" onClick={() => { refreshTree(); close(); }} />
            )}
          </Dropdown>
        )}
      </div>

      {/* 视图 */}
      <div className="relative">
        <MenuBtn active={open === 'view'} onClick={() => toggle('view')}>
          <span>视图</span>
          <Caret />
        </MenuBtn>
        {open === 'view' && (
          <Dropdown>
            <Item icon={<DbGlyph />} label="数据库侧栏" onClick={() => { setWbSidebar('db'); close(); }} />
            <Item icon={<SshGlyph />} label="SSH 侧栏" onClick={() => { setWbSidebar('ssh'); close(); }} />
            <Item icon={<NacosGlyph />} label="注册与配置侧栏" active={isNacos} onClick={() => { setWbSidebar('nacos'); close(); }} />
            <Divider />
            <Item icon={<RefreshIcon />} label="刷新连接树" onClick={() => { refreshTree(); close(); }} />
            <Item icon={<SparkIcon />} label={aiSidebarOpen ? '关闭 AI 助手' : '打开 AI 助手'} onClick={() => { toggleAiSidebar(); close(); }} />
            {selected && (
              <Item
                icon={selected.status === 'connected' ? <DisconnectGlyph /> : <ConnectGlyph />}
                label={selected.status === 'connected' ? '断开连接' : '连接'}
                onClick={() => { void toggleSelectedConn(); close(); }}
              />
            )}
          </Dropdown>
        )}
      </div>

      {/* AI：下拉菜单（切换侧栏 / 生成 SQL / 解释 / 优化） */}
      <div className="relative">
        <MenuBtn active={open === 'ai'} onClick={() => toggle('ai')}>
          <span>AI</span>
          <Caret />
        </MenuBtn>
        {open === 'ai' && (
          <Dropdown>
            <Item
              label="AI 助手面板"
              kbd="Ctrl+Shift+A"
              onClick={() => { toggleAiSidebar(); close(); }}
            />
            {/* SQL 相关动作仅数据库模式提供（SSH 模式下没有 SQL 上下文） */}
            {isDb && (
              <>
                <Divider />
                <Item
                  label="生成 SQL…"
                  onClick={() => { useAppStore.getState().toggleAiSidebar(true); setAiPrefill('请帮我生成一条 SQL：'); close(); }}
                />
                <Item
                  label="解释这条 SQL"
                  onClick={() => { useAppStore.getState().toggleAiSidebar(true); setAiPrefill('请解释这条 SQL 的含义与执行逻辑：'); close(); }}
                />
                <Item
                  label="优化建议"
                  onClick={() => { useAppStore.getState().toggleAiSidebar(true); setAiPrefill('请对这条 SQL 给出优化建议：'); close(); }}
                />
              </>
            )}
          </Dropdown>
        )}
      </div>

      {/* 帮助 */}
      <div className="relative">
        <MenuBtn active={open === 'help'} onClick={() => toggle('help')}>
          <span>帮助</span>
          <Caret />
        </MenuBtn>
        {open === 'help' && (
          <Dropdown>
            <Item icon={<InfoGlyph />} label="关于 DataRoost" onClick={() => { openOverlay({ kind: 'about' }); close(); }} />
            <Item icon={<KeyGlyph />} label="键盘快捷键" onClick={() => { setInfo('常用快捷键：Ctrl/⌘+Enter 执行查询、Ctrl/⌘+Shift+Enter 脚本运行、Ctrl+` 打开终端。'); close(); }} />
          </Dropdown>
        )}
      </div>

      {info && <InfoModal />}
    </div>
  );
}

/* —— 菜单栏内部件 —— */
function MenuBtn({ active, onClick, children }: { active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`flex h-7 items-center gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground ${
        active ? 'bg-secondary text-foreground' : ''
      }`}
    >
      {children}
    </button>
  );
}
function Dropdown({ children }: { children: React.ReactNode }) {
  return (
    <div className="absolute top-full left-0 z-50 mt-1 min-w-[184px] rounded-md border border-border bg-popover p-1 shadow-lg">
      {children}
    </div>
  );
}
function Item({ icon, label, kbd, active, onClick }: { icon?: React.ReactNode; label: string; kbd?: string; active?: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-[12px] transition-colors ${
        active ? 'bg-secondary text-foreground' : 'text-foreground hover:bg-secondary'
      }`}
    >
      {icon && <span className="text-primary">{icon}</span>}
      <span>{label}</span>
      {active && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-primary" />}
      {kbd && <span className="ml-auto rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{kbd}</span>}
    </button>
  );
}
function Divider() {
  return <div className="my-1 h-px bg-border" />;
}
function Caret() {
  return <span className="text-[8px] text-muted-foreground">▼</span>;
}

/** 轻提示弹窗：shadcn Dialog，点遮罩或确定关闭 */
function InfoModal() {
  const info = useAppStore((s) => s.info);
  const setInfo = useAppStore((s) => s.setInfo);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) setInfo(null); }}>
      <DialogContent className="max-w-[380px]">
        <DialogHeader>
          <DialogTitle className="text-[length:var(--fs-body)]">提示</DialogTitle>
          <DialogDescription className="text-[12px] leading-relaxed">{info}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button size="sm" className="h-7 text-[11px]" onClick={() => setInfo(null)}>
            确定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* —— 图标（内联，保持组件自包含）—— */
function PlusIcon() {
  return <Icon name="plus" className="h-4 w-4"  />;
}
function SqlGlyph() {
  return <Icon name="menu" className="h-4 w-4" strokeWidth={1.8} />;
}
function UsersGlyph() {
  return <Icon name="user" className="h-4 w-4" strokeWidth={1.7} />;
}
function TransferGlyph() {
  return <Icon name="redirect" className="h-4 w-4" strokeWidth={1.7} />;
}
function DiffGlyph() {
  return <Icon name="moveH" className="h-4 w-4" strokeWidth={1.7} />;
}
function ImportGlyph() {
  return <Icon name="arrowDown" className="h-4 w-4" strokeWidth={1.7} />;
}
function ExportGlyph() {
  return <Icon name="arrowUp" className="h-4 w-4" strokeWidth={1.7} />;
}
function RefreshIcon() {
  return <Icon name="refresh-4" className="h-4 w-4"  />;
}
function ConnectGlyph() {
  return <Icon name="arrowRight" className="h-4 w-4" strokeWidth={1.8} />;
}
function DisconnectGlyph() {
  return <Icon name="arrowLeft" className="h-4 w-4" strokeWidth={1.8} />;
}
function TermGlyph() {
  return <Icon name="terminal" className="h-4 w-4" strokeWidth={1.7} />;
}
function DbGlyph() {
  return <Icon name="database" className="h-4 w-4" strokeWidth={1.7} />;
}
function NacosGlyph() {
  return <Icon name="settings" className="h-4 w-4" strokeWidth={1.7} />;
}
function GlobeGlyph() {
  return <Icon name="globe" className="h-4 w-4" strokeWidth={1.7} />;
}
function SyncGlyph() {
  return <Icon name="sync" className="h-4 w-4" strokeWidth={1.7} />;
}
function SshGlyph() {
  return <Icon name="terminal" className="h-4 w-4" strokeWidth={1.7} />;
}
function InfoGlyph() {
  return <Icon name="info" className="h-4 w-4" strokeWidth={1.8} />;
}
function KeyGlyph() {
  return <Icon name="key-2" className="h-4 w-4" strokeWidth={1.7} />;
}
function SparkIcon() {
  return (
    <Icon name="sparkles" className="h-4 w-4" strokeWidth={1.8} />
  );
}
