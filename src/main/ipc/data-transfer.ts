import { handle } from './_shared';
import { IPC } from '@shared/ipc-channels';
import type { DataTransferSpec, DataTransferProgress } from '@shared/types';
import { runDataTransfer, cancelDataTransfer } from '../services/data-transfer.service';

/**
 * 跨库表数据传输 IPC 通道（结构 + 数据，mysql / postgres / oracle 任意组合）。
 *
 * 进度经 DATA_TRANSFER_PROGRESS 实时推回「发起调用的渲染窗口」；taskId 由主进程
 * 生成（渲染端未传 hint 时），并回填到每一条进度事件，便于前端据此做取消/状态对齐。
 */
export function registerDataTransferIpc(): void {
  handle(IPC.DATA_TRANSFER_RUN, async (event, spec: DataTransferSpec, taskIdHint?: string) => {
    const taskId =
      taskIdHint || `dt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const emit = (p: Partial<DataTransferProgress> & { message?: string }) => {
      try {
        if (event.sender && !event.sender.isDestroyed()) {
          // 回填 taskId，前端据此关联本次传输的进度/取消
          event.sender.send(IPC.DATA_TRANSFER_PROGRESS, { ...p, taskId } as DataTransferProgress);
        }
      } catch {
        /* 窗口已关闭等异常，忽略 */
      }
    };
    return await runDataTransfer(spec, taskId, emit);
  });

  handle(IPC.DATA_TRANSFER_CANCEL, (_e, taskId: string) => {
    cancelDataTransfer(taskId);
  });
}
