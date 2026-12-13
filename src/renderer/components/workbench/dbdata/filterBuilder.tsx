import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  Check,
  Crosshair,
  Eye,
  GripVertical,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@renderer/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select';
import { cn } from '@renderer/utils/cn';

/**
 * 可视化筛选 / 排序构建器（Navicat 风格浮层）。
 *
 * 点击工具栏「＋ 条件 / ＋ 排序」弹出：字段下拉 + 操作符下拉 + 值输入，
 * 支持多条条件（AND / OR 连接）与多列排序；底部生成可编辑的 SQL 预览，
 * 高级用户可直接改 SQL，兼顾易用性与灵活性。
 *
 * @since 0.2.2
 */

/** 构建器可用的列（从查询结果列 + 元数据注释合并而来） */
export interface BuilderField {
  name: string;
  dataType?: string;
  comment?: string;
}

/**
 * 筛选作用域：
 * - server：下发真实 SQL WHERE，走数据库重查（真分页、全量数据）
 * - client：只过滤当前已载入的行，不触发查询（快速定位）
 */
export type FilterScope = 'server' | 'client';

/** 条件操作符 */
const OPS = [
  { value: 'eq', label: '等于', sql: '=' },
  { value: 'ne', label: '不等于', sql: '<>' },
  { value: 'gt', label: '大于', sql: '>' },
  { value: 'gte', label: '大于等于', sql: '>=' },
  { value: 'lt', label: '小于', sql: '<' },
  { value: 'lte', label: '小于等于', sql: '<=' },
  { value: 'like', label: '包含', sql: 'LIKE' },
  { value: 'nlike', label: '不包含', sql: 'NOT LIKE' },
  { value: 'in', label: '属于', sql: 'IN' },
  { value: 'null', label: '为空', sql: 'IS NULL' },
  { value: 'nnull', label: '不为空', sql: 'IS NOT NULL' },
] as const;

type OpValue = (typeof OPS)[number]['value'];
/** 单条筛选条件（导出供客户端过滤使用） */
export type CondRow = { key: string; field: string; op: OpValue; value: string; join: 'and' | 'or' };
type SortRow = { key: string; field: string; dir: 'asc' | 'desc' };

/** 简单 key 生成（避免 index 当 key；不依赖外部库） */
let seq = 0;
const nextKey = () => `r${Date.now().toString(36)}${++seq}`;

const NUMERIC_RE = /int|numeric|decimal|number|float|double|real|money/i;
const isNumericField = (f?: BuilderField): boolean => NUMERIC_RE.test(f?.dataType ?? '');
const noValueOp = (op: OpValue): boolean => op === 'null' || op === 'nnull';

/** SQL 预览手输时补充的关键字候选（字段仍来自 fields，优先展示） */
const SQL_KEYWORDS = ['AND', 'OR', 'LIKE', 'NOT LIKE', 'IN', 'IS NULL', 'IS NOT NULL', 'BETWEEN', 'EXISTS'];
/** 标识符片段允许的字符：字母数字下划线 $ 与中文（遇到 . / 空格 / 运算符即断开，便于 schema.table 场景） */
const TOKEN_CHAR_RE = /[\w$\u4e00-\u9fa5]/;

type HintItem = { text: string; kind: 'field' | 'keyword'; field?: BuilderField; comment?: string; dataType?: string };

/** 取光标前正在输入的标识符片段 */
function tokenBeforeCaret(value: string, caret: number): { token: string; start: number } {
  let start = caret;
  while (start > 0 && TOKEN_CHAR_RE.test(value[start - 1])) start -= 1;
  return { token: value.slice(start, caret), start };
}

/** 把命中的片段高亮（用于候选列表里显示匹配位置） */
function highlightMatch(text: string, token: string) {
  if (!token) return text;
  const i = text.toLowerCase().indexOf(token.toLowerCase());
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <span className="font-semibold text-primary">{text.slice(i, i + token.length)}</span>
      {text.slice(i + token.length)}
    </>
  );
}

/**
 * 带字段/关键字智能提示的 SQL 输入框。
 * - 输入过程中按光标前的标识符片段实时过滤字段（含注释/类型）
 * - ↑/↓ 选择，Enter/Tab 采纳，Esc 关闭；Ctrl/⌘+Space 手动唤出全部字段
 * - 输入片段为空时不弹，避免刚聚焦就被一长串候选挡住
 */
