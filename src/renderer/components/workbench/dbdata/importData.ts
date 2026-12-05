/**
 * 表数据导入解析（零依赖）：CSV / TSV / XLSX。
 *
 * - CSV/TSV：前端手写解析器，支持引号包裹、双引号转义、BOM、多种分隔符。
 * - XLSX：本质为 ZIP + XML，用浏览器原生 DecompressionStream('deflate-raw')
 *   解压各条目、DOMParser 解析 sharedStrings / styles / worksheet，不引入
 *   SheetJS 等第三方库（避免联网装包与主包膨胀）。
 * - 旧版 .xls（BIFF）不支持，提示另存为 .xlsx / .csv。
 */

export interface ParsedSheet {
  /** 首行（表头），已 trim */
  headers: string[];
  /** 数据行，按列顺序对齐 headers */
  rows: string[][];
}

const utf8 = new TextDecoder('utf-8');

/** 根据首行猜测分隔符：逗号 / 制表符 / 分号 / 竖线，取出现次数最多者 */
function sniffDelimiter(firstLine: string): string {
  let best = ',';
  let bestCount = 0;
  for (const d of [',', '\t', ';', '|']) {
    const count = firstLine.split(d).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = d;
    }
  }
  return best;
}

/** 解析 CSV / TSV 文本为表头 + 数据行 */
export function parseDelimited(text: string, delimiter?: string): ParsedSheet {
  const s = text.replace(/^\uFEFF/, '');
  const d = delimiter ?? sniffDelimiter(s.split(/\r?\n/, 1)[0] ?? '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === d) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const clean = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (clean.length === 0) return { headers: [], rows: [] };
  return {
    headers: clean[0].map((h) => h.trim().replace(/^\uFEFF/, '')),
    rows: clean.slice(1),
  };
}

/* ——————————————— XLSX（ZIP + XML，零依赖）——————————————— */

interface ZipEntry {
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

/** 解压 deflate-raw 条目 */
async function inflateRaw(comp: Uint8Array, expected: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前环境不支持 XLSX 解压，请另存为 CSV 后导入');
  }
  const ds = new DecompressionStream('deflate-raw');
  // 复制到独立 ArrayBuffer，规避 TS 5.7 Uint8Array<ArrayBufferLike> 与 BlobPart 的类型不兼容
  const owned = new Uint8Array(comp.byteLength);
  owned.set(comp);
  const stream = new Blob([owned]).stream().pipeThrough(ds);
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  if (expected && out.length !== expected) {
    // 长度不一致通常是解压链异常；仍返回数据让上层按 XML 解析结果决定是否报错
  }
  return out;
}

/** 读取 ZIP 中央目录，返回「内部路径 → 解压后字节」 */
async function readZip(buf: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const dv = new DataView(buf);
  const bytes = new Uint8Array(buf);

  // 从尾部定位 EOCD（0x06054b50），最多回看 64KB + 22 字节
  let eocd = -1;
  const min = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 XLSX（ZIP）文件');

  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const result = new Map<string, Uint8Array>();
  const nameDecoder = new TextDecoder('utf-8');

  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) throw new Error('XLSX 中央目录损坏');
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const uncompSize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOffset = dv.getUint32(off + 42, true);
    const name = nameDecoder.decode(bytes.subarray(off + 46, off + 46 + nameLen));

    const entry: ZipEntry = { method, compSize, uncompSize, localOffset };
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + entry.compSize);
    const data = entry.method === 0 ? comp : await inflateRaw(comp, entry.uncompSize);
    result.set(name, data);

    off += 46 + nameLen + extraLen + commentLen;
  }
  return result;
}

/** 解析 XML 字节为 Document */
function parseXml(data: Uint8Array): Document {
  const doc = new DOMParser().parseFromString(utf8.decode(data), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) throw new Error('XLSX 内部 XML 解析失败');
  return doc;
}

/** 读取共享字符串表 */
function readSharedStrings(doc: Document | undefined): string[] {
  if (!doc) return [];
  return Array.from(doc.getElementsByTagName('si')).map((si) =>
    Array.from(si.getElementsByTagName('t'))
      .map((t) => t.textContent ?? '')
      .join(''),
  );
}

