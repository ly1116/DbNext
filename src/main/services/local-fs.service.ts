import os from 'node:os';
import { promises as fs } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { createLogger } from '../logger';

/**
 * 本地文件系统浏览（只读）。
 *
 * 供渲染端的 SFTP 本地栏、传输任务的本地路径选择使用——
 * 真实读取本机目录，绝不编造文件列表。仅暴露列表，不暴露写入/删除，
 * 本地写操作由 electron 的 `dialog` 选中的路径交给主进程真实执行。
 *
 * @since 0.1.0
 */
const logger = createLogger('local-fs');

export interface LocalNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modifiedAt: string;
}

/** 列出某目录下的条目（真实读取） */
export async function listLocal(dir: string): Promise<LocalNode[]> {
  const base = dir && dir.trim() ? dir : os.homedir();
  let entries;
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取目录 ${base}: ${(err as Error).message}`);
  }
  const nodes: LocalNode[] = [];
  for (const e of entries) {
    if (e.name === '.' || e.name === '..') continue;
    const full = join(base, e.name);
    let size = 0;
    let mtime = 0;
    try {
      const st = await fs.stat(full);
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      /* 符号链接断裂等情况忽略 stat */
    }
    nodes.push({
      name: e.name,
      path: full,
      isDir: e.isDirectory(),
      size,
      modifiedAt: mtime ? new Date(mtime).toISOString() : new Date().toISOString(),
    });
  }
  nodes.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  logger.debug(`listLocal: ${base} -> ${nodes.length} 项`);
  return nodes;
}

export interface LocalProbeResult {
  ok: boolean;
  isDir: boolean;
  size: number;
  /** 不可读原因（占位文件 / 权限 / 不存在等），可读时为空 */
  error: string;
}

/**
 * 探测本地路径是否可真正读出字节。
 *
 * macOS 上从「照片」App / iCloud 云盘拖入的文件可能是占位项：
 * stat 能拿到名字和大小，但 open 成功、read 阶段才抛
 * "please select one of the assets"，导致 SFTP 上传到一半失败且原因难懂。
 * 这里在上传前主动 read 一小块，把这类文件拦下并给出可操作提示。
 */
export async function probeLocal(path: string): Promise<LocalProbeResult> {
  try {
    const st = await fs.stat(path);
    if (st.isDirectory()) return { ok: true, isDir: true, size: 0, error: '' };
    if (!st.isFile()) return { ok: false, isDir: false, size: 0, error: '不是普通文件' };
    // 真正读 1 字节：占位文件在这里才暴露错误
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(1);
      await fh.read(buf, 0, 1, 0);
    } finally {
      await fh.close();
    }
    return { ok: true, isDir: false, size: st.size, error: '' };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    const placeholder = /please select one of the assets|assets-library|photoslibrary|icloud|no such file|operation not permitted/i.test(msg);
    return {
      ok: false,
      isDir: false,
      size: 0,
      error: placeholder
        ? `本地文件无法读取：${path}（${msg}）。这是照片图库/云盘的占位文件，请先在访达中把它导出到普通文件夹（如「下载」）再上传。`
        : `本地文件无法访问：${path}（${msg}）`,
    };
  }
}

/** 读取文本文件（云同步导入 profile 用） */
export async function readText(path: string): Promise<string> {
  return fs.readFile(path, 'utf-8');
}

/** 写入文本文件（云同步导出 profile 用） */
export async function writeText(path: string, content: string): Promise<void> {
  await fs.writeFile(path, content, 'utf-8');
}
