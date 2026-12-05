import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@renderer/components/ui/card';
import { api } from '@renderer/api';
import type { DbObjectMeta, DbColumn } from '@shared/types';
import { fmtBytes, fmtNum } from './shared';

/** 表信息面板：汇总大小/行数/引擎/字符集/时间/注释 + 列统计（复用 listObjectsMeta，无需新 IPC） */
export function TableInfoPanel({
  connId,
  schema,
  table,
  db,
  kind,
}: {
  connId: string;
  schema: string;
  table: string;
  db?: string;
  kind?: string;
}) {
  const [meta, setMeta] = useState<DbObjectMeta | null>(null);
  const [cols, setCols] = useState<DbColumn[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!table) return;
    let alive = true;
    setLoading(true);
    void Promise.all([
      api.listObjectsMeta(connId, 'table', schema, db).catch(() => [] as DbObjectMeta[]),
      api.listColumns(connId, schema, table, db).catch(() => [] as DbColumn[]),
    ]).then(([metas, columns]) => {
      if (!alive) return;
      setMeta(metas.find((m) => m.name === table) ?? null);
      setCols(columns);
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connId, schema, table, db]);

  const stats = useMemo(() => {
    const nullable = cols.filter((c) => c.nullable).length;
    const pk = cols.filter((c) => c.key === 'PRI').length;
    const indexed = cols.filter((c) => c.key && c.key !== 'PRI').length;
    return { total: cols.length, nullable, pk, indexed };
  }, [cols]);

  const rows: { label: string; value: string; hint?: string }[] = [
    { label: '对象名', value: `${schema}.${table}` },
    { label: '类型', value: kind === 'view' ? '视图' : kind === 'mview' ? '物化视图' : '表' },
    { label: '行数', value: meta?.rows != null ? `${meta.rowsEstimated ? '~ ' : ''}${fmtNum(meta.rows)}` : '—', hint: meta?.rowsEstimated ? '数据库估算值' : undefined },
    { label: '大小（含索引）', value: meta?.sizeBytes != null ? fmtBytes(meta.sizeBytes) : '—' },
    { label: '存储引擎', value: meta?.engine || '—' },
    { label: '排序规则', value: meta?.collation || '—' },
    { label: '创建时间', value: meta?.createdAt || '—' },
    { label: '更新时间', value: meta?.updatedAt || '—' },
    { label: '统计分析时间', value: meta?.analyzedAt || '—' },
    { label: '注释', value: meta?.comment || '—' },
    { label: '列数', value: String(stats.total) },
    { label: '主键列', value: String(stats.pk) },
    { label: '可空列', value: String(stats.nullable) },
    { label: '索引列', value: String(stats.indexed) },
  ];

  if (loading) return <div className="flex min-h-0 flex-1 items-center justify-center text-[12px] text-muted-foreground">加载中…</div>;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3">
      <Card className="mx-auto w-full max-w-[720px]">
        <CardHeader className="pb-2">
          <CardTitle className="text-[13px]">{schema}.{table} · 对象信息</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[120px_1fr] gap-x-4 gap-y-0 text-[12px]">
            {rows.map((r) => (
              <div key={r.label} className="contents">
                <dt className="border-b border-border/50 py-1.5 text-muted-foreground">{r.label}</dt>
                <dd className="break-all border-b border-border/50 py-1.5 font-mono text-foreground">
                  {r.value}
                  {r.hint && <span className="ml-2 text-[11px] text-muted-foreground">（{r.hint}）</span>}
                </dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
      {!meta && <p className="mx-auto mt-3 max-w-[720px] text-[11px] text-muted-foreground">注：当前方言未提供该对象的扩展元数据（行数/大小等），仅显示列统计。</p>}
    </div>
  );
}