/** 读取「日期样式」的 cellXfs 下标集合（这些样式的数值单元格需按 Excel 日期序列转换） */
function readDateStyles(doc: Document | undefined): Set<number> {
  const styles = new Set<number>();
  if (!doc) return styles;
  const customDate = new Set<number>();
  for (const nf of Array.from(doc.getElementsByTagName('numFmt'))) {
    const code = (nf.getAttribute('formatCode') ?? '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/"[^"]*"/g, '');
    if (/[yYmMdDhHsS]/.test(code)) customDate.add(Number(nf.getAttribute('numFmtId')));
  }
  const xfsRoot = doc.getElementsByTagName('cellXfs')[0];
  if (xfsRoot) {
    Array.from(xfsRoot.getElementsByTagName('xf')).forEach((xf, i) => {
      const id = Number(xf.getAttribute('numFmtId') ?? 0);
      if (
        (id >= 14 && id <= 22) ||
        (id >= 27 && id <= 36) ||
        (id >= 45 && id <= 47) ||
        (id >= 50 && id <= 58) ||
        customDate.has(id)
      ) {
        styles.add(i);
      }
    });
  }
  return styles;
}

/** Excel 单元格引用（如 "C3"）→ 列下标（0 起） */
function colIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return Math.max(0, n - 1);
}

/** Excel 1900 日期序列 → 'YYYY-MM-DD HH:mm:ss' */
function excelSerialToDate(serial: number): string {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** 解析 XLSX ArrayBuffer，取第一张工作表 */
export async function parseXlsx(buf: ArrayBuffer): Promise<ParsedSheet> {
  const files = await readZip(buf);

  let shared: string[] = [];
  let dateStyles = new Set<number>();
  for (const [name, data] of files) {
    if (/^xl\/sharedStrings\.xml$/i.test(name)) shared = readSharedStrings(parseXml(data));
    if (/^xl\/styles\.xml$/i.test(name)) dateStyles = readDateStyles(parseXml(data));
  }

  let sheetData: Uint8Array | undefined;
  for (const [name, data] of files) {
    if (/^xl\/worksheets\/sheet1\.xml$/i.test(name)) {
      sheetData = data;
      break;
    }
  }
  if (!sheetData) {
    for (const [name, data] of files) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) {
        sheetData = data;
        break;
      }
    }
  }
  if (!sheetData) throw new Error('XLSX 中没有找到工作表');

  const doc = parseXml(sheetData);
  const out: string[][] = [];
  for (const rowEl of Array.from(doc.getElementsByTagName('row'))) {
    const cells: string[] = [];
    for (const c of Array.from(rowEl.getElementsByTagName('c'))) {
      const idx = colIndex(c.getAttribute('r') ?? '');
      const t = c.getAttribute('t') ?? '';
      const style = Number(c.getAttribute('s') ?? 0);
      let value = '';
      if (t === 'inlineStr') {
        value = Array.from(c.getElementsByTagName('t'))
          .map((n) => n.textContent ?? '')
          .join('');
      } else {
        const raw = c.getElementsByTagName('v')[0]?.textContent ?? '';
        if (t === 's') value = shared[Number(raw)] ?? '';
        else if (t === 'b') value = raw === '1' ? 'true' : 'false';
        else if (t === 'e') value = raw;
        else if (raw !== '') {
          value = dateStyles.has(style) && /^\d+(\.\d+)?$/.test(raw)
            ? excelSerialToDate(Number(raw))
            : raw;
        }
      }
      while (cells.length <= idx) cells.push('');
      cells[idx] = value;
    }
    out.push(cells);
  }

  const clean = out.filter((r) => r.some((c) => c.trim() !== ''));
  if (clean.length === 0) return { headers: [], rows: [] };
  return {
    headers: clean[0].map((h) => h.trim().replace(/^\uFEFF/, '')),
    rows: clean.slice(1),
  };
}

/** 统一入口：按文件后缀选择解析器 */
export async function parseTableFile(file: File): Promise<ParsedSheet> {
  const name = file.name.toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.tsv') || name.endsWith('.txt')) {
    return parseDelimited(await file.text());
  }
  if (name.endsWith('.xlsx')) {
    return parseXlsx(await file.arrayBuffer());
  }
  if (name.endsWith('.json')) {
    const text = await file.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch (e) { throw new Error(`JSON 解析失败：${(e as Error).message}`); }
    const arr = Array.isArray(data) ? data : (data && typeof data === 'object' ? [data] : []);
    if (!arr.length) throw new Error('JSON 文件里没有可导入的对象数组');
    // 取所有对象的键并集作为表头（保持首次出现顺序）
    const headers: string[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      for (const k of Object.keys(item as Record<string, unknown>)) if (!headers.includes(k)) headers.push(k);
    }
    if (!headers.length) throw new Error('JSON 对象里没有可导入的字段');
    const rows = arr.map((item) => headers.map((h) => {
      const v = (item as Record<string, unknown> | null)?.[h];
      if (v == null) return '';
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    }));
    return { headers, rows };
  }
  if (name.endsWith('.xls')) {
    throw new Error('暂不支持旧版 .xls，请另存为 .xlsx 或 .csv 或 .json 后再导入');
  }
  throw new Error('不支持的文件格式，请选择 .csv / .tsv / .xlsx / .json');
}
