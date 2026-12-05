import { createReadStream, createWriteStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getSsh } from '../clients/manager';
import { createAggregateProgress } from './transfer-progress';

/**
 * 文件传输服务（真实实现）。
 *
 * 经已建立的 ssh2 连接做真实的上传/下载，ssh2 的 fastPut/fastGet 自带进度回调，
 * 每收到一个分片即回调 onProgress（主进程由此推送 TRANSFER_PROGRESS）。
 *
 * @since 0.1.0
 */

function getSftp(connectionId: string) {
  const ssh = getSsh(connectionId);
  if (!ssh) throw new Error('传输所需 SSH 连接未建立');
  return new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
    ssh.sftp((err, sftp) => (err ? reject(new Error(`打开 SFTP 失败: ${err.message}`)) : resolve(sftp)));
  });
}

/**
 * 传输取消令牌：IPC 层为每个任务创建一个，传给 service。
 * - cancelled：service 在传输循环/回调里轮询，及时中断；
 * - registerSftp：service 每开一个 sftp 通道就登记，取消时由 IPC 层对全部通道 abort()。
 * 目录传输会并发开多个 sftp，故登记是"多对一"。
 */
export interface TransferCtl {
  cancelled: () => boolean;
  registerSftp: (sftp: import('ssh2').SFTPWrapper) => void;
  /** 注册传输流；取消时 destroy 所有流，真正中断 fastPut/fastGet 之外的数据管道 */
  registerStream: (stream: { destroy: () => void }) => void;
}

/** 用户主动取消：service 抛此错误，IPC 层据此把任务标记为 cancelled 而非 error */
export class TransferCancelledError extends Error {
  constructor() {
    super('传输已取消');
    this.name = 'TransferCancelledError';
  }
}

/**
 * 中止一个 sftp 通道。ssh2 运行时 SFTPWrapper 有 abort()，但 @types/ssh2 未声明该方法，
 * 故此处做一次类型断言收敛，调用方无需各自重复。
 */
export function abortSftp(sftp: import('ssh2').SFTPWrapper): void {
  (sftp as unknown as { abort: () => void }).abort();
}

/**
 * 传输块大小：默认 64KB 在高延迟链路上吞吐 = 64KB/RTT（跨地域/ VPN 只有 1MB/s 级别）。
 * 加大到 1MB 让 ssh2 一次写更大的 packet，减少 ACK 往返；对低延迟链路也无害。
 */
const TX_CHUNK = 1024 * 1024;

/** 可取消的流式传输所需方法（@types/ssh2 未声明，运行时存在） */
interface SftpStreams {
  createReadStream(path: string, opts?: { highWaterMark?: number }): NodeJS.ReadableStream & { destroy: () => void };
  createWriteStream(path: string, opts?: { highWaterMark?: number }): NodeJS.WritableStream & { destroy: () => void };
}

/** 取 sftp 的流方法（类型断言收敛，避免调用方重复） */
function streamsOf(sftp: import('ssh2').SFTPWrapper): SftpStreams {
  return sftp as unknown as SftpStreams;
}

/** 注册 sftp 到取消令牌；若已取消立即 abort 并抛错 */
function attachCtl(sftp: import('ssh2').SFTPWrapper, ctl?: TransferCtl): void {
  if (!ctl) return;
  ctl.registerSftp(sftp);
  if (ctl.cancelled()) {
    abortSftp(sftp);
    throw new TransferCancelledError();
  }
}

/**
 * 流式传输（可真正取消）：ssh2 的 fastPut/fastGet 内部管道不受 sftp.abort() 影响，
 * 取消后仍继续跑。改用 createReadStream/createWriteStream 管道，取消时 destroy 两端流
 * 立即中断，finished 事件随即触发，从而正确上报 cancelled。
 *
 * @param makeStreams 创建 [读取端, 写入端]；两端都需有 destroy()、on('data'|'error'|'close'|'finish')
 * @param total 总字节（进度分母）
 * @param onProgress 进度回调
 * @param ctl 取消令牌
 */
