import { useEffect, useState, type DragEvent } from 'react';
import { api } from '@renderer/api';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Empty, ErrorBox, Loading } from '@renderer/components/common/States';
import { TransferMini } from '@renderer/components/common/TransferMini';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { Button } from '@renderer/components/ui/button';
import { Icon } from '@renderer/components/common/icons';
import { FileIcon } from '@renderer/components/common/FileIcon';
import type { FileNode } from '@shared/types';
import { ContextMenu, type MenuItem } from '@renderer/components/common/ContextMenu';
import { confirmDialog, promptDialog } from '@renderer/components/common/PromptDialog';
import { isArchive, archiveStem } from '@shared/archive';
import { pasteClipboardInto, runUploadWithConflict, itemsFromLocalPaths, type PasteHooks } from '@renderer/components/workbench/pasteUpload';

/**
 * SFTP 全屏文件管理器（真实实现）。
 *
 * 双栏：左侧真实本地文件系统（`api.localList`），右侧真实远端 SFTP（`api.listDir`，需选一台已连 SSH 主机）。
 * 支持进入目录、刷新，以及真实的「上传 / 下载」（走 sftp，带进度）。
 * 由连接树右键 / SFTP 面板按钮以弹层打开，可预选连接。
 *
 * @since 0.1.0
 */
interface LocalNode { name: string; path: string; isDir: boolean; size: number; modifiedAt: string }

