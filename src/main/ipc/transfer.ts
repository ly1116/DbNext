import { handle } from './_shared';
import { pushToRenderer } from './transport';
import { IPC } from '@shared/ipc-channels';
import type { TransferTask, TransferDirection } from '@shared/types';
import {
  upload, download, uploadDir, downloadDir,
  TransferCancelledError, abortSftp, type TransferCtl,
} from '../services/transfer.service';

/**
 * 文件/目录传输 IPC 通道（真实 sftp，带进度推送 + 取消 + 清理）。
 * 传输任务表与取消令牌内聚于此，供 TRANSFER_LIST 快照读取。
 */

/** 传输任务表（用于 transfer:list 快照） */
const transfers = new Map<string, TransferTask>();
/** 取消令牌表：每个任务一个 { cancelled, sfps, streams }，取消时 abort sftp + destroy 全部流 */
interface CancelState {
  cancelled: boolean;
  sfps: Set<import('ssh2').SFTPWrapper>;
  streams: Set<{ destroy: () => void }>;
}
const cancels = new Map<string, CancelState>();

export function registerTransferIpc(): void {
  let transferSeq = 0;
  /**
   * 通用任务登记 + 进度推送（文件/目录上传下载共用）。
   * run 同时收到进度回调与取消令牌；进度回调负责更新任务表并推送事件。
   */
  const trackTransfer = (
    direction: TransferDirection,
    remotePath: string,
    localPath: string,
    connId: string,
    isDir: boolean,
    run: (
      onProgress: (transferred: number, total: number) => void,
      ctl: TransferCtl,
    ) => Promise<{ id: string; total: number }>,
  ) => {
    // id 在任务开始前就生成：并行多任务时进度事件各自携带稳定 id，前端才能逐条展示
    const id = `xf-${Date.now().toString(36)}-${++transferSeq}`;
    const t: TransferTask = {
      id, connId, remotePath, localPath, direction, isDir,
      total: 0, transferred: 0, status: 'active', startedAt: Date.now(),
    };
    transfers.set(id, t);
    const state: CancelState = { cancelled: false, sfps: new Set(), streams: new Set() };
    cancels.set(id, state);
    const ctl: TransferCtl = {
      cancelled: () => state.cancelled,
      registerSftp: (sftp) => state.sfps.add(sftp),
      registerStream: (stream) => state.streams.add(stream),
    };
    const push = () => {
      pushToRenderer(IPC.TRANSFER_PROGRESS, {
        id,
        localPath: t.localPath,
        remotePath: t.remotePath,
        direction: t.direction,
        transferred: t.transferred,
        total: t.total,
        status: t.status,
        error: t.error,
      });
    };
    const onProgress = (transferred: number, total: number) => {
      // 取消后残留的进度回调不得把状态从 cancelled 覆盖回 active
      if (state.cancelled) return;
      t.total = total;
      t.transferred = transferred;
      t.status = transferred >= total && total > 0 ? 'done' : 'active';
      transfers.set(id, t);
      push();
    };
    return run(onProgress, ctl)
      .then((r) => {
        if (!state.cancelled) {
          t.total = r.total;
          t.transferred = r.total;
          t.status = 'done';
          transfers.set(id, t);
          push();
        }
        cancels.delete(id);
        return r;
      })
      .catch((err) => {
        if (err instanceof TransferCancelledError || state.cancelled) {
          t.status = 'cancelled';
        } else {
          t.status = 'error';
          t.error = (err as Error).message;
        }
        transfers.set(id, t);
        push();
        cancels.delete(id);
        throw err;
      });
  };

  handle(IPC.TRANSFER_UPLOAD, (_e, connectionId: string, localPath: string, remotePath: string) =>
    trackTransfer('upload', remotePath, localPath, connectionId, false,
      (onProgress, ctl) => upload(connectionId, localPath, remotePath, onProgress, ctl)));
  handle(IPC.TRANSFER_DOWNLOAD, (_e, connectionId: string, remotePath: string, localPath: string) =>
    trackTransfer('download', remotePath, localPath, connectionId, false,
      (onProgress, ctl) => download(connectionId, remotePath, localPath, onProgress, ctl)));
  handle(IPC.TRANSFER_UPLOAD_DIR, (_e, connectionId: string, localPath: string, remotePath: string) =>
    trackTransfer('upload', remotePath, localPath, connectionId, true,
      (onProgress, ctl) => uploadDir(connectionId, localPath, remotePath, onProgress, undefined, ctl)));
  handle(IPC.TRANSFER_DOWNLOAD_DIR, (_e, connectionId: string, remotePath: string, localPath: string) =>
    trackTransfer('download', remotePath, localPath, connectionId, true,
      (onProgress, ctl) => downloadDir(connectionId, remotePath, localPath, onProgress, undefined, ctl)));

  handle(IPC.TRANSFER_LIST, (): TransferTask[] => [...transfers.values()]);

  /**
   * 取消进行中的任务：置标记 + destroy 流 + abort sftp 通道。
   *
   * 关键：即使 cancels 表里没有该任务（应用崩溃后遗留的僵尸任务，其传输 Promise 早已死亡），
   * 也必须把 transfers 里的记录标记为 cancelled 并推事件，否则 UI 的 X 按钮点了没反应。
   */
  handle(IPC.TRANSFER_CANCEL, (_e, id: string) => {
    const state = cancels.get(id);
    if (state) {
      state.cancelled = true;
      // 先 destroy 流（真正中断数据传输），再 abort sftp（中断待处理请求）
      for (const stream of state.streams) {
        try { stream.destroy(); } catch { /* 流可能已关闭 */ }
      }
      for (const sftp of state.sfps) {
        try { abortSftp(sftp); } catch { /* 通道可能已关闭 */ }
      }
    }
    // 无论是否有 cancel state，都强制把任务标记为 cancelled 并通知 UI（僵尸任务也能取消）
    const t = transfers.get(id);
    if (t && (t.status === 'active' || t.status === 'queued')) {
      t.status = 'cancelled';
      transfers.set(id, t);
      pushToRenderer(IPC.TRANSFER_PROGRESS, {
        id, localPath: t.localPath, remotePath: t.remotePath, direction: t.direction,
        transferred: t.transferred, total: t.total, status: 'cancelled',
      });
    }
    cancels.delete(id);
  });

  /**
   * 清除任务记录：
   * - 终态任务（done/error/cancelled）直接清；
   * - 无 cancel state 的 active 任务是崩溃遗留的僵尸，一并清除。
   */
  handle(IPC.TRANSFER_CLEAR, (): number => {
    let n = 0;
    for (const [id, t] of transfers) {
      const settled = t.status === 'done' || t.status === 'error' || t.status === 'cancelled';
      const zombie = (t.status === 'active' || t.status === 'queued') && !cancels.has(id);
      if (settled || zombie) {
        transfers.delete(id);
        cancels.delete(id);
        n += 1;
      }
    }
    return n;
  });
}