function streamTransfer(
  makeStreams: () => [
    NodeJS.ReadableStream & { destroy: () => void },
    NodeJS.WritableStream & { destroy: () => void },
  ],
  total: number,
  onProgress: (transferred: number, total: number) => void,
  ctl?: TransferCtl,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ctl?.cancelled()) return reject(new TransferCancelledError());
    const [src, dst] = makeStreams();
    ctl?.registerStream(src);
    ctl?.registerStream(dst);
    let transferred = 0;
    let settled = false;
    let guard: ReturnType<typeof globalThis.setInterval> | undefined;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      if (guard) globalThis.clearInterval(guard);
      try { src.destroy(); } catch { /* 已销毁 */ }
      try { dst.destroy(); } catch { /* 已销毁 */ }
      reject(ctl?.cancelled() ? new TransferCancelledError() : err);
    };
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (guard) globalThis.clearInterval(guard);
      if (ctl?.cancelled()) return reject(new TransferCancelledError());
      resolve();
    };
    // 兜底：某些 ssh2 流 destroy() 后不触发 close，用短轮询保证取消后 Promise 一定结束
    guard = globalThis.setInterval(() => {
      if (settled) { if (guard) globalThis.clearInterval(guard); return; }
      if (ctl?.cancelled()) done();
    }, 100);
    src.on('data', (chunk: Buffer) => {
      transferred += chunk.length;
      onProgress(Math.min(transferred, total), total);
    });
    src.on('error', fail);
    dst.on('error', fail);
    // sftp.createWriteStream 在流关闭时触发 close；本地写入流触发 finish。二者取其一即可。
    dst.once('close', done);
    dst.once('finish', done);
    src.pipe(dst as NodeJS.WritableStream);
  });
}

/**
 * 上传本地文件到远端。
 * @returns 任务 { id, total }
 */
export async function upload(
  connectionId: string,
  localPath: string,
  remotePath: string,
  onProgress: (transferred: number, total: number) => void,
  ctl?: TransferCtl,
): Promise<{ id: string; total: number }> {
  const id = `up-${Date.now().toString(36)}`;
  let total: number;
  try {
    total = statSync(localPath).size;
  } catch (e) {
    throw new Error(`本地文件不存在或无法访问：${localPath}（${(e as Error).message}）`);
  }
  const sftp = await getSftp(connectionId);
  attachCtl(sftp, ctl);
  try {
    // 先探测本地文件能否真正读出数据：macOS 上某些拖入项（照片图库/占位文件/无 Reading 权限）
    // open 会成功但 read 失败，报错文案（如 "please select one of the assets"）来自系统而非 node，
    // 在这里带上下文暴露出来，避免与「远端拒绝」混淆。
    await new Promise<void>((resolve, reject) => {
      const probe = createReadStream(localPath);
      let opened = false;
      probe.once('open', () => {
        opened = true;
        // 真正读 1 字节，确认可读（有些 macOS 资源 open 成功但 read 阶段才报错）
        probe.once('data', () => { probe.destroy(); resolve(); });
        probe.once('error', (e) => { probe.destroy(); reject(new Error(`本地文件无法读取：${localPath}（${e.message}）。如文件来自照片图库/云盘占位文件，请先导出到普通文件夹再上传。`)); });
        probe.resume();
      });
      probe.once('error', (e) => { if (!opened) { probe.destroy(); reject(new Error(`本地文件无法打开：${localPath}（${e.message}）。如文件来自照片图库/云盘占位文件，请先导出到普通文件夹再上传。`)); } });
    });
    await streamTransfer(
      () => [createReadStream(localPath, { highWaterMark: TX_CHUNK }), streamsOf(sftp).createWriteStream(remotePath, { highWaterMark: TX_CHUNK })],
      total,
      onProgress,
      ctl,
    );
    onProgress(total, total);
    return { id, total };
  } finally {
    sftp.end();
  }
}