function SqlHintInput({
  value,
  onChange,
  fields,
  placeholder,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  fields: BuilderField[];
  placeholder?: string;
  className?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [manual, setManual] = useState(false);
  const [ctx, setCtx] = useState<{ token: string; start: number; caret: number }>({ token: '', start: 0, caret: 0 });

  const items = useMemo<HintItem[]>(() => {
    const t = ctx.token.trim().toLowerCase();
    const fieldItems: HintItem[] = fields
      .filter((f) => !t || f.name.toLowerCase().includes(t))
      .map((f) => ({ text: f.name, kind: 'field' as const, field: f, comment: f.comment, dataType: f.dataType }));
    // 关键字仅在有输入片段时参与，避免和字段列表混在一起
    const kwItems: HintItem[] = SQL_KEYWORDS
      .filter((k) => !!t && k.toLowerCase().includes(t))
      .map((k) => ({ text: k, kind: 'keyword' as const }));
    return [...fieldItems, ...kwItems];
  }, [fields, ctx.token]);

  useEffect(() => setActive(0), [ctx.token]);

  /** 依据当前光标位置刷新候选上下文 */
  const refresh = (el: HTMLInputElement) => {
    if (el.selectionStart !== el.selectionEnd) { setOpen(false); return; }
    const caret = el.selectionStart ?? el.value.length;
    const next = tokenBeforeCaret(el.value, caret);
    setCtx({ ...next, caret });
    setManual(false);
    // 空片段不自动弹，避免刚聚焦就被候选列表挡住；用 Ctrl/⌘+Space 主动唤出
    setOpen(!!next.token);
  };

  /** 把选中的候选写回输入框，并把光标放到其后 */
  const apply = (item: HintItem) => {
    const el = ref.current;
    if (!el) return;
    const before = value.slice(0, ctx.start);
    const after = value.slice(ctx.caret);
    onChange(`${before}${item.text} ${after}`);
    setOpen(false);
    const pos = before.length + item.text.length + 1;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
      e.preventDefault();
      const el = e.currentTarget;
      const caret = el.selectionStart ?? el.value.length;
      setCtx({ ...tokenBeforeCaret(el.value, caret), caret });
      setManual(true);
      setOpen(true);
      return;
    }
    if (!open || items.length === 0) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => (a + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (a - 1 + items.length) % items.length); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); apply(items[active] ?? items[0]); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  };

  const showList = open && items.length > 0;

  return (
    <div className="relative">
      <Input
        ref={ref}
        value={value}
        onChange={(e) => { onChange(e.target.value); refresh(e.target); }}
        onClick={(e) => refresh(e.currentTarget)}
        onKeyUp={(e) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) refresh(e.currentTarget);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
        placeholder={placeholder}
        className={className}
        spellCheck={false}
        autoComplete="off"
      />
      {showList && (
        <div className="absolute left-0 right-0 top-full z-[60] mt-1 max-h-52 overflow-auto rounded-md border border-border bg-popover p-1 shadow-xl">
          <div className="px-1.5 py-1 text-[10px] text-muted-foreground">
            {manual || !ctx.token ? '可用字段（Ctrl+Space 唤出）' : `匹配 “${ctx.token}” · ↑↓ 选择，Enter 采纳`}
          </div>
          {items.map((item, i) => (
            <div
              key={`${item.kind}-${item.text}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => apply(item)}
              onMouseEnter={() => setActive(i)}
              className={cn(
                'flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-2xs',
                i === active ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-muted',
              )}
            >
              <span
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9px] font-bold',
                  item.kind === 'field' ? 'bg-primary/12 text-primary' : 'bg-muted text-muted-foreground',
                )}
              >
                {item.kind === 'field' ? '列' : 'SQL'}
              </span>
              <span className="shrink-0 font-mono">{highlightMatch(item.text, ctx.token)}</span>
              {item.field?.comment && <span className="min-w-0 truncate text-muted-foreground">{item.field.comment}</span>}
              {item.field?.dataType && <span className="ml-auto shrink-0 text-muted-foreground/80">{item.field.dataType}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 按字段类型给值加引号（数值型原样，字符/日期型单引号并转义） */
function quoteValue(raw: string, field: BuilderField | undefined): string {
  const v = raw.trim();
  if (isNumericField(field)) return v;
  return `'${v.replace(/'/g, "''")}'`;
}

/** 生成单条条件的 SQL 片段 */
function condSql(row: CondRow, fields: BuilderField[]): string {
  const field = fields.find((f) => f.name === row.field);
  const op = OPS.find((o) => o.value === row.op);
  if (!row.field || !op) return '';
  if (noValueOp(row.op)) return `${row.field} ${op.sql}`;
  if (row.op === 'in') {
    const items = row.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!items.length) return '';
    const list = items.map((v) => quoteValue(v, field)).join(', ');
    return `${row.field} IN (${list})`;
  }
  if (!row.value.trim()) return '';
  let val = row.value;
  if ((row.op === 'like' || row.op === 'nlike') && !val.includes('%')) val = `%${val}%`;
  return `${row.field} ${op.sql} ${quoteValue(val, field)}`;
}

/** 由条件行生成 WHERE 表达式 */
function buildWhere(rows: CondRow[], fields: BuilderField[]): string {
  return rows
    .map((row, i) => {
      const part = condSql(row, fields);
      if (!part) return '';
      return i === 0 ? part : `${row.join.toUpperCase()} ${part}`;
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * 客户端条件求值：对已载入的一行判断是否命中筛选条件（仅当前页模式用）。
 * 与 buildWhere 共用 CondRow 结构，保证「同一个条件面板，两种作用范围」语义一致。
 * 不支持的表达式（空条件）跳过，全空视为命中。
 */
export function matchesClientConditions(
  row: Record<string, unknown>,
  rows: CondRow[],
): boolean {
  const effective = rows.filter((r) => r.field && (!noValueOp(r.op) || r.value !== undefined));
  if (effective.length === 0) return true;
  let result = true;
  for (let i = 0; i < effective.length; i += 1) {
    const r = effective[i];
    const raw = row[r.field];
    const text = String(raw ?? '');
    const num = Number(raw);
    let hit = false;
    switch (r.op) {
      case 'eq': hit = text === r.value; break;
      case 'ne': hit = text !== r.value; break;
      case 'gt': hit = Number.isFinite(num) && num > Number(r.value); break;
      case 'gte': hit = Number.isFinite(num) && num >= Number(r.value); break;
      case 'lt': hit = Number.isFinite(num) && num < Number(r.value); break;
      case 'lte': hit = Number.isFinite(num) && num <= Number(r.value); break;
      case 'like': hit = text.toLowerCase().includes(r.value.replace(/%/g, '').toLowerCase()); break;
      case 'nlike': hit = !text.toLowerCase().includes(r.value.replace(/%/g, '').toLowerCase()); break;
      case 'in': hit = r.value.split(',').map((s) => s.trim()).includes(text); break;
      case 'null': hit = raw === null || raw === undefined || text === ''; break;
      case 'nnull': hit = raw !== null && raw !== undefined && text !== ''; break;
      default: hit = true; break;
    }
    // 首条直接作为初值；后续按该行携带的 join 连接
    if (i === 0) result = hit;
    else if (r.join === 'or') result = result || hit;
    else result = result && hit;
  }
  return result;
}

/** 由排序行生成 ORDER BY 表达式 */
function buildOrder(rows: SortRow[]): string {
  return rows.filter((r) => r.field).map((r) => `${r.field} ${r.dir.toUpperCase()}`).join(', ');
}

/** 浮层标题栏（统一结构） */
function PanelHeader({
  title,
  onClear,
  clearLabel,
}: {
  title: string;
  onClear: () => void;
  clearLabel: string;
}) {
  return (
    <div className="mb-2.5 flex items-center justify-between">
      <span className="text-xs font-medium text-foreground">{title}</span>
      <Button variant="ghost" size="sm" className="h-6 gap-1 px-1.5 text-2xs text-muted-foreground" onClick={onClear}>
        <Trash2 className="h-3 w-3" strokeWidth={1.8} />
        {clearLabel}
      </Button>
    </div>
  );
}

/** 字段下拉（显示名称 + 注释 + 类型） */
function FieldSelect({
  value,
  onChange,
  fields,
}: {
  value: string;
  onChange: (v: string) => void;
  fields: BuilderField[];
}) {
  return (
    <Select value={value || '__none__'} onValueChange={(v) => onChange(v === '__none__' ? '' : v)}>
      <SelectTrigger className="h-8 min-w-0 flex-1 text-2xs" title={fields.find((f) => f.name === value)?.dataType}>
        <SelectValue placeholder="字段" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="__none__">选择字段…</SelectItem>
        {fields.map((f) => (
          <SelectItem key={f.name} value={f.name}>
            {f.name}{f.comment ? ` · ${f.comment}` : ''}{f.dataType ? ` (${f.dataType})` : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** SQL 预览 + 操作按钮 */
function PanelFooter({
  sql,
  onSqlChange,
  onReset,
  onApply,
  applyLabel,
  fields,
}: {
  sql: string;
  onSqlChange: (v: string) => void;
  onReset: () => void;
  onApply: () => void;
  applyLabel: string;
  fields: BuilderField[];
}) {
  return (
    <div className="mt-2.5 border-t border-border pt-2.5">
      <div className="mb-1.5 flex items-center justify-between text-2xs text-muted-foreground">
        <span>SQL 预览（可直接编辑）</span>
        <span className="flex items-center gap-2">
          <Eye className="h-3 w-3" />
          <Crosshair className="h-3 w-3" />
        </span>
      </div>
      <SqlHintInput
        value={sql}
        onChange={onSqlChange}
        fields={fields}
        placeholder="生成后可手动调整（输入时提示字段，Ctrl+Space 查看全部）"
        className="h-7 font-mono text-2xs"
      />
      <div className="mt-2 flex items-center justify-between">
        <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-2xs text-muted-foreground" onClick={onReset}>
          <RotateCcw className="h-3 w-3" strokeWidth={1.8} />
          重置条件
        </Button>
        <Button size="sm" className="h-7 gap-1 px-3 text-2xs" onClick={onApply}>
          <Check className="h-3.5 w-3.5" strokeWidth={2} />
          {applyLabel}
        </Button>
      </div>
    </div>
  );
}

/** 条件构建器浮层 */
export function ConditionBuilder({
  fields,
  value,
  scope,
  initialRows,
  onScopeChange,
  onApply,
  children,
}: {
  fields: BuilderField[];
  value: string;
  /** 当前筛选作用域 */
  scope: FilterScope;
  /** 已有条件（点 chip 重新编辑时回填） */
  initialRows?: CondRow[];
  /** 切换作用域 */
  onScopeChange: (scope: FilterScope) => void;
  onApply: (where: string, scope: FilterScope, rows: CondRow[]) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<CondRow[]>([]);
  const [sql, setSql] = useState(value);

  useEffect(() => {
    if (open) {
      setSql(value);
      // 点 chip 重新编辑时回填结构化条件；手工输入 SQL 的场景 rows 为空，不覆盖
      if (initialRows && initialRows.length > 0) setRows(initialRows);
    }
  }, [open, value, initialRows]);

  const sync = (next: CondRow[]) => {
    setRows(next);
    setSql(buildWhere(next, fields));
  };
  const addRow = () => {
    sync([...rows, { key: nextKey(), field: fields[0]?.name ?? '', op: 'eq', value: '', join: 'and' }]);
  };
  const updateRow = (key: string, patch: Partial<CondRow>) => {
    sync(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const removeRow = (key: string) => {
    sync(rows.filter((r) => r.key !== key));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className="w-[520px] p-3" sideOffset={6}>
        <PanelHeader title="筛选" clearLabel="清除筛选" onClear={() => { sync([]); setSql(''); onApply('', scope, []); }} />
        {/* 作用域切换：决定条件走数据库重查还是只过滤当前页 */}
        <div className="mb-2.5 flex items-center gap-2 rounded-md border border-border bg-muted/50 px-2 py-1.5">
          <span className="shrink-0 text-2xs text-muted-foreground">作用范围</span>
          <div className="flex items-center gap-0.5 rounded-md bg-background p-0.5">
            <button
              type="button"
              onClick={() => onScopeChange('server')}
              className={`rounded px-2 py-0.5 text-2xs transition-colors ${scope === 'server' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              title="下发真实 SQL WHERE，从数据库重新查询全部匹配行"
            >
              数据库重查
            </button>
            <button
              type="button"
              onClick={() => onScopeChange('client')}
              className={`rounded px-2 py-0.5 text-2xs transition-colors ${scope === 'client' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              title="只在当前已载入的行里过滤，不触发查询"
            >
              仅当前页
            </button>
          </div>
          <span className="ml-auto text-2xs text-muted-foreground">
            {scope === 'server' ? '全量数据 · 重查' : '当前页 · 即时'}
          </span>
        </div>
        <div className="space-y-1.5">
          {rows.map((row, idx) => (
            <div key={row.key} className="flex items-center gap-1.5">
              <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/60" />
              {idx > 0 ? (
                <Select value={row.join} onValueChange={(v) => updateRow(row.key, { join: v as 'and' | 'or' })}>
                  <SelectTrigger className="h-8 w-[70px] shrink-0 text-2xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="and">AND</SelectItem>
                    <SelectItem value="or">OR</SelectItem>
                  </SelectContent>
                </Select>
              ) : (
                <span className="w-[70px] shrink-0 text-center text-2xs text-muted-foreground">WHERE</span>
              )}
              <FieldSelect value={row.field} onChange={(v) => updateRow(row.key, { field: v })} fields={fields} />
              <Select value={row.op} onValueChange={(v) => updateRow(row.key, { op: v as OpValue })}>
                <SelectTrigger className="h-8 w-[92px] shrink-0 text-2xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {OPS.map((op) => (
                    <SelectItem key={op.value} value={op.value}>{op.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                value={row.value}
                onChange={(e) => updateRow(row.key, { value: e.target.value })}
                placeholder={noValueOp(row.op) ? '无需输入' : row.op === 'in' ? 'a, b, c' : '值'}
                disabled={noValueOp(row.op)}
                className={cn('h-8 min-w-0 flex-1 text-2xs', noValueOp(row.op) && 'opacity-50')}
              />
              <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => removeRow(row.key)} aria-label="删除条件">
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
          {rows.length === 0 && (
            <div className="py-2 text-center text-2xs text-muted-foreground">暂无条件，点击下方新增</div>
          )}
        </div>
        <Button variant="ghost" size="sm" className="mt-2 h-7 gap-1 px-1.5 text-2xs text-primary" onClick={addRow}>
          <Plus className="h-3.5 w-3.5" strokeWidth={2} />
          新增条件
        </Button>
        <PanelFooter
          sql={sql}
          onSqlChange={setSql}
          onReset={() => sync([])}
          onApply={() => { onApply(sql.trim(), scope, rows); setOpen(false); }}
          applyLabel={scope === 'server' ? '应用筛选' : '过滤当前页'}
          fields={fields}
        />
      </PopoverContent>
    </Popover>
  );
}

/** 排序构建器浮层 */
export function SortBuilder({
  fields,
  value,
  onApply,
  children,
}: {
  fields: BuilderField[];
  value: string;
  onApply: (orderBy: string) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<SortRow[]>([]);
  const [sql, setSql] = useState(value);

  useEffect(() => {
    if (open) setSql(value);
  }, [open, value]);

  const sync = (next: SortRow[]) => {
    setRows(next);
    setSql(buildOrder(next));
  };
  const addRow = () => {
    sync([...rows, { key: nextKey(), field: fields[0]?.name ?? '', dir: 'asc' }]);
  };
  const updateRow = (key: string, patch: Partial<SortRow>) => {
    sync(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const removeRow = (key: string) => {
    sync(rows.filter((r) => r.key !== key));
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className="w-[440px] p-3" sideOffset={6}>
        <PanelHeader title="排序" clearLabel="清除排序" onClear={() => { sync([]); setSql(''); onApply(''); }} />
        <div className="space-y-1.5">
          {rows.map((row) => (
            <div key={row.key} className="flex items-center gap-1.5">
              <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/60" />
              <ArrowDownUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <FieldSelect value={row.field} onChange={(v) => updateRow(row.key, { field: v })} fields={fields} />
              <Select value={row.dir} onValueChange={(v) => updateRow(row.key, { dir: v as 'asc' | 'desc' })}>
                <SelectTrigger className="h-8 w-[92px] shrink-0 text-2xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="asc">升序 ↑</SelectItem>
                  <SelectItem value="desc">降序 ↓</SelectItem>
                </SelectContent>
              </Select>
              <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => removeRow(row.key)} aria-label="删除排序">
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
          {rows.length === 0 && (
            <div className="py-2 text-center text-2xs text-muted-foreground">暂无排序，点击下方新增</div>
          )}
        </div>
        <Button variant="ghost" size="sm" className="mt-2 h-7 gap-1 px-1.5 text-2xs text-primary" onClick={addRow}>
          <Plus className="h-3.5 w-3.5" strokeWidth={2} />
          新增排序
        </Button>
        <PanelFooter
          sql={sql}
          onSqlChange={setSql}
          onReset={() => sync([])}
          onApply={() => { onApply(sql.trim()); setOpen(false); }}
          applyLabel="应用排序"
          fields={fields}
        />
      </PopoverContent>
    </Popover>
  );
}
