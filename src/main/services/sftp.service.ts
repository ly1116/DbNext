import type { FileNode } from '@shared/types';
import { createLogger } from '../logger';
import { getSsh } from '../clients/manager';
import { execOnSsh } from './ssh.service';
import { detectArchiveKind, type ArchiveKind } from '@shared/archive';

/**
 * SFTP 文件服务（真实实现）。
 *
 * 通过已建立 ssh2 连接的 sftp 子系统读取远端真实文件系统：
 * 列目录、stat、建目录、删除、重命名。无任何静态假数据。
 *
 * @since 0.1.0
 */
const logger = createLogger('sftp');

/** 把 ssh2 的 attrs 转为统一 FileNode */
function toNode(path: string, name: string, attrs: Record<string, unknown>): FileNode {
  const isDir = (attrs.isDirectory as () => boolean)?.call(attrs) ?? false;
  const mode = (attrs.permissions as number) ?? 0;
  const mtime = (attrs.mtime as number) ?? 0;
  return {
    path: path.endsWith('/') ? `${path}${name}` : `${path}/${name}`,
    name,
    type: isDir ? 'dir' : 'file',
    size: (attrs.size as number) ?? 0,
    mode: mode ? mode.toString(8).padStart(4, '0').slice(-4) : '0000',
    modifiedAt: mtime ? new Date(mtime * 1000).toISOString() : new Date().toISOString(),
  };
}

function getSftp(connectionId: string) {
  const ssh = getSsh(connectionId);
  if (!ssh) throw new Error('SFTP 所需 SSH 连接未建立');
  return new Promise<import('ssh2').SFTPWrapper>((resolve, reject) => {
    ssh.sftp((err, sftp) => (err ? reject(new Error(`打开 SFTP 失败: ${err.message}`)) : resolve(sftp)));
  });
}