/** 下载远端文件到本地 */
export async function download(
  connectionId: string,
  remotePath: string,
  localPath: string,
  onProgress: (transferred: number, total: number) => void,
  ctl?: TransferCtl,
): Promise<{ id: string; total: number }> {
  const id = `dl-${Date.now().toString(36)}`;
  const sftp = await getSftp(connectionId);
  attachCtl(sftp, ctl);
  try {
    // 先 stat 拿大小
    const attrs = await new Promise<Record<string, unknown>>((resolve, reject) =>
      sftp.stat(remotePath, (e, a) => (e ? reject(new Error(e.message)) : resolve(a as Record<string, unknown>))),
    );
    const total = (attrs.size as number) ?? 0;
    await streamTransfer(
      () => [streamsOf(sftp).createReadStream(remotePath, { highWaterMark: TX_CHUNK }), createWriteStream(localPath, { highWaterMark: TX_CHUNK })],
      total,
      onProgress,
      ctl,
    );
    onProgress(total, total);
    return { id, total };
  } finally {
    sftp.end();
  }
}

/** 远端 mkdir -p：逐级创建，已存在时忽略错误 */
async function mkdirp(sftp: import('ssh2').SFTPWrapper, dir: string): Promise<void> {
  const parts = dir.split('/').filter(Boolean);
  let cur = '';
  for (const p of parts) {
    cur += '/' + p;
    await new Promise<void>((resolve) => sftp.mkdir(cur, undefined, () => resolve()));
  }
}

/** 目录传输的默认并发 worker 数（每个 worker 独立 SFTP 通道） */
export const DIR_TRANSFER_CONCURRENCY = 4;

/**
 * 递归上传本地目录到远端 remotePath（自动逐级创建远端目录）。
 * 进度按所有文件总字节聚合。
 *
 * 并发上传：concurrency 个 worker 各自持有独立 SFTP 通道（ssh2 每次调用
 * ssh.sftp 都会新开一条子系统通道），并行 fastPut；单通道 SFTP 受 RTT 限制
 * 无法打满带宽，多通道可显著提升文件夹上传吞吐。
 *
 * @param concurrency 并发数（默认 4；上限受服务端 MaxSessions 约束）
 */
export async function uploadDir(
  connectionId: string,
  localPath: string,
  remotePath: string,
  onProgress: (transferred: number, total: number) => void,
  concurrency: number = DIR_TRANSFER_CONCURRENCY,
  ctl?: TransferCtl,
): Promise<{ id: string; total: number }> {
  const id = `updir-${Date.now().toString(36)}`;
  // 先遍历本地收集文件清单与总字节
  const files: { local: string; rel: string; size: number }[] = [];
  let total = 0;
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), r);
      else {
        const size = statSync(join(dir, e.name)).size;
        files.push({ local: join(dir, e.name), rel: r, size });
        total += size;
      }
    }
  };
  walk(localPath, '');
  if (!total) total = 1;

  // 并发 worker 数不超过文件数；空目录直接返回
  const workers = Math.max(1, Math.min(concurrency, files.length || 1));
  const progress = createAggregateProgress(total, onProgress);

  // 每个 worker 独立 SFTP 通道，互不阻塞；先建根目录
  const rootSftp = await getSftp(connectionId);
  attachCtl(rootSftp, ctl);
  try {
    await mkdirp(rootSftp, remotePath);
  } finally {
    rootSftp.end();
  }
  if (!files.length) {
    onProgress(total, total);
    return { id, total };
  }

  let next = 0;
  const errors: string[] = [];
  const worker = async (workerId: number): Promise<void> => {
    const sftp = await getSftp(connectionId);
    attachCtl(sftp, ctl);
    try {
      while (next < files.length && !errors.length && !ctl?.cancelled()) {
        const i = next++;
        const f = files[i];
        const remote = `${remotePath}/${f.rel}`;
        const parent = remote.slice(0, remote.lastIndexOf('/'));
        if (parent) await mkdirp(sftp, parent);
        progress.begin(i);
        await streamTransfer(
          () => [createReadStream(f.local, { highWaterMark: TX_CHUNK }), streamsOf(sftp).createWriteStream(remote, { highWaterMark: TX_CHUNK })],
          f.size,
          (t) => progress.step(i, t),
          ctl,
        );
        progress.finish(i, f.size);
      }
    } catch (e) {
      if (e instanceof TransferCancelledError) throw e;
      errors.push(`[通道${workerId}] ${(e as Error).message}`);
    } finally {
      sftp.end();
    }
  };
  await Promise.all(Array.from({ length: workers }, (_, w) => worker(w)));
  if (ctl?.cancelled()) throw new TransferCancelledError();
  if (errors.length) throw new Error(errors.join('；'));
  onProgress(total, total);
  return { id, total };
}

