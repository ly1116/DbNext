import { useEffect, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { api } from '@renderer/api';
import { ErrorBox } from '@renderer/components/common/States';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Textarea } from '@renderer/components/ui/textarea';
import { Checkbox } from '@renderer/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select';
import type { DbForeignKey, DbIndex, DbTrigger } from '@shared/types';
import { ddlInputCls } from './tableTab.utils';

/** DDL 弹窗统一下拉（复用 UI Select；Radix 不允许空字符串 value，用哨兵值回退） */
function DdlSelect({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  const NONE = '__dataroost_none__';
  return (
    <Select value={value || NONE} onValueChange={(v) => onChange(v === NONE ? '' : v)}>
      <SelectTrigger className={`${ddlInputCls} h-7 w-full px-2 py-0`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value || NONE} value={o.value || NONE}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function IndexListView({ items, loading, error, ddlMsg, onReload, onAdd }: { items: DbIndex[]; loading: boolean; error: string | null; ddlMsg?: string | null; onReload: () => void; onAdd: () => void }) {
  if (error)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <ErrorBox message={`加载索引失败：${error}`} onRetry={onReload} />
      </div>
    );
  if (loading && items.length === 0)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">加载索引…</div>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      {/* 卡头：bar + 标题 + 索引数 pill + 操作结果提示 + 新增（对齐「用户与权限管理」卡头） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">索引</span>
        <span className="shrink-0 rounded-full border border-border/70 bg-muted px-2 text-[length:calc(var(--pref-fs)*0.82)] leading-4 tabular-nums text-muted-foreground">
          {items.length} 个
        </span>
        {ddlMsg && <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">{ddlMsg}</span>}
        <Button size="sm" className="ml-auto shrink-0" onClick={onAdd} title="新增索引（CREATE INDEX）">
          <Icon name="plus-2" className="h-3.5 w-3.5" strokeWidth={2.5} />
          新增索引
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {/* 固定布局 + 百分比列宽用内联 style：复用 dev 服务的 JIT 缓存可能停更，内联保证生效 */}
        <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]" style={{ tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '5%' }} />
            <col style={{ width: '22%' }} />
            <col />
            <col style={{ width: '8%' }} />
            <col style={{ width: '10%' }} />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr className="bg-muted">
              <th className="w-9 border-b-2 border-r border-border bg-background px-1 py-1 text-right text-muted-foreground">#</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">索引名</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">列</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-center font-medium text-foreground">唯一</th>
              <th className="whitespace-nowrap border-b-2 border-border bg-muted px-2 py-1 text-left font-medium text-foreground">方法</th>
            </tr>
          </thead>
          <tbody>
            {items.map((ix, i) => (
              <tr key={ix.name} className="hover:bg-secondary/60">
                <td className="border-b border-r border-border bg-background px-1 py-[3px] text-right text-muted-foreground tabular-nums">{i + 1}</td>
                <td className="border-b border-r border-border px-2 py-[3px] text-foreground"><span className="block truncate" title={ix.name}>{ix.name}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-muted-foreground"><span className="block truncate" title={ix.columns.join(', ')}>{ix.columns.join(', ')}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-center">
                  {ix.unique ? <span className="rounded-md border border-border bg-secondary px-1 text-[length:calc(var(--pref-fs)*0.82)] leading-4 text-secondary-foreground">唯一</span> : ''}
                </td>
                <td className="whitespace-nowrap border-b border-border px-2 py-[3px] text-muted-foreground">{ix.method ?? ''}</td>
              </tr>
            ))}
            {items.length === 0 && !loading && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">无索引</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 表设计器「外键」子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
export function ForeignKeyListView({ items, loading, error, ddlMsg, onReload, onAdd }: { items: DbForeignKey[]; loading: boolean; error: string | null; ddlMsg?: string | null; onReload: () => void; onAdd: () => void }) {
  if (error)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <ErrorBox message={`加载外键失败：${error}`} onRetry={onReload} />
      </div>
    );
  if (loading && items.length === 0)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">加载外键…</div>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      {/* 卡头：bar + 标题 + 外键数 pill + 操作结果提示 + 新增（对齐「用户与权限管理」卡头） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">外键</span>
        <span className="shrink-0 rounded-full border border-border/70 bg-muted px-2 text-[length:calc(var(--pref-fs)*0.82)] leading-4 tabular-nums text-muted-foreground">
          {items.length} 个
        </span>
        {ddlMsg && <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">{ddlMsg}</span>}
        <Button size="sm" className="ml-auto shrink-0" onClick={onAdd} title="新增外键（ALTER TABLE ADD CONSTRAINT … FOREIGN KEY）">
          <Icon name="plus-2" className="h-3.5 w-3.5" strokeWidth={2.5} />
          新增外键
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {/* 固定布局 + 百分比列宽用内联 style：复用 dev 服务的 JIT 缓存可能停更，内联保证生效 */}
        <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]" style={{ tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '5%' }} />
            <col style={{ width: '18%' }} />
            <col style={{ width: '17%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '17%' }} />
            <col />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr className="bg-muted">
              <th className="w-9 border-b-2 border-r border-border bg-background px-1 py-1 text-right text-muted-foreground">#</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">约束名</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">本表列</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">引用表</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">引用列</th>
              <th className="whitespace-nowrap border-b-2 border-border bg-muted px-2 py-1 text-left font-medium text-foreground">删除/更新</th>
            </tr>
          </thead>
          <tbody>
            {items.map((fk, i) => (
              <tr key={fk.name} className="hover:bg-secondary/60">
                <td className="border-b border-r border-border bg-background px-1 py-[3px] text-right text-muted-foreground tabular-nums">{i + 1}</td>
                <td className="border-b border-r border-border px-2 py-[3px] text-foreground"><span className="block truncate" title={fk.name}>{fk.name}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-muted-foreground"><span className="block truncate" title={fk.columns.join(', ')}>{fk.columns.join(', ')}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-foreground">{fk.refTable}</td>
                <td className="border-b border-r border-border px-2 py-[3px] text-muted-foreground"><span className="block truncate" title={fk.refColumns.join(', ')}>{fk.refColumns.join(', ')}</span></td>
                <td className="whitespace-nowrap border-b border-border px-2 py-[3px] text-muted-foreground">{[fk.onDelete, fk.onUpdate].filter(Boolean).join(' / ')}</td>
              </tr>
            ))}
            {items.length === 0 && !loading && <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">无外键</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 表设计器「触发器」子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
export function TriggerListView({ items, loading, error, ddlMsg, onReload, onAdd, onDrop, onToggle, canToggle }: {
  items: DbTrigger[];
  loading: boolean;
  error: string | null;
  ddlMsg?: string | null;
  onReload: () => void;
  onAdd: () => void;
  onDrop?: (name: string) => void;
  onToggle?: (name: string, enable: boolean) => void;
  canToggle?: boolean;
}) {
  if (error)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <ErrorBox message={`加载触发器失败：${error}`} onRetry={onReload} />
      </div>
    );
  if (loading && items.length === 0)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">加载触发器…</div>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      {/* 卡头：bar + 标题 + 触发器数 pill + 操作结果提示 + 新增（对齐「用户与权限管理」卡头） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">触发器</span>
        <span className="shrink-0 rounded-full border border-border/70 bg-muted px-2 text-[length:calc(var(--pref-fs)*0.82)] leading-4 tabular-nums text-muted-foreground">
          {items.length} 个
        </span>
        {ddlMsg && <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">{ddlMsg}</span>}
        <Button size="sm" className="ml-auto shrink-0" onClick={onAdd} title="新增触发器（CREATE TRIGGER）">
          <Icon name="plus-2" className="h-3.5 w-3.5" strokeWidth={2.5} />
          新增触发器
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {/* 固定布局 + 百分比列宽用内联 style：复用 dev 服务的 JIT 缓存可能停更，内联保证生效 */}
        <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]" style={{ tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '5%' }} />
            <col style={{ width: '22%' }} />
            <col style={{ width: '20%' }} />
            <col style={{ width: '15%' }} />
            <col style={{ width: '14%' }} />
            <col />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr className="bg-muted">
              <th className="w-9 border-b-2 border-r border-border bg-background px-1 py-1 text-right text-muted-foreground">#</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">触发器名</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">表</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">时机</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">事件</th>
              <th className="whitespace-nowrap border-b-2 border-border bg-muted px-2 py-1 text-left font-medium text-foreground">操作</th>
            </tr>
          </thead>
          <tbody>
            {items.map((tg, i) => (
              <tr key={tg.name} className="hover:bg-secondary/60">
                <td className="border-b border-r border-border bg-background px-1 py-[3px] text-right text-muted-foreground tabular-nums">{i + 1}</td>
                <td className="border-b border-r border-border px-2 py-[3px] text-foreground"><span className="block truncate" title={tg.body ? `${tg.name}\n\n${tg.body}` : tg.name}>{tg.name}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-muted-foreground"><span className="block truncate" title={tg.table}>{tg.table}</span></td>
                <td className="border-b border-r border-border px-2 py-[3px] text-foreground">{tg.timing}</td>
                <td className="border-b border-r border-border px-2 py-[3px] text-muted-foreground">{tg.events}</td>
                <td className="border-b border-border px-2 py-[3px]">
                  <span className="flex items-center gap-1">
                    {canToggle && onToggle && <button className="text-2xs text-primary hover:underline" title="禁用/启用触发器" onClick={() => onToggle(tg.name, false)}>禁用</button>}
                    {onDrop && <button className="text-2xs text-destructive hover:underline" title="删除触发器" onClick={() => onDrop(tg.name)}>删除</button>}
                  </span>
                </td>
              </tr>
            ))}
            {items.length === 0 && !loading && <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">无触发器</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 表设计器「触发器」子页（对齐「用户与权限管理」页的卡片 + 表格语言） */
export const SQL_KEYWORDS = new Set([
  'create', 'table', 'primary', 'key', 'not', 'null', 'default', 'comment', 'on', 'column', 'index', 'unique',
  'constraint', 'references', 'foreign', 'alter', 'add', 'drop', 'and', 'or', 'if', 'exists', 'identity', 'always',
  'by', 'asc', 'desc', 'check', 'using', 'with', 'without', 'generated', 'as', 'select', 'from', 'where', 'insert',
  'into', 'values', 'update', 'set', 'delete', 'order', 'group', 'limit', 'cascade', 'restrict', 'is', 'in', 'like',
  'ilike', 'between', 'auto_increment', 'autoincrement', 'collate', 'sequence', 'trigger', 'before', 'after', 'each',
  'row', 'begin', 'end', 'commit', 'grant', 'revoke', 'view', 'materialized', 'returns', 'language', 'plpgsql',
]);
export const SQL_TYPES = new Set([
  'bigint', 'bigserial', 'binary', 'bit', 'boolean', 'bool', 'bytea', 'char', 'character', 'clob', 'date', 'datetime',
  'decimal', 'double', 'enum', 'float', 'int', 'int2', 'int4', 'int8', 'integer', 'interval', 'json', 'jsonb',
  'mediumint', 'number', 'numeric', 'nchar', 'nvarchar', 'precision', 'real', 'serial', 'serial4', 'serial8',
  'smallint', 'smallserial', 'text', 'time', 'timestamp', 'timestamptz', 'tinyint', 'uuid', 'varchar', 'varchar2', 'year',
]);

export function highlightSql(code: string): React.ReactNode[] {
  const re = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w$]*)|(\s+)|(.)/g;
  const out: React.ReactNode[] = [];
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(code))) {
    const [tok, com, str, num, word, ws] = m;
    const key = i++;
    if (com) out.push(<span key={key} className="italic text-muted-foreground">{tok}</span>);
    else if (str) out.push(<span key={key} className="text-str">{tok}</span>);
    else if (num) out.push(<span key={key} className="text-num">{tok}</span>);
    else if (word) {
      const low = tok.toLowerCase();
      if (SQL_KEYWORDS.has(low)) out.push(<span key={key} className="font-medium text-purple">{tok}</span>);
      else if (SQL_TYPES.has(low)) out.push(<span key={key} className="text-blue">{tok}</span>);
      else out.push(<span key={key}>{tok}</span>);
    } else out.push(<span key={key} className={ws ? undefined : 'text-muted-foreground'}>{tok}</span>);
  }
  return out;
}

/**
 * 表设计器「SQL 预览」子页：展示由元数据合成的 CREATE TABLE + 索引/外键/触发器（行号 + SQL 语法高亮）。
 * 传入 onSave 时（视图/物化视图）额外提供「编辑 / 保存」——视图的真实 CREATE VIEW 定义可直接改并保存。
 */
export function DdlView({ ddl, loading, error, onSave }: { ddl: string; loading: boolean; error: string | null; onSave?: (sql: string) => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const [hideSchema, setHideSchema] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  /** 外部 ddl 更新时（如保存后重新加载）同步退出编辑态 */
  useEffect(() => { if (!editing) setDraft(ddl ?? ''); }, [ddl, editing]);

  const doSave = async () => {
    if (!onSave || saving) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      await onSave(draft);
      setEditing(false);
      setSaveMsg('已保存（视图已重建）');
    } catch (e) {
      setSaveMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  /**
   * 隐藏 Schema 前缀：把 `"pdpi".table` / `pdpi.table` 简化成 `table`，SQL 更简洁。
   * 正则只匹配「引号包裹的标识符.」或「行首/空白后的标识符.」，避免误伤字符串字面量
   * （如 'user@host' 里的点）与类型限定（如 nextval('seq'::regclass)）。
   * 显示与复制共用同一份结果，保证所见即所得。
   */
  const stripSchema = (sql: string): string =>
    sql
      // "schema".  /  `schema`.  /  [schema].
      .replace(/"[\w$]+"\s*\.\s*|`[\w$]+`\s*\.\s*|\[[\w$]+\]\s*\.\s*/g, '')
      // 未加引号的 schema.（仅当出现在 CREATE/COMMENT/ALTER/TABLE/COLUMN/ON 等 DDL 关键字附近，保守起见只匹配行首缩进后）
      .replace(/^(\s*)[A-Za-z_][\w$]*\.(?=[A-Za-z_"\[])/gm, '$1');

  const effectiveDdl = hideSchema ? stripSchema(ddl ?? '') : (ddl ?? '');
  const copy = async () => {
    try {
      await api.clipboardWrite(effectiveDdl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 忽略：剪贴板不可用时静默 */
    }
  };
  // 兜底：ddl 为空或异常时显示提示，避免黑屏
  const displayDdl = effectiveDdl?.trim() ? effectiveDdl : '/* 无法生成 DDL：元数据为空或生成失败 */';
  const lines = displayDdl.split('\n');
  /** 语句数（以分号计，便于感知这份 DDL 包含几段） */
  const stmtCount = (displayDdl.match(/;/g) ?? []).length;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      {/* 卡头：bar + 标题 + 统计 pill + 复制（对齐「用户与权限管理」卡头） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">SQL 预览</span>
        {!error && !loading && (
          <span className="shrink-0 rounded-full border border-border/70 bg-muted px-2 text-[length:calc(var(--pref-fs)*0.82)] leading-4 tabular-nums text-muted-foreground">
            {lines.length} 行 · {stmtCount} 条语句
          </span>
        )}
        <label className="flex shrink-0 cursor-pointer select-none items-center gap-1 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground" title="勾选后隐藏 DDL 里的 Schema 前缀（如 pdpi.），显示与复制同步生效">
          <Checkbox checked={hideSchema} onCheckedChange={(v) => setHideSchema(v === true)} className="h-3.5 w-3.5" />
          隐藏 Schema
        </label>
        <span className="min-w-0 flex-1 truncate text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
          {onSave ? '视图定义（可直接编辑并保存）' : '建表 DDL（由内省元数据合成）'}
        </span>
        {saveMsg && <span className={`shrink-0 text-[length:calc(var(--pref-fs)*0.82)] ${saveMsg.startsWith('保存失败') ? 'text-destructive' : 'text-success'}`} title={saveMsg}>{saveMsg.slice(0, 12)}</span>}
        {editing && onSave && (
          <>
            <Button variant="outline" size="sm" className="h-6 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => { setEditing(false); setDraft(ddl ?? ''); setSaveMsg(null); }} disabled={saving}>取消</Button>
            <Button size="sm" className="h-6 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => void doSave()} disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
          </>
        )}
        {!editing && onSave && (
          <Button variant="outline" size="sm" className="h-6 shrink-0 px-2 text-[length:calc(var(--pref-fs)*0.9)]" onClick={() => { setDraft(ddl ?? ''); setSaveMsg(null); setEditing(true); }}>编辑</Button>
        )}
        <Button
          variant="link"
          size="sm"
          onClick={() => void copy()}
          className={`h-auto shrink-0 p-0 text-[length:calc(var(--pref-fs)*0.9)] ${copied ? 'text-success' : 'text-primary hover:underline'}`}
          title="复制到剪贴板"
        >
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      {/* 代码区：编辑态用 Textarea（可改并保存）；否则行号列 + 不换行高亮代码 */}
      {editing && onSave ? (
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          className="min-h-0 flex-1 resize-none rounded-none border-0 bg-background p-3 font-mono text-[length:calc(var(--pref-fs)*0.9)] leading-5 text-foreground shadow-none focus-visible:ring-0"
          aria-label="视图定义 SQL"
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-auto bg-background font-mono text-[length:calc(var(--pref-fs)*0.9)] leading-5">
          {!error && !loading && (
            <div className="sticky left-0 z-10 shrink-0 select-none border-r border-border bg-background px-2 py-3 text-right text-muted-foreground tabular-nums">
              {lines.map((_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>
          )}
          <pre className="min-w-0 flex-1 whitespace-pre p-3 text-foreground">
            {error ? <span className="text-destructive">加载失败：{error}</span> : loading ? '生成中…' : highlightSql(displayDdl)}
          </pre>
        </div>
      )}
    </div>
  );
}

export function AddIndexDialog({ isPg, columns, tableName, onCancel, onSubmit }: {
  isPg: boolean;
  /** 可选列名（来自当前表结构元数据） */
  columns: string[];
  tableName: string;
  onCancel: () => void;
  onSubmit: (name: string, cols: string[], unique: boolean, method: string) => void;
}) {
  const [name, setName] = useState('');
  const [cols, setCols] = useState<string[]>(columns.length ? [columns[0]] : []);
  const [unique, setUnique] = useState(false);
  const [method, setMethod] = useState('btree');
  const methods = isPg ? ['btree', 'hash', 'gist', 'gin', 'brin', 'spgist'] : ['btree', 'hash'];
  const autoName = () => {
    if (name.trim()) return name.trim();
    const first = cols[0];
    return first ? `idx_${tableName}_${first}` : `idx_${tableName}`;
  };
  const toggleCol = (c: string) =>
    setCols((s) => (s.includes(c) ? s.filter((x) => x !== c) : [...s, c]));
  const canSubmit = cols.length > 0;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onCancel}>
      <div className="w-[400px] rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">新增索引</div>
        <div className="grid grid-cols-[64px_1fr] items-center gap-x-2 gap-y-2 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">
          <span>索引名</span>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`留空自动生成 idx_${tableName}_…`}
            className={`${ddlInputCls} h-7`}
          />
          <span>列</span>
          <div className="max-h-32 overflow-auto rounded border border-border bg-background p-1.5">
            {columns.map((c) => (
              <label key={c} htmlFor={`idx-col-${c}`} className="flex cursor-pointer items-center gap-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.9)] text-foreground">
                <Checkbox id={`idx-col-${c}`} checked={cols.includes(c)} onCheckedChange={() => toggleCol(c)} />
                {c}
              </label>
            ))}
            {columns.length === 0 && <span className="text-muted-foreground">（无列元数据，请先打开「列」子页加载结构）</span>}
          </div>
          <span>唯一</span>
          <label htmlFor="idx-unique" className="flex items-center gap-1.5 text-[length:calc(var(--pref-fs)*0.9)] text-foreground">
            <Checkbox id="idx-unique" checked={unique} onCheckedChange={(v) => setUnique(v === true)} />
            UNIQUE（唯一索引）
          </label>
          <span>方法</span>
          <DdlSelect value={method} onChange={setMethod} options={methods.map((m) => ({ value: m, label: m }))} />
        </div>
        <div className="mt-2 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
          将执行：CREATE {unique ? 'UNIQUE ' : ''}INDEX <span className="font-mono">{autoName()}</span> ON … ({cols.join(', ')}){isPg && method ? ` USING ${method}` : ''}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" className="h-7" onClick={onCancel}>
            取消
          </Button>
          <Button
            size="sm" className="h-7"
            disabled={!canSubmit}
            onClick={() => onSubmit(autoName(), cols, unique, method)}
          >
            确定
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * 新增外键对话框（外键子页）：约束名手输（留空自动生成 fk_{表}_{引用表}），
 * 本表列多选（顺序即声明顺序）、引用表（下拉/手输，可带 schema 前缀）、
 * 引用列（选中引用表后自动加载其列，加载失败可手输逗号分隔）、删除/更新规则。
 * 提交后由父组件拼 ALTER TABLE ADD CONSTRAINT … FOREIGN KEY 执行。
 */
export function AddForeignKeyDialog({ isPg, connId, schema, pgDb, columns, tableName, onCancel, onSubmit }: {
  isPg: boolean;
  connId: string;
  /** 当前库 / 模式（PG=模式 / MySQL=库），可能为空 */
  schema: string | undefined;
  pgDb?: string;
  /** 本表可选列名（来自当前表结构元数据） */
  columns: string[];
  tableName: string;
  onCancel: () => void;
  onSubmit: (name: string, cols: string[], refTable: string, refCols: string[], onDelete: string, onUpdate: string) => void;
}) {
  const [name, setName] = useState('');
  const [cols, setCols] = useState<string[]>(columns.length ? [columns[0]] : []);
  const [refTable, setRefTable] = useState('');
  const [tables, setTables] = useState<string[]>([]);
  const [refCols, setRefCols] = useState<string[]>([]);
  const [refColsManual, setRefColsManual] = useState('');
  const [refColOptions, setRefColOptions] = useState<string[] | null>(null);
  const [refColsLoading, setRefColsLoading] = useState(false);
  const [onDelete, setOnDelete] = useState('');
  const [onUpdate, setOnUpdate] = useState('');
  const rules = ['', 'CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION', 'SET DEFAULT'];
  const refTableOk = /^[a-zA-Z_][\w$]*(\.[a-zA-Z_][\w$]*)*$/.test(refTable.trim());
  const bareTable = refTable.trim().includes('.') ? refTable.trim().split('.').pop()! : refTable.trim();
  const autoName = () => {
    if (name.trim()) return name.trim();
    return bareTable ? `fk_${tableName}_${bareTable}` : `fk_${tableName}`;
  };
  const toggleCol = (c: string) =>
    setCols((s) => (s.includes(c) ? s.filter((x) => x !== c) : [...s, c]));
  const toggleRefCol = (c: string) =>
    setRefCols((s) => (s.includes(c) ? s.filter((x) => x !== c) : [...s, c]));
  // 引用表候选：打开对话框时拉取当前库/模式下的表清单（失败静默，仍可手输）
  useEffect(() => {
    let alive = true;
    api.listTables(connId, schema || undefined)
      .then((list) => { if (alive) setTables((list ?? []).filter(Boolean)); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [connId, schema]);
  // 引用表变化：自动加载其列清单（失败回退手输）
  useEffect(() => {
    const t = refTable.trim();
    setRefColOptions(null);
    setRefCols([]);
    setRefColsManual('');
    if (!/^[a-zA-Z_][\w$]*(\.[a-zA-Z_][\w$]*)*$/.test(t)) return;
    const bare = t.includes('.') ? t.split('.').pop()! : t;
    let alive = true;
    setRefColsLoading(true);
    api.listColumns(connId, schema || '', bare, pgDb)
      .then((list) => {
        if (!alive) return;
        setRefColOptions((list ?? []).map((c) => c.name).filter(Boolean));
        setRefColsLoading(false);
      })
      .catch(() => { if (alive) setRefColsLoading(false); });
    return () => { alive = false; };
  }, [refTable, connId, schema, pgDb]);
  const effectiveRefCols = refColOptions ? refCols : refColsManual.split(',').map((s) => s.trim()).filter(Boolean);
  const canSubmit = cols.length > 0 && refTableOk && effectiveRefCols.length > 0;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onCancel}>
      <div className="w-[440px] rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">新增外键</div>
        <div className="grid grid-cols-[76px_1fr] items-center gap-x-2 gap-y-2 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">
          <span>约束名</span>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`留空自动生成 fk_${tableName}_…`}
            className={`${ddlInputCls} h-7`}
          />
          <span>本表列</span>
          <div className="max-h-28 overflow-auto rounded border border-border bg-background p-1.5">
            {columns.map((c) => (
              <label key={c} htmlFor={`fk-col-${c}`} className="flex cursor-pointer items-center gap-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.9)] text-foreground">
                <Checkbox id={`fk-col-${c}`} checked={cols.includes(c)} onCheckedChange={() => toggleCol(c)} />
                {c}
              </label>
            ))}
            {columns.length === 0 && <span className="text-muted-foreground">（无列元数据，请先打开「列」子页加载结构）</span>}
          </div>
          <span>引用表</span>
          <div>
            <Input
              value={refTable}
              onChange={(e) => setRefTable(e.target.value)}
              list="dataroost-fk-ref-tables"
              placeholder={isPg ? '如 users 或 schema.users' : '如 users 或 db.users'}
              className={`${ddlInputCls} h-7`}
            />
            <datalist id="dataroost-fk-ref-tables">
              {tables.map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
          </div>
          <span>引用列</span>
          <div className="min-h-[28px] rounded border border-border bg-background p-1.5">
            {refColsLoading ? (
              <span className="text-muted-foreground">加载引用表列…</span>
            ) : refColOptions ? (
              <div className="max-h-28 overflow-auto">
                {refColOptions.map((c) => (
                  <label key={c} htmlFor={`fk-refcol-${c}`} className="flex cursor-pointer items-center gap-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.9)] text-foreground">
                    <Checkbox id={`fk-refcol-${c}`} checked={refCols.includes(c)} onCheckedChange={() => toggleRefCol(c)} />
                    {c}
                  </label>
                ))}
                {refColOptions.length === 0 && <span className="text-muted-foreground">（引用表无列元数据）</span>}
              </div>
            ) : (
              <Input
                value={refColsManual}
                onChange={(e) => setRefColsManual(e.target.value)}
                placeholder="手输引用列，逗号分隔，如 id"
                className="h-6 w-full rounded-none border-0 bg-transparent px-0 text-[length:calc(var(--pref-fs)*0.9)] text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-0"
              />
            )}
          </div>
          <span>删除规则</span>
          <DdlSelect value={onDelete} onChange={setOnDelete} options={rules.map((r) => ({ value: r, label: r || '无（跟随默认）' }))} />
          <span>更新规则</span>
          <DdlSelect value={onUpdate} onChange={setOnUpdate} options={rules.map((r) => ({ value: r, label: r || '无（跟随默认）' }))} />
        </div>
        <div className="mt-2 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
          将执行：ALTER TABLE … ADD CONSTRAINT <span className="font-mono">{autoName()}</span> FOREIGN KEY ({cols.join(', ')}) REFERENCES {refTable.trim() || '…'} ({effectiveRefCols.join(', ')})
          {onDelete && ` ON DELETE ${onDelete}`}{onUpdate && ` ON UPDATE ${onUpdate}`}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" className="h-7" onClick={onCancel}>
            取消
          </Button>
          <Button
            size="sm" className="h-7"
            disabled={!canSubmit}
            onClick={() => onSubmit(autoName(), cols, refTable.trim(), effectiveRefCols, onDelete, onUpdate)}
          >
            确定
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * 新建触发器对话框（触发器子页）：触发器名（留空自动生成 tg_{表}_{事件}）、
 * 时机（BEFORE/AFTER）、事件（INSERT/UPDATE/DELETE）、触发主体（SQL 文本域）。
 * MySQL：主体为 FOR EACH ROW 后的单条语句；PG：主体自动包成 plpgsql 触发器函数
 * （BEGIN … RETURN NEW; END），再 CREATE TRIGGER 挂到表上。
 * 提交后由父组件拼 CREATE TRIGGER 执行并刷新触发器列表。
 */
export function AddTriggerDialog({ isPg, tableName, onCancel, onSubmit }: {
  isPg: boolean;
  tableName: string;
  onCancel: () => void;
  onSubmit: (name: string, timing: string, event: string, body: string) => void;
}) {
  const [name, setName] = useState('');
  const [timing, setTiming] = useState('BEFORE');
  const [event, setEvent] = useState('INSERT');
  const [body, setBody] = useState('');
  const autoName = () => name.trim() || `tg_${tableName}_${event.toLowerCase()}`;
  const canSubmit = body.trim().length > 0;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onCancel}>
      <div className="w-[480px] rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 text-[length:calc(var(--pref-fs)*0.95)] font-semibold text-foreground">新建触发器</div>
        <div className="grid grid-cols-[64px_1fr] items-start gap-x-2 gap-y-2 text-[length:calc(var(--pref-fs)*0.9)] text-muted-foreground">
          <span className="pt-1.5">触发器名</span>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`留空自动生成 tg_${tableName}_…`}
            className={`${ddlInputCls} h-7`}
          />
          <span className="pt-1.5">时机</span>
          <DdlSelect value={timing} onChange={setTiming} options={[
            { value: 'BEFORE', label: 'BEFORE（操作前）' },
            { value: 'AFTER', label: 'AFTER（操作后）' },
          ]} />
          <span className="pt-1.5">事件</span>
          <DdlSelect value={event} onChange={setEvent} options={[
            { value: 'INSERT', label: 'INSERT' },
            { value: 'UPDATE', label: 'UPDATE' },
            { value: 'DELETE', label: 'DELETE' },
          ]} />
          <span className="pt-1.5">定义</span>
          <Textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={5}
            spellCheck={false}
            placeholder={
              isPg
                ? '触发器函数体（自动包进 BEGIN…END），如：\nNEW.updated_at := now();'
                : 'FOR EACH ROW 后的单条 SQL，如：\nSET NEW.updated_at = NOW()'
            }
            className={`${ddlInputCls} min-h-[88px] h-auto resize-y py-1.5 font-mono leading-5`}
          />
        </div>
        <div className="mt-2 text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">
          将执行：
          {isPg ? (
            <>
              CREATE FUNCTION <span className="font-mono">{autoName()}_fn</span>() RETURNS trigger + CREATE TRIGGER <span className="font-mono">{autoName()}</span> {timing} {event} ON {tableName} FOR EACH ROW
            </>
          ) : (
            <>
              CREATE TRIGGER <span className="font-mono">{autoName()}</span> {timing} {event} ON {tableName} FOR EACH ROW …
            </>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" className="h-7" onClick={onCancel}>
            取消
          </Button>
          <Button
            size="sm" className="h-7"
            disabled={!canSubmit}
            onClick={() => onSubmit(autoName(), timing, event, body)}
          >
            确定
          </Button>
        </div>
      </div>
    </div>
  );
}

/** SQL 查询标签页（CodeMirror 编辑器 + 分页结果集：默认按行数限制档位取回，滚动到底自动追加下一页） */

/** SQL 查询标签页（CodeMirror 编辑器 + 分页结果网格 + 顶部连接信息栏） */
