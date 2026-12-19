import { clipboard } from 'electron';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';

/**
 * 读取系统剪贴板里「复制的文件 / 文件夹」对应的本地绝对路径。
 *
 * 用户在 Finder / 资源管理器里 Ctrl+C 复制文件后，路径会进入系统剪贴板，
 * 但各平台、各 macOS 版本的存储格式并不统一：
 * - macOS 历史用 `NSFilenamesPboardType`（二进制 plist 的 NSString 数组），
 *   但新版 Finder 常改用「承诺文件」机制：`com.apple.pasteboard.promised-file-url`、
 *   `public.url`、`public.file-url` 等，且类型名可能是动态 UTI（`dyn.…`）。
 * - Windows 用 `FileNameW`（UTF-16LE、空字符分隔、双空字符结尾）。
 * - Linux 用 `text/uri-list`（`file://` 行）。
 *
 * 为兼容上述所有情况，本函数：① 优先处理已知文件类格式；② 兜底遍历剪贴板
 * 的**每一个**格式，从缓冲区里抽取 `file://` URL 与本地绝对路径，并用
 * `existsSync` 过滤掉误命中（例如普通文本里出现的 `/`）。
 *
 * 返回所有可解析且真实存在的本地路径数组；剪贴板里没有文件时返回空数组。
 *
 * @since 0.2.0
 */

/** 解析 macOS 二进制 plist（仅需支持「NSString 数组 / NSString」这一常见拓扑，其它类型返回 null） */
function parseBinaryPlist(buf: Buffer): unknown {
  try {
    if (buf.length < 8 || buf.toString('ascii', 0, 6) !== 'bplist') return null;
    // 末尾 32 字节为 trailer
    const offsetIntSize = buf[buf.length - 26];
    const objectRefSize = buf[buf.length - 25];
    const numObjects = buf.readUInt32BE(buf.length - 24) * 0x100000000 + buf.readUInt32BE(buf.length - 20);
    const topObject = buf.readUInt32BE(buf.length - 16) * 0x100000000 + buf.readUInt32BE(buf.length - 12);
    const offsetTableOffset = buf.readUInt32BE(buf.length - 8) * 0x100000000 + buf.readUInt32BE(buf.length - 4);

    const offsets: number[] = [];
    for (let i = 0; i < numObjects; i++) {
      let val = 0n;
      for (let b = 0; b < offsetIntSize; b++) val = (val << 8n) | BigInt(buf[offsetTableOffset + i * offsetIntSize + b]);
      offsets.push(Number(val));
    }

    /** 读取变长整数（info=0x0f 时长度紧跟其后） */
    const readInt = (p: number): { value: number; next: number } => {
      const marker = buf[p];
      if (marker === 0x10) return { value: buf[p + 1], next: p + 2 };
      if (marker === 0x11) return { value: buf.readUInt16BE(p + 1), next: p + 3 };
      if (marker === 0x12) return { value: buf.readUInt32BE(p + 1), next: p + 5 };
      if (marker === 0x13) return { value: Number(buf.readBigUInt64BE(p + 1)), next: p + 9 };
      return { value: marker, next: p + 1 };
    };

    const readObject = (idx: number): unknown => {
      const pos = offsets[idx];
      const token = buf[pos];
      const type = token >> 4;
      const info = token & 0x0f;
      let p = pos + 1;
      switch (type) {
        case 0x5: // ASCII NSString
        case 0x6: {
          // 0x0f 表示长度写在后面的整数里
          let len = info;
          if (info === 0x0f) {
            const r = readInt(p);
            len = r.value;
            p = r.next;
          }
          if (type === 0x5) return buf.toString('latin1', p, p + len);
          let s = '';
          for (let i = 0; i < len; i++) s += String.fromCharCode(buf.readUInt16BE(p + i * 2));
          return s;
        }
        case 0xa: {
          let count = info;
          if (info === 0x0f) {
            const r = readInt(p);
            count = r.value;
            p = r.next;
          }
          const arr: unknown[] = [];
          for (let i = 0; i < count; i++) {
            let ref = 0n;
            for (let b = 0; b < objectRefSize; b++) ref = (ref << 8n) | BigInt(buf[p + i * objectRefSize + b]);
            arr.push(readObject(Number(ref)));
          }
          return arr;
        }
        default:
          return null;
      }
    };

    return readObject(topObject);
  } catch {
    return null;
  }
}

/** 从任意缓冲区抽出 `file://` URL（跨平台，含 Windows `file:///C:/…`）。 */
function extractFileUrls(buf: Buffer): string[] {
  const out: string[] = [];
  const texts = [buf.toString('utf8'), buf.toString('utf16le'), buf.toString('latin1')];
  const urlRe = /file:\/\/[^\u0000\s"<>|*?]+/g;
  for (const t of texts) {
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(t))) {
      try {
        const p = fileURLToPath(m[0]);
        if (p && existsSync(p)) out.push(p);
      } catch {
        /* 非法 URL：忽略 */
      }
    }
  }
  return out;
}