const fmtSize = (n: number) => (!n ? '0B' : n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)}K` : `${(n / 1024 / 1024).toFixed(1)}M`);

/** 由路径取父目录（根返回根） */
function parentOf(p: string): string {
  const n = (p || '/').startsWith('/') ? p : p; // 远端统一 / 分隔
  if (n === '/' || n === '' ) return '/';
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
}

/** 点击式面包屑路径条（Finder / VS Code 风）：根 + 每一级可点跳转 */
function Breadcrumb({ path, onCrumb }: { path: string; onCrumb: (p: string) => void }) {
  const rawSegs = path.split(/[\\/]/).filter(Boolean);
  // 首段若形如 C: 视为盘符根（Windows 本地路径）
  const isDrive = /^[A-Za-z]:$/.test(rawSegs[0] ?? '');
  let acc = isDrive ? rawSegs[0] : '';
  const crumbs: { label: string; path: string }[] = [];
  if (isDrive) {
    crumbs.push({ label: rawSegs[0], path: rawSegs[0] });
    for (let i = 1; i < rawSegs.length; i++) {
      acc += '\\' + rawSegs[i];
      crumbs.push({ label: rawSegs[i], path: acc });
    }
  } else {
    for (const s of rawSegs) {
      acc += '/' + s;
      crumbs.push({ label: s, path: acc });
    }
  }
  return (
    <div className="flex items-center gap-0.5 overflow-x-auto border-b border-border bg-muted/30 px-3 py-1 text-[11px] mono text-muted-foreground">
      <button className="shrink-0 rounded px-1 py-0.5 hover:bg-secondary hover:text-foreground" onClick={() => onCrumb(isDrive ? crumbs[0]?.path ?? path : '/')}>根</button>
      {crumbs.map((c) => (
        <span key={c.path} className="flex shrink-0 items-center gap-0.5">
          <span className="text-border">/</span>
          <button className="rounded px-1 py-0.5 hover:bg-secondary hover:text-foreground" onClick={() => onCrumb(c.path)}>{c.label}</button>
        </span>
      ))}
    </div>
  );
}

export function SftpFullscreenScreen({ initialConnectionId }: { initialConnectionId?: string }) {
  const [connId, setConnId] = useState<string | null>(initialConnectionId ?? null);
  const [localDir, setLocalDir] = useState('C:\\');
  const [remoteDir, setRemoteDir] = useState('/');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 远端面板刷新计数（上传完成后自增，触发重新列目录） */
  const [remoteTick, setRemoteTick] = useState(0);
  /** 粘贴上传的提示信息（开始 / 完成 / 取消） */
  const [notice, setNotice] = useState<string | null>(null);

  /** 构造上传所用的 hooks（冲突判定 + 提示/错误/刷新回调），各上传入口共用 */
  const makeUploadHooks = (): PasteHooks => ({
    connectionId: connId!,
    getExistingNames: (d) => api.listDir(connId!, d).then((l) => l.filter((n) => n.name !== '.' && n.name !== '..').map((n) => n.name)),
    onToast: (msg) => setNotice(msg),
    onError: (msg) => setError(msg),
    onDone: (d) => {
      setRemoteTick((v) => v + 1);
      window.dispatchEvent(new CustomEvent('dataroost:sftp-refresh', { detail: connId! }));
      void d;
    },
  });

  /** 从系统剪贴板粘贴上传到远端目录（Ctrl+V / 工具栏按钮）：同名冲突逐条询问 */
  const handlePaste = (dir: string) => {
    if (!connId) { setError('请先选择并连上一台 SSH 主机'); return; }
    void pasteClipboardInto(dir, makeUploadHooks());
  };

  /**
   * 全屏管理器是模态层：在此监听全局 Ctrl+V / Cmd+V，保证「本地复制 → 远端粘贴」上传
   * 无论焦点在哪个子元素都能触发（不再依赖先点进文件列表）。
   * 输入框 / 文本域 / 可编辑元素内粘贴文本时不拦截（避免吞掉路径粘贴）。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V'))) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || (t as HTMLElement).isContentEditable)) return;
      if (!connId) return;
      e.preventDefault();
      void handlePaste(remoteDir);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // handlePaste 仅依赖 connId / remoteDir，二者变化时重新绑定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteDir, connId]);

  const pickLocalDir = async () => {
    const p = await api.openDialog({ kind: 'folder', title: '选择本地目录' });
    if (p) setLocalDir(p);
  };
  const pickRemoteDir = async () => {
    const p = await api.openDialog({ kind: 'folder', title: '选择远端目录（需手工输入）' });
    if (p) setRemoteDir(p);
  };

  const upload = async (local: LocalNode) => {
    if (!connId) { setError('请先选择并连上一台 SSH 主机'); return; }
    setBusy('upload'); setError(null);
    try {
      const items = await itemsFromLocalPaths([local.path]);
      await runUploadWithConflict(items, remoteDir, makeUploadHooks());
    } finally {
      setBusy(null);
    }
  };
  const download = async (remote: FileNode) => {
    if (!connId) { setError('请先选择并连上一台 SSH 主机'); return; }
    const save = await api.openDialog({ kind: 'save', title: '下载另存为', defaultPath: remote.name });
    if (!save) return;
    setBusy('download'); setError(null);
    try {
      await api.download(connId, remote.path, save);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** 把拖入的本机文件/目录上传到指定远端目录（重名时弹冲突对话框） */
  const dropUpload = async (files: File[], targetDir: string) => {
    if (!connId) { setError('请先选择并连上一台 SSH 主机'); return; }
    setBusy('upload'); setError(null);
    try {
      const paths = files.map((f) => api.pathForFile(f)).filter((p): p is string => typeof p === 'string' && p.length > 0);
      if (!paths.length) {
        setError('无法获取拖入文件的本地路径：请从访达（Finder）拖入文件，不要从照片 App / 云盘拖入。');
        return;
      }
      const items = await itemsFromLocalPaths(paths, (name, reason) => setError(`${name}：${reason}`));
      if (!items.length) return;
      await runUploadWithConflict(items, targetDir, makeUploadHooks());
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="SFTP 文件管理器"
        actions={
          <>
            <ConnectionPicker kind={['ssh', 'bastion']} value={connId} onChange={setConnId} placeholder="选择 SSH 主机…" />
            <Button variant="outline" size="sm" disabled={busy === 'upload'} onClick={() => void pickLocalDir()}>选择本地目录</Button>
            <Button variant="outline" size="sm" disabled={busy === 'download'} onClick={() => void pickRemoteDir()}>选择远端目录</Button>
            <Button variant="outline" size="sm" disabled={!connId} onClick={() => void handlePaste(remoteDir)}>粘贴上传</Button>
          </>
        }
      />
      {error && <ErrorBox message={error} />}
      {notice && (
        <div className="flex shrink-0 cursor-pointer items-center gap-2 border-b border-border px-3 py-1.5 text-[11px] text-foreground" onClick={() => setNotice(null)} title="点击关闭">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
          <span className="flex-1 truncate">{notice}</span>
          <Icon name="close" className="h-3 w-3 shrink-0 text-muted-foreground hover:text-foreground" />
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <LocalPane dir={localDir} onNavigate={setLocalDir} onUpload={upload} />
        {connId ? (
          <RemotePane connId={connId} dir={remoteDir} onNavigate={setRemoteDir} onDownload={download} onDropUpload={dropUpload} onToast={setNotice} reloadTick={remoteTick} />
        ) : (
          <div className="flex flex-1 flex-col border-l border-border bg-background">
            <Empty text="选择一台已连接的 SSH / 堡垒机主机，即可在右侧浏览真实远端文件系统。" />
          </div>
        )}
      </div>
      <TransferMini />
    </div>
  );
}

function LocalPane({ dir, onNavigate, onUpload }: { dir: string; onNavigate: (p: string) => void; onUpload: (n: LocalNode) => void }) {
  const [nodes, setNodes] = useState<LocalNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    api.localList(dir)
      .then((l) => alive && setNodes(l))
      .catch((e) => alive && setError((e as Error).message))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [dir]);

  return (
    <div className="flex min-w-0 flex-1 flex-col border-r border-border bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="text-sm font-semibold text-foreground">本地</span>
        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{nodes.length} 项</span>
      </div>
      <Breadcrumb path={dir} onCrumb={onNavigate} />
      {loading && <Loading text="读取本地目录…" />}
      {error && <ErrorBox message={error} />}
      <div className="flex-1 overflow-y-auto py-1 text-[12px] mono">
        {!loading && !error && nodes.map((n) => (
          <div key={n.path} className="flex items-center gap-2 px-3 py-1 hover:bg-secondary">
            <button className="flex flex-1 items-center gap-2 text-left" onClick={() => n.isDir && onNavigate(n.path)}>
              <FileIcon name={n.name} isDir={n.isDir} className="h-4 w-4" />
              <span className={n.isDir ? 'font-medium text-foreground' : 'text-foreground'}>{n.name}</span>
              {!n.isDir && <span className="ml-auto text-[10px] text-muted-foreground">{fmtSize(n.size)}</span>}
            </button>
            {!n.isDir && (
              <button className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-primary" onClick={() => void onUpload(n)} title="上传">
                <Icon name="upload" className="h-3 w-3" strokeWidth={1.8} />
              </button>
            )}
          </div>
        ))}
        {!loading && !error && nodes.length === 0 && <div className="px-3 py-4 text-[11px] text-muted-foreground">空目录</div>}
      </div>
    </div>
  );
}

function RemotePane({ connId, dir, onNavigate, onDownload, onDropUpload, onToast, reloadTick = 0 }: { connId: string; dir: string; onNavigate: (p: string) => void; onDownload: (n: FileNode) => void; onDropUpload: (files: File[], targetDir: string) => void; onToast: (msg: string) => void; reloadTick?: number }) {
  const [nodes, setNodes] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  /** 拖拽悬停时高亮的「目标目录」路径（行级高亮，不遮挡文件列表） */
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  /** 右键菜单目标节点 + 坐标（null = 关闭） */
  const [menu, setMenu] = useState<{ node: FileNode; x: number; y: number } | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    api.listDir(connId, dir)
      .then((l) => alive && setNodes(l))
      .catch((e) => alive && setError((e as Error).message))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [connId, dir, reloadTick]);

  const reloadDir = (d: string) => {
    if (d !== dir) { onNavigate(d); return; }
    // 同目录：重新拉取（reloadTick 自增由父级处理，这里直接重列并过滤根节点）
    setLoading(true); setError(null);
    api.listDir(connId, d).then((l) => setNodes(l)).catch((e) => setError((e as Error).message)).finally(() => setLoading(false));
  };
  /** 远端解压：解压到压缩包所在目录 */
  const extractHere = async (n: FileNode) => {
    setError(null);
    try {
      await api.extractArchive(connId, n.path);
      reloadDir(parentOf(n.path));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  /** 远端解压：解压到同名新文件夹 */
  const extractToNewFolder = async (n: FileNode) => {
    const defaultName = archiveStem(n.name) || n.name;
    const name = await promptDialog({ title: `解压到新文件夹：${n.name}`, value: defaultName, okText: '解压' });
    if (!name) return;
    const dest = `${parentOf(n.path)}/${name}`;
    setError(null);
    try {
      await api.extractArchive(connId, n.path, dest);
      reloadDir(parentOf(n.path));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const copyPath = (n: FileNode) => { void navigator.clipboard.writeText(n.path); };

  /** 删除文件 / 目录（目录递归）。确认后下发 remove 并刷新父目录。 */
  const doDelete = async (n: FileNode) => {
    if (!connId) return;
    const rec = n.type === 'dir';
    const ok = await confirmDialog({
      title: `确认删除${rec ? '目录（含其中全部内容）' : '文件'}？`,
      description: n.path,
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    console.info('[DataRoost][sftp] delete requested:', n.path);
    setError(null);
    try {
      await api.remove(connId, n.path, true);
      onToast(`已删除：${n.path}`);
      reloadDir(parentOf(n.path));
    } catch (e) {
      setError(`删除失败：${(e as Error).message}`);
    }
  };
  /** 重命名（同目录内）。 */
  const doRename = async (n: FileNode) => {
    if (!connId) return;
    const name = await promptDialog({ title: `重命名：${n.name}`, value: n.name, okText: '重命名' });
    if (!name || name === n.name) return;
    setError(null);
    try {
      await api.rename(connId, n.path, `${parentOf(n.path)}/${name}`);
      reloadDir(parentOf(n.path));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  /** 在当前目录新建文件夹 / 文件。 */
  const newHere = async (kind: 'dir' | 'file') => {
    if (!connId) return;
    const isDir = kind === 'dir';
    const name = await promptDialog({ title: isDir ? '新建文件夹' : '新建文件', value: isDir ? 'new-folder' : 'new-file.txt' });
    if (!name) return;
    const target = `${dir === '/' ? '' : dir}/${name}`;
    setError(null);
    try {
      if (isDir) await api.mkdir(connId, target);
      else await api.touch(connId, target);
      reloadDir(dir);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** 右键菜单项（新建 / 下载 / 解压 / 复制路径 / 重命名 / 删除） */
  const menuItemsFor = (n: FileNode): MenuItem[] => [
    {
      label: '新建',
      children: [
        { label: '新建文件夹', onClick: () => void newHere('dir') },
        { label: '新建文件', onClick: () => void newHere('file') },
      ],
    },
    { label: '下载', onClick: () => void onDownload(n), disabled: n.type !== 'file' },
    {
      label: '解压',
      children: [
        { label: '解压到当前目录', onClick: () => void extractHere(n) },
        { label: '解压到新文件夹…', onClick: () => void extractToNewFolder(n) },
      ],
      disabled: n.type !== 'file' || !isArchive(n.name),
    },
    { label: '复制路径', onClick: () => copyPath(n) },
    { label: '复制名称', onClick: () => { void navigator.clipboard.writeText(n.name); } },
    { label: '重命名…', onClick: () => void doRename(n) },
    { separator: true, label: '' },
    { label: '删除', danger: true, onClick: () => void doDelete(n) },
  ];

  /** 行级拖拽悬停：目录→自身，文件→其父目录 */
  const onRowDragOver = (e: DragEvent, n: FileNode) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(true);
    setDropTarget(n.type === 'dir' ? n.path : parentOf(n.path));
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="text-sm font-semibold text-foreground">远端</span>
        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{nodes.length} 项</span>
      </div>
      <Breadcrumb path={dir} onCrumb={onNavigate} />
      {loading && <Loading text="读取远端目录…" />}
      {error && <ErrorBox message={error} onRetry={() => onNavigate(dir)} />}
      <div
        className="relative flex-1 overflow-y-auto py-1 text-[12px] mono"
        onDragOver={(e) => {
          // 仅接受本机文件拖入（树内移动走侧栏树）；阻止默认以允许 drop
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragging(false);
            setDropTarget(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const target = dropTarget ?? dir;
          setDropTarget(null);
          const files = Array.from(e.dataTransfer.files);
          if (files.length) void onDropUpload(files, target);
        }}
      >
        {!loading && !error && nodes.map((n) => {
          const isDropTarget = dragging && dropTarget === (n.type === 'dir' ? n.path : parentOf(n.path));
          return (
            <div
              key={n.path}
              className={`flex items-center gap-2 px-3 py-1 hover:bg-secondary ${isDropTarget ? 'bg-primary/10 ring-1 ring-inset ring-primary/50' : ''}`}
              onDragOver={(e) => onRowDragOver(e, n)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ node: n, x: e.clientX, y: e.clientY });
              }}
            >
              <button className="flex flex-1 items-center gap-2 text-left" onClick={() => n.type === 'dir' && onNavigate(n.path)}>
                <FileIcon name={n.name} isDir={n.type === 'dir'} className="h-4 w-4" />
                <span className={n.type === 'dir' ? 'font-medium text-foreground' : 'text-foreground'}>{n.name}</span>
                {n.type === 'file' && <span className="ml-auto text-[10px] text-muted-foreground">{fmtSize(n.size)}</span>}
              </button>
              {n.type === 'file' && (
                <button className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-primary" onClick={() => void onDownload(n)} title="下载">
                  <Icon name="download" className="h-3 w-3" strokeWidth={1.8} />
                </button>
              )}
            </div>
          );
        })}
        {!loading && !error && nodes.length === 0 && <div className="px-3 py-4 text-[11px] text-muted-foreground">空目录</div>}
        {/* 拖拽放置提示：非遮挡式小条（右下角），明确目标目录且不挡住文件列表 */}
        {dragging && (
          <div className="pointer-events-none absolute bottom-3 right-3 z-20 flex items-center gap-1.5 rounded-full border border-border bg-background/95 px-3 py-1.5 text-[11px] text-foreground shadow-sm backdrop-blur-sm">
            <Icon name="upload" className="h-3 w-3 text-primary" strokeWidth={1.8} />
            <span className="mono">松手以上传到 {dropTarget ?? dir}</span>
          </div>
        )}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItemsFor(menu.node)} onClose={() => setMenu(null)} />}
    </div>
  );
}
