import { api } from '@renderer/api';
import { pasteConflictDialog } from '@renderer/components/common/ConfirmPaste';

/**
 * 将系统剪贴板里「复制的文件/文件夹」粘贴上传到指定远端目录。
 *
 * - 本地路径经主进程读取（electron.clipboard 的 NSFilenamesPboardType / FileNameW / uri-list）；
 * - 对目标目录已存在的同名项逐个弹冲突对话框（覆盖 / 跳过 / 重命名），支持「应用到全部剩余」；
 * - 与「文件选择器上传 / 拖拽上传」共用同一个冲突处理逻辑 runUploadWithConflict，保证
 *   **任何上传入口在重名时都会询问**，不会静默覆盖；
 * - 调用方通过 hooks 注入连接、目录已有文件名获取、toast/error、刷新回调，做到与具体文件树解耦。
 *
 * @since 0.2.0
 */

export interface PasteHooks {
  /** 当前已连接的 SSH 主机 id */
  connectionId: string;
  /** 获取某远端目录现有的文件名集合（用于冲突判定） */
  getExistingNames: (dir: string) => Promise<string[]>;
  /** 提示信息（开始 / 完成 / 取消） */
  onToast: (msg: string) => void;
  /** 错误信息（单项上传失败不中断整体） */
  onError: (msg: string) => void;
  /** 全部完成后刷新目录（原地刷新，不塌陷） */
  onDone: (dir: string) => void;
}

export interface UploadItem {
  /** 本地绝对路径 */
  path: string;
  /** 文件名（远端落地的基名） */
  name: string;
  /** 是否为目录（目录走 uploadDir 递归上传） */
  isDir: boolean;
}

function localBasename(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/**
 * 由本地路径列表构造 UploadItem[]（逐个判定文件/目录）。
 *
 * 关键：用主进程 probeLocalFile 实际读取 1 字节来验证文件可读，
 * 而不是用 localList 能否列目录来猜测 isDir —— 后者会把照片图库/云盘占位文件
 * 也当成普通文件，直到 fastPut 才报 "please select one of the assets"。
 * 不可读项在此剔除，由调用方通过 onError 明确提示，避免"上传 0 项，失败 1 项"的模糊结果。
 */
export async function itemsFromLocalPaths(
  paths: string[],
  onUnreadable?: (name: string, reason: string) => void,
): Promise<UploadItem[]> {
  const probed = await Promise.all(
    paths.map(async (p) => {
      try {
        const r = await api.probeLocalFile(p);
        return { path: p, name: localBasename(p), isDir: r.isDir, ok: r.ok, error: r.error };
      } catch (e) {
        // 探测本身失败（如旧版 preload 无此 API）：退回旧行为，不阻断上传
        return { path: p, name: localBasename(p), isDir: false, ok: true, error: '' };
      }
    }),
  );
  const items: UploadItem[] = [];
  for (const p of probed) {
    if (!p.ok) {
      onUnreadable?.(p.name, p.error);
      continue;
    }
    items.push({ path: p.path, name: p.name, isDir: p.isDir });
  }
  return items;
}

/**
 * 核心上传流程（所有上传入口共用）：对目标目录已存在的同名项逐个弹冲突对话框，
 * 支持覆盖 / 跳过 / 重命名（含「应用到全部剩余」）。单项失败不中断整体。
 */
export async function runUploadWithConflict(items: UploadItem[], dir: string, hooks: PasteHooks): Promise<void> {
  if (!hooks.connectionId) {
    hooks.onError('请先选择并连上一台 SSH 主机');
    return;
  }
  if (!items.length) return;

  hooks.onToast(`开始上传 ${items.length} 项到 ${dir} …`);

  // 目标目录现有文件名
  let existing = new Set<string>();
  try {
    existing = new Set(await hooks.getExistingNames(dir));
  } catch {
    /* 目录不存在等情况下视为无冲突，直接上传 */
  }

  // applyAll 仅在「覆盖/跳过」时可批量；重命名不支持批量（名称需唯一）
  let applyAll: 'overwrite' | 'skip' | null = null;
  let skipped = 0;
  /** 第一阶段：串行处理冲突对话框，收集最终待上传任务（不在这里 await 上传） */
  const toUpload: { item: UploadItem; remotePath: string }[] = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const conflict = existing.has(it.name);
    let action: 'overwrite' | 'skip' | 'rename' = 'overwrite';
    let newName: string | undefined;

    if (conflict) {
      if (applyAll === 'skip') {
        action = 'skip';
      } else if (applyAll === 'overwrite') {
        action = 'overwrite';
      } else {
        const res = await pasteConflictDialog({
          fileName: it.name,
          isDir: it.isDir,
          remaining: items.length - i - 1,
        });
        if (res === null) {
          hooks.onToast('已取消上传');
          hooks.onDone(dir);
          return;
        }
        action = res.action;
        newName = res.newName;
        if (res.applyAll && res.action !== 'rename') applyAll = res.action as 'overwrite' | 'skip';
      }
    }

    if (action === 'skip') { skipped++; continue; }

    const finalName = action === 'rename' && newName ? newName : it.name;
    toUpload.push({ item: it, remotePath: `${dir === '/' ? '' : dir}/${finalName}` });
    // 选了重命名后，把新名纳入 existing，避免后续同名项误判为仍冲突
    if (action === 'rename' && newName) existing.add(newName);
  }

  /** 第二阶段：并发上传（上限 4，与目录上传 DIR_TRANSFER_CONCURRENCY 一致）。
   *  api.upload 是 ipcRenderer.invoke 会等主进程传完才 resolve，
   *  串行 await 会让多文件一个传完才传下一个；用并发池同时传多个。 */
  const CONCURRENCY = 4;
  let succeeded = 0;
  let failed = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < toUpload.length) {
      const task = toUpload[cursor++];
      const it = task.item;
      const run = it.isDir
        ? api.uploadDir(hooks.connectionId, it.path, task.remotePath)
        : api.upload(hooks.connectionId, it.path, task.remotePath);
      const ok = await run
        .then(() => true)
        .catch((e) => { hooks.onError(`上传失败：${(e as Error).message}`); return false; });
      if (ok) succeeded++; else failed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toUpload.length) }, () => worker()));

  hooks.onDone(dir);
  const parts = [`已上传 ${succeeded} 项`];
  if (failed) parts.push(`失败 ${failed} 项`);
  if (skipped) parts.push(`跳过 ${skipped} 项`);
  hooks.onToast(parts.join('，'));
}

/** 从系统剪贴板读取复制的文件，并经冲突对话框后上传 */
export async function pasteClipboardInto(dir: string, hooks: PasteHooks): Promise<void> {
  if (!hooks.connectionId) {
    hooks.onError('请先选择并连上一台 SSH 主机');
    return;
  }
  const files = await api.clipboardFiles();
  const valid = (files ?? []).filter((p): p is string => typeof p === 'string' && p.length > 0);
  if (!valid.length) {
    hooks.onToast('剪贴板中没有可上传的文件（请先在系统文件管理器里 Ctrl+C 复制文件/文件夹）');
    return;
  }

  const items = await itemsFromLocalPaths(valid, (name, reason) => hooks.onError(`${name}：${reason}`));
  if (!items.length) return;
  await runUploadWithConflict(items, dir, hooks);
}
