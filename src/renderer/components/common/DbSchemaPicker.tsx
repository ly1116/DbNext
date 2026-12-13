import { useEffect, useState } from 'react';
import { api } from '@renderer/api';

/**
 * 库 / Schema 联动下拉选择器（统一各 Screen 的手填输入框）。
 * 连接切换 → 拉库列表；库切换 → 拉 schema 列表。
 * MySQL/Oracle 无多 schema 时回退用库名作 schema。
 */
export function DbSchemaPicker({
  connId,
  db,
  schema,
  onDbChange,
  onSchemaChange,
  compact = false,
}: {
  connId: string;
  db: string;
  schema: string;
  onDbChange: (v: string) => void;
  onSchemaChange: (v: string) => void;
  /** 紧凑模式：窄栏里用（宽 100px） */
  compact?: boolean;
}) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);

  useEffect(() => {
    setDbs([]);
    setSchemas([]);
    if (!connId) return;
    void api.listDatabases(connId).then((list) => setDbs(list ?? [])).catch(() => setDbs([]));
  }, [connId]);

  useEffect(() => {
    if (!connId) return;
    void api.listSchemas(connId, db || undefined).then((list) => {
      const arr = list ?? [];
      setSchemas(arr);
      // 通知父组件把 schema 校正为有效值（父组件可能还停在旧值）
      if (arr.length && !arr.includes(schema)) onSchemaChange(arr.includes('public') ? 'public' : arr[0]);
      else if (!arr.length && db && schema !== db) onSchemaChange(db);
    }).catch(() => setSchemas([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, db]);

  const selCls = `h-8 rounded border border-border bg-background px-2 text-xs ${compact ? 'w-[100px]' : 'max-w-[140px]'}`;

  return (
    <>
      <select value={db} onChange={(e) => onDbChange(e.target.value)} className={selCls} title="选择数据库">
        <option value="">库（默认）</option>
        {dbs.map((d) => <option key={d} value={d}>{d}</option>)}
      </select>
      <select value={schema} onChange={(e) => onSchemaChange(e.target.value)} className={selCls} title="选择 Schema">
        {(schemas.length ? schemas : [schema || 'public']).map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
    </>
  );
}