/** 递归下载远端目录到本地 localPath（进度按总字节聚合；并发 worker 各持独立 SFTP 通道） */
export async function downloadDir(
  connectionId: string,
  remotePath: string,
  localPath: string,
  onProgress: (transferred: number, total: number) => void,
  concurrency: number = DIR_TRANSFER_CONCURRENCY,
  ctl?: TransferCtl,
): Promise<{ id: string; total: number }> {
  const id = `dldir-${Date.now().toString(36)}`;
  const sftp = await getSftp(connectionId);
  attachCtl(sftp, ctl);
  const files: { remote: string; rel: string; size: number }[] = [];
  let total = 0;
  try {
    // 先递归收集远端文件与总字节
    const walk = async (rd: string, rel: string): Promise<void> => {
      const list = await new Promise<Array<{ filename: string; attrs: Record<string, unknown> }>>((resolve, reject) =>
        sftp.readdir(rd, (e, l) => (e ? reject(new Error(e.message)) : resolve(l as never))),
      );
      for (const e of list) {
        const r = rel ? `${rel}/${e.filename}` : e.filename;
        if ((e.attrs.isDirectory as (() => boolean) | undefined)?.()) await walk(`${rd}/${e.filename}`, r);
        else {
          const size = (e.attrs.size as number) ?? 0;
          files.push({ remote: `${rd}/${e.filename}`, rel: r, size });
          total += size;
        }
      }
    };
    await walk(remotePath, '');
    if (!total) total = 1;

    mkdirSync(localPath, { recursive: true });
    if (!files.length) {
      onProgress(total, total);
      return { id, total };
    }

    const workers = Math.max(1, Math.min(concurrency, files.length));
    const progress = createAggregateProgress(total, onProgress);
    let next = 0;
    const errors: string[] = [];
    const worker = async (workerId: number): Promise<void> => {
      const wsftp = await getSftp(connectionId);
      attachCtl(wsftp, ctl);
      try {
        while (next < files.length && !errors.length && !ctl?.cancelled()) {
          const i = next++;
          const f = files[i];
          const local = join(localPath, ...f.rel.split('/'));
          mkdirSync(dirname(local), { recursive: true });
          progress.begin(i);
          await streamTransfer(
            () => [streamsOf(wsftp).createReadStream(f.remote, { highWaterMark: TX_CHUNK }), createWriteStream(local, { highWaterMark: TX_CHUNK })],
            f.size,
            (t) => progress.step(i, t),
            ctl,
          );
          progress.finish(i, f.size);
        }
      } catch (e) {
        if (e instanceof TransferCancelledError) throw e;
        errors.push(`[通道${workerId}] ${(e as Error).message}`);
      } finally {
        wsftp.end();
      }
    };
    await Promise.all(Array.from({ length: workers }, (_, w) => worker(w)));
    if (ctl?.cancelled()) throw new TransferCancelledError();
    if (errors.length) throw new Error(errors.join('；'));
    onProgress(total, total);
    return { id, total };
  } finally {
    sftp.end();
  }
}