function promisify<T>(fn: (cb: (e: Error | undefined, r?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((e, r) => (e ? reject(new Error(e.message)) : resolve(r as T))));
}

/** 列出目录内容（真实远端读取） */
export async function listDir(connectionId: string, path: string): Promise<FileNode[]> {
  logger.debug(`listDir: ${path}`);
  const sftp = await getSftp(connectionId);
  try {
    const list = await promisify<Record<string, unknown>[]>((cb) => sftp.readdir(path, cb as never));
    return list
      .map((e) => toNode(path, e.filename as string, e.attrs as Record<string, unknown>))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  } finally {
    sftp.end();
  }
}

/** 获取单路径元信息（stat） */
export async function stat(connectionId: string, path: string): Promise<FileNode> {
  const sftp = await getSftp(connectionId);
  try {
    const attrs = await promisify<Record<string, unknown>>((cb) => sftp.stat(path, cb as never));
    const isDir = (attrs.isDirectory as () => boolean)?.call(attrs) ?? false;
    const mode = (attrs.permissions as number) ?? 0;
    return {
      path,
      name: path.split('/').filter(Boolean).pop() ?? path,
      type: isDir ? 'dir' : 'file',
      size: (attrs.size as number) ?? 0,
      mode: mode ? mode.toString(8).padStart(4, '0').slice(-4) : '0000',
      modifiedAt: ((attrs.mtime as number) ? new Date((attrs.mtime as number) * 1000).toISOString() : new Date().toISOString()),
    };
  } finally {
    sftp.end();
  }
}

/** 新建目录 */
export async function mkdir(connectionId: string, path: string): Promise<void> {
  const sftp = await getSftp(connectionId);
  try {
    await promisify<void>((cb) => sftp.mkdir(path, undefined, cb));
  } finally {
    sftp.end();
  }
}

/** 规范化路径（与渲染端一致：以 / 开头、去末尾 /） */
function normPath(p: string): string {
  let s = (p || '/').trim();
  if (!s.startsWith('/')) s = '/' + s;
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

/**
 * 用 SFTP 侧 stat 判断路径是否仍存在。
 *
 * 不能只信 shell 的退出码：`rm -rf` 对不存在的路径同样返回 0，而堡垒机 / 网关式
 * 虚拟 SFTP 路径（例如 /DEFAULT/主机/虚拟主机/...）在远端真实 shell 里根本不存在，
 * 命令会被静默跳过，造成「提示已删除但文件还在」的假成功。
 */
async function sftpPathExists(connectionId: string, path: string): Promise<boolean> {
  const sftp = await getSftp(connectionId);
  try {
    await new Promise<void>((resolve, reject) => {
      sftp.stat(path, (e) => (e ? reject(e) : resolve()));
    });
    return true;
  } catch (e) {
    const code = (e as { code?: number | string }).code;
    // ssh2 SFTP: SSH_FX_NO_SUCH_FILE = 2；同时兼容 ENOENT 与文本消息
    if (code === 2 || code === 'ENOENT' || /no such file/i.test((e as Error).message ?? '')) return false;
    throw e;
  } finally {
    sftp.end();
  }
}

/**
 * 删除文件或目录（目录递归删除）。
 *
 * 优先用远端 shell 的 `rm`（单条命令、任意深度均快且可靠，避免对目录下每个条目都新开一次
 * SFTP 子系统导致海量小文件目录删除极慢甚至被服务器拒绝）；shell 执行后用 SFTP stat
 * 复核目标是否真的消失——虚拟路径下 shell 命令会静默跳过且返回 0——仍在则回退到
 * sftp 递归删除（走与 listDir 相同的虚拟路径视图）。
 */
export async function remove(connectionId: string, path: string, recursive = false): Promise<void> {
  const safe = normPath(path);
  if (safe === '/') throw new Error('禁止删除根目录');
  if (!recursive) {
    // 非递归且目标是目录时给出友好提示（渲染端删除始终传 recursive=true，此分支仅 API 健壮性）
    const sftp = await getSftp(connectionId);
    try {
      const attrs = await promisify<Record<string, unknown>>((cb) => sftp.stat(safe, cb as never)).catch(() => null);
      const isDir = attrs ? (attrs.isDirectory as () => boolean)?.call(attrs) ?? false : false;
      if (isDir) throw new Error('目标为目录，需开启递归删除');
    } finally {
      sftp.end();
    }
  }
  const cmd = recursive ? `rm -rf ${shQuote(safe)}` : `rm -f ${shQuote(safe)}`;
  try {
    const { code, stderr } = await execOnSsh(connectionId, cmd, 120000);
    if (code !== 0) throw new Error(stderr.trim() || `删除失败（退出码 ${code}）`);
    // shell 返回 0 不代表真的删掉了：rm -rf 对不存在的路径同样返回 0，
    // 虚拟 SFTP 路径在真实 shell 里不存在时会静默跳过。用 SFTP stat 复核，
    // 目标仍在则落到下面的 SFTP 递归删除。
    if (!(await sftpPathExists(connectionId, safe))) return;
    logger.warn(`shell 删除后目标仍存在，回退 sftp 递归: ${safe}`);
  } catch (e) {
    // shell 不可用或报错：回退 sftp 递归删除（带 . / .. 过滤，不会无限递归）
    logger.warn(`shell 删除失败，回退 sftp 递归: ${safe} - ${(e as Error).message}`);
  }
  await removeViaSftp(connectionId, safe, recursive);
}

/** sftp 递归删除（shell 不可用时的回退路径；过滤 . 与 ..） */
async function removeViaSftp(connectionId: string, path: string, recursive = false): Promise<void> {
  const sftp = await getSftp(connectionId);
  try {
    const attrs = await promisify<Record<string, unknown>>((cb) => sftp.stat(path, cb as never)).catch(() => null);
    const isDir = attrs ? (attrs.isDirectory as () => boolean)?.call(attrs) ?? false : false;
    if (isDir) {
      if (!recursive) throw new Error('目标为目录，需开启递归删除');
      const list = await promisify<Record<string, unknown>[]>((cb) => sftp.readdir(path, cb as never));
      for (const e of list) {
        const name = e.filename as string;
        if (name === '.' || name === '..') continue;
        const child = `${path}/${name}`;
        await removeViaSftp(connectionId, child, true);
      }
      await promisify<void>((cb) => sftp.rmdir(path, cb as never));
    } else {
      await promisify<void>((cb) => sftp.unlink(path, cb as never));
    }
  } finally {
    sftp.end();
  }
}

/** 重命名 / 移动 */
export async function rename(connectionId: string, oldPath: string, newPath: string): Promise<void> {
  const sftp = await getSftp(connectionId);
  try {
    await promisify<void>((cb) => sftp.rename(oldPath, newPath, cb as never));
  } finally {
    sftp.end();
  }
}

/** 修改权限（chmod）：modeOctal 为 3~4 位八进制字符串，如 '644' / '0755' */
export async function chmod(connectionId: string, path: string, modeOctal: string): Promise<void> {
  const sftp = await getSftp(connectionId);
  try {
    const mode = parseInt(modeOctal.replace(/^0/, '') || '0', 8);
    if (Number.isNaN(mode) || mode < 0 || mode > 0o7777) throw new Error(`权限值不合法：${modeOctal}`);
    // ssh2 类型未声明 setstat，实际运行时存在（SFTP SETSTAT 协议操作）
    const setstat = (sftp as unknown as { setstat: (p: string, attrs: Record<string, unknown>, cb: (e?: Error) => void) => void }).setstat.bind(sftp);
    await promisify<void>((cb) => setstat(path, { mode }, cb));
  } finally {
    sftp.end();
  }
}

/** 新建空文件（等价 touch；已存在则清空为 0 字节） */
export async function touch(connectionId: string, path: string): Promise<void> {
  const sftp = await getSftp(connectionId);
  try {
    const handle = await promisify<string>((cb) => sftp.open(path, 'w', cb as never));
    await promisify<void>((cb) => sftp.close(handle, cb));
  } finally {
    sftp.end();
  }
}

/** 编辑器可打开的文本文件大小上限（超过则拒绝，避免拉爆内存） */
export const MAX_EDIT_BYTES = 4 * 1024 * 1024;

/**
 * ssh2 的 SFTPWrapper 类型未声明 readFile / write / 带 attrs 的 open，
 * 但运行时确实存在（见 ssh2/lib/protocol/SFTP.js），这里局部断言取出（与 setstat 同做法）。
 */
type SftpExtra = {
  readFile: (p: string, cb: (e: Error | undefined, data?: Buffer) => void) => void;
  write: (h: string, buf: Buffer, off: number, len: number, pos: number, cb: (e?: Error) => void) => void;
  open: (p: string, flags: string, attrs: { mode: number } | undefined, cb: (e: Error | undefined, handle?: string) => void) => void;
};
const sftpX = (sftp: import('ssh2').SFTPWrapper) => sftp as unknown as SftpExtra;

/**
 * 读取远端文本文件内容（供内置编辑器使用）。
 * 超过 MAX_EDIT_BYTES 直接抛错，避免大文件（如日志、tar 包）拉进内存。
 */
export async function readTextFile(connectionId: string, path: string): Promise<{ content: string; size: number }> {
  const sftp = await getSftp(connectionId);
  try {
    const attrs = await promisify<Record<string, unknown>>((cb) => sftp.stat(path, cb as never));
    const size = (attrs.size as number) ?? 0;
    if (size > MAX_EDIT_BYTES) {
      throw new Error(`文件过大（${(size / 1024 / 1024).toFixed(1)} MB），超过编辑器 ${MAX_EDIT_BYTES / 1024 / 1024} MB 上限`);
    }
    const buf = await promisify<Buffer>((cb) => sftpX(sftp).readFile(path, cb));
    return { content: buf.toString('utf-8'), size };
  } finally {
    sftp.end();
  }
}

/**
 * 写回远端文本文件。
 * 策略分层：
 * 1. 原子写入（首选）：写临时文件 → posix-rename / unlink+rename 替换（保留原权限）；
 * 2. 直写兜底：堡垒机（JumpServer）等代理型 SFTP 常禁 rename/unlink，此时退回
 *    open(path,'w') 直接覆写原文件（不带 attrs，最大兼容；权限自然不变）。
 * 每步失败带步骤名，便于日志定位。
 */
export async function writeTextFile(connectionId: string, path: string, content: string): Promise<void> {
  const data = Buffer.from(content, 'utf-8');
  if (data.byteLength > MAX_EDIT_BYTES) {
    throw new Error(`内容过大（${(data.byteLength / 1024 / 1024).toFixed(1)} MB），超过编辑器上限`);
  }
  const sftp = await getSftp(connectionId);
  const x = sftpX(sftp);
  const tmp = `${path}.dbr-edit-${Date.now().toString(36)}.tmp`;
  const stepErr = (step: string, e: unknown): Error => new Error(`[SFTP ${step}] ${(e as Error)?.message ?? String(e)}`);
  try {
    // 保留原权限（不存在则用 0644）
    const attrs = await promisify<Record<string, unknown>>((cb) => sftp.stat(path, cb as never)).catch(() => null);
    const mode = ((attrs?.permissions as number) ?? 0o644) & 0o777;

    // 直写兜底：open 原文件 'w'（truncate + write），不依赖 rename
    const writeDirect = async (): Promise<void> => {
      let handle: string;
      try {
        handle = await promisify<string>((cb) => x.open(path, 'w', undefined, cb));
      } catch (e) {
        throw stepErr('open(直写)', e);
      }
      try {
        try {
          await promisify<void>((cb) => x.write(handle, data, 0, data.byteLength, 0, cb));
        } catch (e) {
          throw stepErr('write(直写)', e);
        }
      } finally {
        await promisify<void>((cb) => sftp.close(handle, cb)).catch((e) => logger.warn(`close(直写) 失败: ${(e as Error).message}`));
      }
    };

    // 原子写入：临时文件 + rename
    try {
      let handle: string;
      try {
        handle = await promisify<string>((cb) => x.open(tmp, 'w', { mode }, cb));
      } catch (e) {
        throw stepErr('open(tmp)', e);
      }
      try {
        try {
          await promisify<void>((cb) => x.write(handle, data, 0, data.byteLength, 0, cb));
        } catch (e) {
          throw stepErr('write(tmp)', e);
        }
      } finally {
        await promisify<void>((cb) => sftp.close(handle, cb)).catch((e) => logger.warn(`close(tmp) 失败: ${(e as Error).message}`));
      }
      // SFTP v3 标准 RENAME 不允许覆盖已存在目标（否则 SSH_FX_FAILURE）。
      // 优先走 posix-rename@openssh.com 原子覆盖扩展；服务器不支持时降级为先删旧文件再 rename。
      const posixRename = (sftp as unknown as { ext_openssh_rename?: (src: string, dest: string, cb: (e?: Error) => void) => void }).ext_openssh_rename;
      if (typeof posixRename === 'function') {
        try {
          await promisify<void>((cb) => posixRename.call(sftp, tmp, path, cb as never));
        } catch (e) {
          throw stepErr('posix-rename', e);
        }
      } else {
        await promisify<void>((cb) => sftp.unlink(path, cb as never)).catch(() => undefined);
        try {
          await promisify<void>((cb) => sftp.rename(tmp, path, cb as never));
        } catch (e) {
          throw stepErr('rename', e);
        }
      }
    } catch (e) {
      logger.warn(`原子写入失败（${(e as Error).message}），降级为直接覆写原文件`);
      await writeDirect();
      // 直写成功后清理临时文件（若已创建）
      await promisify<void>((cb) => sftp.unlink(tmp, cb as never)).catch(() => undefined);
    }
  } catch (e) {
    logger.warn(`writeTextFile 失败: ${path}: ${(e as Error).message}`);
    // 失败清理临时文件，避免远端留垃圾
    await promisify<void>((cb) => sftp.unlink(tmp, cb as never)).catch(() => undefined);
    throw e;
  } finally {
    sftp.end();
  }
}

/**
 * 远端解压支持的压缩包类型（按文件名后缀识别）。
 * 覆盖 tar 系（gz/bz2/xz/裸 tar）与 zip。
 */
export type { ArchiveKind };

/** 远端 shell 安全引号：`a'b` → `'a'\''b'` */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 由绝对路径取父目录（根返回根） */
function parentOf(p: string): string {
  const n = (p || '/').startsWith('/') ? p : p;
  if (n === '/' || n === '') return '/';
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
}

/**
 * 在 SSH 主机上就地解压远端压缩包。
 *
 * 走 `execOnSsh` 执行远端 tar/unzip 命令（解压发生在远端文件系统，不落地本机），
 * 比把整包下载到本机再解压再回传高效得多，也契合 SFTP 客户端的使用直觉。
 *
 * @param connectionId 已建立 SSH 连接的 id
 * @param remotePath  压缩包绝对路径（如 /opt/app/foo.tar.gz）
 * @param targetDir   解压目标目录；省略则解压到压缩包所在目录（parentOf(remotePath)）
 * @param timeoutMs   exec 超时（大包可能耗时较久），默认 120s
 * @returns 远端命令的 stdout / stderr / 退出码
 * @throws 当文件非压缩包、命令缺失（如远端无 unzip）、解压失败时
 */
export async function extractArchive(
  connectionId: string,
  remotePath: string,
  targetDir?: string,
  timeoutMs = 120_000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const name = remotePath.split('/').filter(Boolean).pop() ?? remotePath;
  const kind = detectArchiveKind(name);
  if (!kind) {
    throw new Error(`不支持的压缩格式：${name}（支持的：.tar.gz/.tgz/.tar.bz2/.tar.xz/.tar/.zip）`);
  }
  const dest = (targetDir && targetDir.trim()) || parentOf(remotePath);
  const a = shQuote(remotePath);
  const t = shQuote(dest);
  // 解压到非所在目录时先建目录（已存在则 no-op）；-C/-d 指定落点
  const mkdirPrefix = dest === parentOf(remotePath) ? '' : `mkdir -p ${t} && `;
  let cmd: string;
  switch (kind) {
    case 'tgz':
      cmd = `${mkdirPrefix}tar -xzf ${a} -C ${t}`;
      break;
    case 'tarbz2':
      cmd = `${mkdirPrefix}tar -xjf ${a} -C ${t}`;
      break;
    case 'tarxz':
      cmd = `${mkdirPrefix}tar -xJf ${a} -C ${t}`;
      break;
    case 'tar':
      cmd = `${mkdirPrefix}tar -xf ${a} -C ${t}`;
      break;
    case 'zip':
      cmd = `${mkdirPrefix}unzip -o ${a} -d ${t}`;
      break;
  }
  logger.info(`解压远端压缩包：${remotePath} → ${dest}（${kind}）`);
  const result = await execOnSsh(connectionId, cmd, timeoutMs);
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout || '').trim().split('\n').slice(-6).join('\n');
    throw new Error(`解压失败（退出码 ${result.code}）：${tail || '远端命令无输出'}`);
  }
  return result;
}
