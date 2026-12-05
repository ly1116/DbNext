import { useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs';
import { downloadFile, fmtBytes } from './shared';

/** 把各种二进制形态统一转成 Uint8Array */
function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(v)) return new Uint8Array(v);
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    if (o.type === 'Buffer' && Array.isArray(o.data)) return new Uint8Array(o.data as number[]);
  }
  if (typeof v === 'string') return new TextEncoder().encode(v);
  return new Uint8Array();
}

/** 十六进制 dump（每行 16 字节，左偏移 + 右 ASCII） */
function hexDump(bytes: Uint8Array, limit: number): string {
  const lines: string[] = [];
  const n = Math.min(bytes.length, limit);
  for (let off = 0; off < n; off += 16) {
    const slice = bytes.slice(off, Math.min(off + 16, n));
    const hex = [...slice].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(16 * 3 - 1, ' ');
    const ascii = [...slice].map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${off.toString(16).padStart(8, '0')}  ${hex}  |${ascii}|`);
  }
  if (bytes.length > n) lines.push(`\n… 仅显示前 ${fmtBytes(n)}，共 ${fmtBytes(bytes.length)}`);
  return lines.join('\n');
}

/**
 * BLOB 大字段查看器：文本 / 十六进制 / 图片 三视图 + 下载。
 * 值来自数据网格单元格（Buffer/Uint8Array/IPC Buffer 对象）。
 */
export function BlobViewer({
  open,
  onOpenChange,
  value,
  column,
  tableName,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  value: unknown;
  column: string;
  tableName?: string;
}) {
  const [view, setView] = useState('hex');
  const bytes = useMemo(() => (open ? toBytes(value) : new Uint8Array()), [open, value]);
  const previewLimit = 256 * 1024;

  const text = useMemo(() => {
    if (bytes.length > previewLimit) return '(内容过大，仅十六进制可预览前 256KB；下载后查看完整内容)';
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }, [bytes]);
  const hex = useMemo(() => hexDump(bytes, previewLimit), [bytes]);
  const dataUrl = useMemo(() => {
    if (bytes.length === 0 || bytes.length > 8 * 1024 * 1024) return '';
    // 嗅探图片类型
    const b = bytes;
    let mime = '';
    if (b[0] === 0xff && b[1] === 0xd8) mime = 'image/jpeg';
    else if (b[0] === 0x89 && b[1] === 0x50) mime = 'image/png';
    else if (b[0] === 0x47 && b[1] === 0x49) mime = 'image/gif';
    else if (b[0] === 0x42 && b[1] === 0x4d) mime = 'image/bmp';
    if (!mime) return '';
    let bin = '';
    for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode(...b.slice(i, i + 8192));
    return `data:${mime};base64,${btoa(bin)}`;
  }, [bytes]);

  const doDownload = () => {
    const filename = `${tableName ? `${tableName}_` : ''}${column}_${Date.now()}.bin`;
    downloadFile(filename, 'application/octet-stream', bytes);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] min-w-[720px] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>BLOB 查看器 · {column}</DialogTitle>
          <DialogDescription>{fmtBytes(bytes.length)}{tableName ? ` · ${tableName}` : ''}</DialogDescription>
        </DialogHeader>

        <Tabs value={view} onValueChange={setView} className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between">
            <TabsList>
              <TabsTrigger value="hex">十六进制</TabsTrigger>
              <TabsTrigger value="text">文本</TabsTrigger>
              <TabsTrigger value="image" disabled={!dataUrl}>图片</TabsTrigger>
            </TabsList>
            <Button variant="outline" size="sm" className="h-7" onClick={doDownload} disabled={!bytes.length}>下载</Button>
          </div>

          <TabsContent value="hex" className="mt-2 min-h-0 flex-1 overflow-auto">
            <pre className="whitespace-pre bg-muted/30 p-3 font-mono text-[11px] leading-5">{hex}</pre>
          </TabsContent>
          <TabsContent value="text" className="mt-2 min-h-0 flex-1 overflow-auto">
            <pre className="whitespace-pre-wrap break-all bg-muted/30 p-3 font-mono text-[12px] leading-5">{text || '(空)'}</pre>
          </TabsContent>
          <TabsContent value="image" className="mt-2 flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/30">
            {dataUrl ? <img src={dataUrl} alt={column} className="max-h-full max-w-full object-contain" /> : <span className="text-[12px] text-muted-foreground">不是可识别的图片格式（或超过 8MB）</span>}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
