import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs';
import { api } from '@renderer/api';
import type { DbColumn } from '@shared/types';

/**
 * 对象右键「生成脚本」对话框：基于表列元数据生成 SELECT/INSERT/UPDATE/DELETE 模板。
 * 值用占位符（${col}），用户复制到编辑器后替换即可——避免生成带真实数据的 SQL 造成误操作。
 */
export function GenerateSqlDialog({
  open,
  onOpenChange,
  connId,
  schema,
  table,
  db,
  dialect,
  onInsert,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  connId: string;
  schema: string;
  table: string;
  db?: string;
  dialect?: string;
  onInsert?: (sql: string) => void;
}) {
  const [cols, setCols] = useState<DbColumn[]>([]);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !table) return;
    setLoading(true);
    void api.listColumns(connId, schema || '', table, db)
      .then(setCols)
      .catch(() => setCols([]))
      .finally(() => setLoading(false));
  }, [open, connId, schema, table, db]);

  const q = (name: string) => (dialect === 'mysql' ? `\`${name}\`` : `"${name}"`);
  const qt = useMemo(() => (schema ? `${q(schema)}.${q(table)}` : q(table)), [schema, table, dialect]);
  const pk = useMemo(() => cols.filter((c) => c.key === 'PRI').map((c) => c.name), [cols]);
  const dataCols = useMemo(() => cols.filter((c) => !/^(serial|identity)/i.test(c.extra ?? '')), [cols]);

  const scripts = useMemo(() => {
    const all = dataCols.map((c) => q(c.name)).join(', ');
    const select = `SELECT ${all || '*'}\nFROM ${qt};`;
    const inserts = dataCols.map((c) => `\${${c.name}}`);
    const insert = `INSERT INTO ${qt} (${all})\nVALUES (${inserts.join(', ')});`;
    const pkWhere = pk.length
      ? pk.map((c) => `${q(c)} = \${${c}}`).join('\n  AND ')
      : '-- 无主键：请手动指定 WHERE 条件';
    const sets = dataCols.filter((c) => !pk.includes(c.name)).map((c) => `${q(c.name)} = \${${c.name}}`).join(',\n  ') || '-- 无非主键列';
    const update = `UPDATE ${qt}\nSET ${sets}\nWHERE ${pkWhere};`;
    const del = `DELETE FROM ${qt}\nWHERE ${pkWhere};`;
    const ddlCols = cols.map((c) => `  ${q(c.name)} ${c.fullType || c.dataType || 'TEXT'}${c.nullable ? '' : ' NOT NULL'}`).join(',\n');
    const ddl = `CREATE TABLE ${qt} (\n${ddlCols}${pk.length ? `,\n  PRIMARY KEY (${pk.map((c) => q(c)).join(', ')})` : ''}\n);`;
    return { select, insert, update, delete: del, ddl };
  }, [cols, dataCols, pk, qt, dialect]);

  const copy = async (key: string, sql: string) => {
    try {
      await api.clipboardWrite(sql);
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* 忽略 */ }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] min-w-[700px] flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>生成脚本 · {table}</DialogTitle>
          <DialogDescription>
            {pk.length ? `主键：${pk.join(', ')}` : '未识别到主键，UPDATE/DELETE 的 WHERE 需手动补全'} · 值以 ${'{列名}'} 占位
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="p-6 text-center text-[12px] text-muted-foreground">读取列元数据…</div>
        ) : cols.length === 0 ? (
          <div className="p-6 text-center text-[12px] text-muted-foreground">没有读取到列信息</div>
        ) : (
          <Tabs defaultValue="select" className="flex min-h-0 flex-1 flex-col">
            <TabsList>
              <TabsTrigger value="select">SELECT</TabsTrigger>
              <TabsTrigger value="insert">INSERT</TabsTrigger>
              <TabsTrigger value="update">UPDATE</TabsTrigger>
              <TabsTrigger value="delete">DELETE</TabsTrigger>
              <TabsTrigger value="ddl">DDL</TabsTrigger>
            </TabsList>
            {(['select', 'insert', 'update', 'delete', 'ddl'] as const).map((key) => (
              <TabsContent key={key} value={key} className="mt-2 flex min-h-0 flex-1 flex-col gap-2">
                <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/40 p-3 font-mono text-[12px] leading-5">{scripts[key]}</pre>
                <div className="flex shrink-0 justify-end gap-2">
                  {onInsert && <Button variant="outline" size="sm" onClick={() => { onInsert(scripts[key]); onOpenChange(false); }}>插入编辑器</Button>}
                  <Button size="sm" onClick={() => void copy(key, scripts[key])}>{copied === key ? '已复制' : '复制'}</Button>
                </div>
              </TabsContent>
            ))}
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
