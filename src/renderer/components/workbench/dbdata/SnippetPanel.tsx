import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Textarea } from '@renderer/components/ui/textarea';
import { api } from '@renderer/api';
import type { SqlSnippet } from '@shared/types';
import { promptDialog, confirmDialog } from '@renderer/components/common/PromptDialog';

/** 模板里的 ${var} 占位符 */
const VAR_RE = /\$\{([^}]+)\}/g;

/** 把模板里的 ${var} 逐个提示用户填值并替换；取消返回 null */
async function fillVariables(sql: string): Promise<string | null> {
  const vars = [...new Set([...sql.matchAll(VAR_RE)].map((m) => m[1].trim()))];
  let out = sql;
  for (const name of vars) {
    const v = await promptDialog({ title: `变量 ${name}：输入值`, placeholder: name, allowEmpty: true });
    if (v === null) return null;
    out = out.replace(new RegExp(`\\$\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}`, 'g'), v);
  }
  return out;
}

/**
 * SQL 片段库面板：分类管理、${变量} 占位、插入编辑器。
 * 由 QueryTab 工具栏「片段」按钮打开。
 */
export function SnippetPanel({
  open,
  onOpenChange,
  onInsert,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onInsert: (sql: string) => void;
}) {
  const [items, setItems] = useState<SqlSnippet[]>([]);
  const [keyword, setKeyword] = useState('');
  const [category, setCategory] = useState('');
  const [editing, setEditing] = useState<SqlSnippet | null>(null);
  const [formOpen, setFormOpen] = useState(false);

  const refresh = () => { void api.listSnippets().then(setItems).catch(() => {}); };
  useEffect(() => { if (open) refresh(); }, [open]);

  const categories = useMemo(() => ['', ...new Set(items.map((x) => x.category))], [items]);
  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return items.filter((x) => (!category || x.category === category) && (!kw || x.title.toLowerCase().includes(kw) || x.sql.toLowerCase().includes(kw)));
  }, [items, keyword, category]);

  const pick = async (s: SqlSnippet) => {
    const sql = await fillVariables(s.sql);
    if (sql === null) return;
    onInsert(sql);
    onOpenChange(false);
  };

  const openNew = () => { setEditing({ id: '', title: '', category: '', sql: '', description: '', at: 0 }); setFormOpen(true); };
  const openEdit = (s: SqlSnippet) => { setEditing({ ...s }); setFormOpen(true); };
  const submitForm = async () => {
    if (!editing) return;
    await api.saveSnippet({ id: editing.id || undefined, title: editing.title, category: editing.category, sql: editing.sql, description: editing.description });
    setFormOpen(false);
    refresh();
  };
  const remove = (s: SqlSnippet) => void (async () => {
    if (!(await confirmDialog({ title: `删除片段「${s.title}」？`, okText: '删除', danger: true }))) return;
    await api.deleteSnippet(s.id);
    refresh();
  })();

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[80vh] min-w-[680px] flex-col overflow-hidden">
          <DialogHeader>
            <DialogTitle>SQL 片段库</DialogTitle>
            <DialogDescription>可复用 SQL 模板 · 用 ${'{变量名}'} 声明占位符</DialogDescription>
          </DialogHeader>

          <div className="flex shrink-0 items-center gap-2 border-b border-border pb-2">
            <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜索片段…" className="h-8 flex-1" />
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="h-8 rounded border border-border bg-background px-2 text-[12px]">
              {categories.map((c) => <option key={c} value={c}>{c || '全部分类'}</option>)}
            </select>
            <Button size="sm" className="h-8" onClick={openNew}>新建</Button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto">
            {filtered.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-muted-foreground">
                {items.length === 0 ? '还没有片段，点「新建」添加常用 SQL' : '没有匹配的片段'}
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {filtered.map((s) => (
                  <div key={s.id} className="group flex items-start gap-2 px-2 py-2 transition-colors hover:bg-secondary/50">
                    <button className="min-w-0 flex-1 text-left" onClick={() => void pick(s)}>
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-foreground">{s.title}</span>
                        <span className="rounded bg-secondary px-1.5 text-[10px] leading-4 text-muted-foreground">{s.category}</span>
                      </div>
                      {s.description && <div className="mt-0.5 text-[11px] text-muted-foreground">{s.description}</div>}
                      <pre className="mt-1 max-h-14 overflow-hidden whitespace-pre-wrap break-all font-mono text-[12px] leading-5 text-muted-foreground">{s.sql.slice(0, 240)}</pre>
                    </button>
                    <div className="flex shrink-0 gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                      <button className="text-[12px] text-muted-foreground hover:text-primary" title="编辑" onClick={() => openEdit(s)}>✎</button>
                      <button className="text-[12px] text-muted-foreground hover:text-destructive" title="删除" onClick={() => remove(s)}>✕</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="shrink-0 border-t border-border pt-2 text-[11px] text-muted-foreground">共 {items.length} 个片段 · 点击插入编辑器</div>
        </DialogContent>
      </Dialog>

      {/* 新建/编辑片段表单 */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="min-w-[520px]">
          <DialogHeader>
            <DialogTitle>{editing?.id ? '编辑片段' : '新建片段'}</DialogTitle>
          </DialogHeader>
          {editing && (
            <div className="flex flex-col gap-3">
              <div className="flex gap-2">
                <Input value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="标题" className="h-8 flex-1" />
                <Input value={editing.category} onChange={(e) => setEditing({ ...editing, category: e.target.value })} placeholder="分类" className="h-8 w-32" />
              </div>
              <Input value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} placeholder="说明（可选）" className="h-8" />
              <Textarea value={editing.sql} onChange={(e) => setEditing({ ...editing, sql: e.target.value })} placeholder={'SQL 模板，例如：\nSELECT * FROM ${table} WHERE id = ${id};'} className="min-h-32 font-mono text-[12px]" />
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setFormOpen(false)}>取消</Button>
            <Button size="sm" onClick={() => void submitForm()} disabled={!editing?.title.trim() || !editing?.sql.trim()}>保存</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
