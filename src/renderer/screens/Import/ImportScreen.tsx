import { useEffect, useRef, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { api } from '@renderer/api';
import type { DbColumn } from '@shared/types';
import type { ParsedSheet } from '@renderer/components/workbench/dbdata/importData';
import { parseTableFile } from '@renderer/components/workbench/dbdata/importData';
import { InlineError, Empty } from '@renderer/components/common/States';
import { confirmDialog } from '@renderer/components/common/PromptDialog';

/**
 * 数据导入向导（V2-IO-01）：选文件（CSV/TSV/XLSX/JSON）→ 字段映射 → 预览 → 批量写入。
 * 文件解析复用零依赖 parseTableFile；写入用 api.runSql 逐批 INSERT（每批 100 行）。
 */
export function ImportScreen({ initialConnectionId }: { initialConnectionId?: string }) {
  const [connId, setConnId] = useState(initialConnectionId ?? '');
  const [db, setDb] = useState('');
  const [schema, setSchema] = useState('public');
  const [table, setTable] = useState('');
  const [tables, setTables] = useState<string[]>([]);
  const [cols, setCols] = useState<DbColumn[]>([]);
  const [sheet, setSheet] = useState<ParsedSheet | null>(null);
  const [fileName, setFileName] = useState('');
  /** 源列索引 → 目标列名（空字符串=跳过） */
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [hasHeader, setHasHeader] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const isPg = true; // 目标列引用统一双引号（MySQL runSql 也接受），方言差异在写入时不影响

  useEffect(() => {
    if (!connId) return;
    setTable('');
    setCols([]);
    void api.listObjects(connId, 'table', schema || 'public', db || undefined).then(setTables).catch(() => setTables([]));
  }, [connId, db, schema]);

  useEffect(() => {
    if (!connId || !table) return;
    void api.listColumns(connId, schema || 'public', table, db || undefined).then((c) => {
      setCols(c);
      // 自动映射：源列名与目标列名相同（忽略大小写）
      setSheet((s) => {
        if (s) {
          const auto: Record<number, string> = {};
          s.headers.forEach((h, i) => {
            const match = c.find((col) => col.name.toLowerCase() === h.trim().toLowerCase());
            if (match) auto[i] = match.name;
          });
          setMapping(auto);
        }
        return s;
      });
    }).catch(() => setCols([]));
  }, [connId, table, db, schema]);

  const pickFile = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    setMsg(null);
    try {
      const parsed = await parseTableFile(f);
      setSheet(parsed);
      setFileName(f.name);
      const auto: Record<number, string> = {};
      parsed.headers.forEach((h, i) => {
        const match = cols.find((col) => col.name.toLowerCase() === h.trim().toLowerCase());
        if (match) auto[i] = match.name;
      });
      setMapping(auto);
    } catch (e) {
      setError((e as Error).message);
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const dataRows = sheet ? (hasHeader ? sheet.rows.slice(1) : sheet.rows) : [];
  const mappedCols = Object.values(mapping).filter(Boolean);
  const q = (n: string) => (isPg ? `"${n.replace(/"/g, '""')}"` : `\`${n}\``);
  const literal = (v: string, col?: DbColumn): string => {
    if (v === '' || v == null) return 'NULL';
    const dt = (col?.dataType || '').toLowerCase();
    if (/int|decimal|float|double|numeric|serial|number/i.test(dt) && /^-?[\d.]+$/.test(v.trim())) return v.trim();
    return `'${v.replace(/'/g, "''")}'`;
  };

  const doImport = () => void (async () => {
    if (!sheet || !connId || !table || !mappedCols.length) return;
    if (!(await confirmDialog({ title: `导入 ${dataRows.length} 行到 ${table}？`, description: `映射 ${mappedCols.length} 列，每 100 行一条 INSERT。`, okText: '导入', danger: true }))) return;
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const qt = schema ? `${q(schema)}.${q(table)}` : q(table);
      const indices = Object.entries(mapping).filter(([, v]) => !!v).map(([k]) => Number(k));
      const targetNames = indices.map((i) => mapping[i]);
      const names = targetNames.map(q).join(', ');
      let ok = 0;
      for (let i = 0; i < dataRows.length; i += 100) {
        const batch = dataRows.slice(i, i + 100).filter((r) => r.some((v) => v !== ''));
        if (!batch.length) continue;
        const vals = batch.map((r) => `(${indices.map((srcIdx, j) => literal(r[srcIdx] ?? '', cols.find((c) => c.name === targetNames[j]))).join(', ')})`).join(',\n');
        await api.runSql(connId, `INSERT INTO ${qt} (${names}) VALUES\n${vals};`, db || undefined);
        ok += batch.length;
      }
      setMsg(`成功导入 ${ok} 行`);
    } catch (e) {
      setError(`导入失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  })();

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="数据导入向导"
        subtitle="CSV / TSV / Excel(.xlsx) / JSON → 表 · 字段映射 + 自动匹配 + 批量写入"
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(280px,320px)_1fr] xl:overflow-hidden">
        {/* 左栏：配置 */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          <div className="rounded-lg border border-border bg-card p-3">
            <h3 className="mb-2 text-[13px] font-semibold">① 目标表</h3>
            <div className="flex flex-col gap-2">
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-[11px] text-muted-foreground">连接</span><ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" /></label>
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-[11px] text-muted-foreground">库</span><Input value={db} onChange={(e) => setDb(e.target.value)} placeholder="留空=默认库" className="h-8 flex-1 text-[12px]" /></label>
              <label className="flex items-center gap-2"><span className="w-12 shrink-0 text-[11px] text-muted-foreground">Schema</span><Input value={schema} onChange={(e) => setSchema(e.target.value)} placeholder="public" className="h-8 flex-1 text-[12px]" /></label>
              <label className="flex items-center gap-2">
                <span className="w-12 shrink-0 text-[11px] text-muted-foreground">表</span>
                <select value={table} onChange={(e) => setTable(e.target.value)} className="h-8 min-w-0 flex-1 rounded border border-border bg-background px-2 text-[12px]">
                  <option value="">选择表…</option>
                  {tables.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card p-3">
            <h3 className="mb-2 text-[13px] font-semibold">② 源文件</h3>
            <input ref={fileRef} type="file" accept=".csv,.tsv,.txt,.xlsx,.json" className="hidden" onChange={(e) => void pickFile(e.target.files?.[0])} />
            <Button variant="outline" size="sm" className="h-8 w-full" onClick={() => fileRef.current?.click()}>选择文件…</Button>
            {fileName && <p className="mt-2 truncate text-[11px] text-muted-foreground" title={fileName}>{fileName}</p>}
            <label className="mt-2 flex items-center gap-2 text-[11px]">
              <input type="checkbox" checked={hasHeader} onChange={(e) => setHasHeader(e.target.checked)} className="accent-primary" />
              首行是列名
            </label>
          </div>

          {error && <InlineError text={error} tone="prod" />}
          {msg && <div className="text-[12px] text-success">{msg}</div>}
          <Button onClick={() => void doImport()} disabled={busy || !sheet || !table || !mappedCols.length || !dataRows.length} className="h-9 w-full text-[12px]">
            {busy ? '导入中…' : `导入 ${dataRows.length} 行`}
          </Button>
          <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">
            目标列必填映射；空单元格写入 NULL。数值列按正则识别，其余按字符串处理。建议先在小表验证。
          </p>
        </div>

        {/* 右栏：映射 + 预览 */}
        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {!sheet ? (
            <Empty text="选择源文件后显示字段映射与数据预览" />
          ) : (
            <>
              <div className="shrink-0 rounded-lg border border-border bg-card p-3">
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="text-[13px] font-semibold">③ 字段映射</h3>
                  <Badge variant="secondary" className="border-0 text-[10px]">{mappedCols.length}/{sheet.headers.length} 已映射</Badge>
                </div>
                <div className="grid grid-cols-[1fr_24px_1fr] gap-1.5">
                  {sheet.headers.map((h, i) => (
                    <div key={i} className="contents">
                      <div className="truncate rounded bg-muted/50 px-2 py-1.5 text-[11px]" title={h}>{h || `列 ${i + 1}`}</div>
                      <div className="flex items-center justify-center text-muted-foreground">→</div>
                      <select
                        value={mapping[i] ?? ''}
                        onChange={(e) => setMapping((m) => ({ ...m, [i]: e.target.value }))}
                        className="h-7 min-w-0 rounded border border-border bg-background px-1.5 text-[11px]"
                      >
                        <option value="">（跳过）</option>
                        {cols.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-[11px]">
                  <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur">
                    <tr className="border-b border-border text-left text-muted-foreground">
                      <th className="whitespace-nowrap px-2 py-1.5 font-medium">#</th>
                      {sheet.headers.map((h, i) => (
                        <th key={i} className={`whitespace-nowrap px-2 py-1.5 font-medium ${mapping[i] ? '' : 'opacity-40'}`}>{h || `列 ${i + 1}`}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(hasHeader ? sheet.rows.slice(1, 101) : sheet.rows.slice(0, 100)).map((r, i) => (
                      <tr key={i} className="border-b border-border/50 hover:bg-secondary/40">
                        <td className="px-2 py-1 text-muted-foreground">{i + 1}</td>
                        {sheet.headers.map((_, j) => (
                          <td key={j} className={`max-w-[200px] truncate px-2 py-1 font-mono text-muted-foreground ${mapping[j] ? '' : 'opacity-40'}`} title={r[j] ?? ''}>{r[j] ?? ''}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="shrink-0 text-[11px] text-muted-foreground">预览前 100 行 · 共 {dataRows.length} 行待导入</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