/**
 * 从 macOS 缓冲区里抽取绝对路径（`/`-起始）。
 * 仅当该路径真实存在时才采纳，避免把普通文本里的 `/` 误判为文件路径。
 */
function extractDarwinPaths(buf: Buffer): string[] {
  const out: string[] = [];
  const texts = [buf.toString('utf8'), buf.toString('utf16le'), buf.toString('latin1')];
  const pathRe = /[ -~]+\/[ -~]+/g;
  for (const t of texts) {
    let m: RegExpExecArray | null;
    while ((m = pathRe.exec(t))) {
      const s = m[0].replace(/\u0000/g, '').trim();
      if (s.startsWith('/') && s.length > 1 && existsSync(s)) out.push(s);
    }
  }
  return out;
}

export function readClipboardFilePaths(): string[] {
  const formats = clipboard.availableFormats();
  const results = new Set<string>();

  const addPath = (p: string) => {
    if (p && p.startsWith('/') && existsSync(p)) results.add(p);
  };
  const addUrl = (u: string) => {
    if (!u || !u.startsWith('file://')) return;
    try { const p = fileURLToPath(u); if (p) addPath(p); } catch { /* ignore */ }
  };

  const collect = (buf: Buffer | undefined) => {
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > 2 * 1024 * 1024) return;
    // 1) 二进制 plist（NSString 数组或单个 NSString）
    const parsed = parseBinaryPlist(buf);
    if (Array.isArray(parsed)) {
      for (const x of parsed) {
        if (typeof x !== 'string') continue;
        if (x.startsWith('/')) addPath(x);
        else if (x.startsWith('file://')) addUrl(x);
      }
    } else if (typeof parsed === 'string') {
      if (parsed.startsWith('/')) addPath(parsed);
      else if (parsed.startsWith('file://')) addUrl(parsed);
    }
    // 2) file:// URL（跨平台）
    for (const u of extractFileUrls(buf)) results.add(u);
    // 3) macOS 绝对路径
    if (process.platform === 'darwin') for (const p of extractDarwinPaths(buf)) results.add(p);
  };

  // 从「字符串型」剪贴板数据里抽取路径（public.file-url 等字符串格式 readBuffer 读不到，必须走 read）
  const collectString = (s: unknown) => {
    if (typeof s !== 'string' || !s.length) return;
    if (s.startsWith('file://')) { addUrl(s); return; }
    if (s.startsWith('/') && existsSync(s)) { addPath(s); return; }
    // 字符串里可能内嵌 file:// URL 或路径
    collect(Buffer.from(s, 'utf8'));
  };

  if (process.platform === 'darwin') {
    // 遍历剪贴板的每一个格式（含动态 UTI dyn.… 与私有类型），最大化兼容 Finder 写入方式。
    // 每个格式「先二进制读、再字符串读」——Finder 复制文件常把路径放在 public.file-url /
    // com.apple.pasteboard.promised-file-url 这类【字符串型】格式里，readBuffer 对它们返回 null，
    // 必须用 clipboard.read(fmt) 取字符串才能解析到路径。
    for (const fmt of formats) {
      try { collect(clipboard.readBuffer(fmt)); } catch { /* 某些格式读取可能抛错，忽略 */ }
      try { collectString(clipboard.read(fmt)); } catch { /* 同上 */ }
    }
    // 显式按已知「文件」格式名再读一次（availableFormats 有时只暴露 dyn.…，但按标准名仍可读到）
    for (const fmt of ['NSFilenamesPboardType', 'public.file-url', 'com.apple.pasteboard.promised-file-url', 'public.url']) {
      try { collect(clipboard.readBuffer(fmt)); } catch { /* ignore */ }
      try { collectString(clipboard.read(fmt)); } catch { /* ignore */ }
    }
  } else if (process.platform === 'win32') {
    if (formats.includes('FileNameW')) {
      try {
        const buf = clipboard.readBuffer('FileNameW');
        if (Buffer.isBuffer(buf) && buf.length > 2) {
          const str = buf.toString('utf16le');
          for (const s of str.split('\u0000').filter((x) => x.length > 0)) {
            if (existsSync(s)) results.add(s);
          }
        }
      } catch {
        /* ignore */
      }
    }
  } else {
    // Linux：文件通常以 file:// URI 列表形式存在
    if (formats.includes('text/uri-list')) {
      try {
        const str = clipboard.read('text/uri-list') as string;
        for (const line of str.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('file://'))) {
          try {
            const p = fileURLToPath(line);
            if (p && existsSync(p)) results.add(p);
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  // 诊断日志（临时）：打印可用格式与解析结果；sidecar 模式下 stdout 专供协议帧，跳过
  // eslint-disable-next-line no-console
  if (process.env.DATAROOST_TRANSPORT !== 'sidecar') console.log('[DataRoost][clipboard] formats=', JSON.stringify(formats), '=> paths=', JSON.stringify([...results]));

  return [...results];
}
