/**
 * 压缩包类型识别（主进程 / 渲染进程共用，单一事实来源）。
 *
 * 仅按文件名后缀识别，不依赖魔数；覆盖 tar 系（gz/bz2/xz/裸 tar）与 zip。
 * 区分大小写无关（统一转小写匹配）。
 *
 * @since 0.2.1
 */

export type ArchiveKind = 'tgz' | 'tarbz2' | 'tarxz' | 'tar' | 'zip';

/** 支持的压缩后缀（用于右键「解压」是否可点的判断） */
export const ARCHIVE_EXTENSIONS = ['.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.tar', '.zip'] as const;

/** 由文件名识别压缩包类型（不区分大小写），非压缩包返回 null */
export function detectArchiveKind(name: string): ArchiveKind | null {
  const s = name.toLowerCase();
  if (s.endsWith('.tar.gz') || s.endsWith('.tgz')) return 'tgz';
  if (s.endsWith('.tar.bz2') || s.endsWith('.tbz2')) return 'tarbz2';
  if (s.endsWith('.tar.xz') || s.endsWith('.txz')) return 'tarxz';
  if (s.endsWith('.tar')) return 'tar';
  if (s.endsWith('.zip')) return 'zip';
  return null;
}

/** 该文件名是否为可解压的压缩包 */
export function isArchive(name: string): boolean {
  return detectArchiveKind(name) !== null;
}

/** 由文件名去全部压缩后缀，得到解压目标目录名（如 foo.tar.gz → foo） */
export function archiveStem(name: string): string {
  return name.replace(/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|zip)$/i, '');
}
