import type { MutableRefObject, RefObject } from 'react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { ContextMenu } from '@renderer/components/common/ContextMenu';
import type { MenuItem } from '@renderer/components/common/ContextMenu';
import { createPortal } from 'react-dom';
import { Button } from '@renderer/components/ui/button';
import type { QueryColumn } from '@shared/types';
import { ColTypeIcon } from './tableTab.colIcons';
import { fmt, fmtPreview, isLongValue, cellCopyText, editInit, editChanged, isDateTimeType, isBlobType, isBinaryValue, parseDateTimeStr, GridHandlers } from './tableTab.utils';

export function RecordDetailView({ columns, pkCols, comments, rows, ri, edits, deleted, editable, editing, onCellDblClick, onCellChange, onEditEnd, onCommitShortcut, onBack }: {
  columns: QueryColumn[];
  pkCols: string[];
  /** 字段注释映射（hover 字段名展示；无注释的字段回退显示类型） */
  comments?: Record<string, string>;
  /** 筛选排序后的展示行（含原始行索引） */
  rows: { ri: number; row: Record<string, unknown> }[];
  /** 选中的原始行索引 */
  ri: number;
  /** 未提交编辑（应用后展示） */
  edits: Record<string, string>;
  /** 该行是否被标记删除 */
  deleted: boolean;
  /** 是否可编辑（未开启全局只读模式） */
  editable: boolean;
  /** 与表格共享的编辑状态（进入编辑的字段） */
  editing: { ri: number; col: string } | null;
  onCellDblClick: (ri: number, col: string) => void;
  onCellChange: (ri: number, col: string, val: string) => void;
  onEditEnd: () => void;
  /** Ctrl+S 提交（延迟一拍，等编辑值写入 edits） */
  onCommitShortcut: () => void;
  onBack: () => void;
}) {
  /** 值单元格右键菜单状态（{ x, y, 字段名, 当前值是否为 NULL }）——Hooks 必须在提前 return 之前无条件执行，否则行消失时 hooks 数量变化导致整树崩溃 */
  const [cellMenu, setCellMenu] = useState<{ x: number; y: number; col: string; isNull: boolean } | null>(null);
  const ent = rows.find(({ ri: r }) => r === ri);
  if (!ent) {
    return <div className="p-3 text-[length:calc(var(--pref-fs)*0.9)] text-dim">该行已不在当前筛选/排序结果中（按 Tab 返回表格）。</div>;
  }

  const copyText = (s: string) => {
    try {
      void navigator.clipboard?.writeText(s);
    } catch {
      /* 剪贴板不可用时静默忽略 */
    }
  };

  /** 构造值单元格右键菜单项 */
  const buildCellMenu = (): MenuItem[] => {
    const col = cellMenu!.col;
    const key = `${ri}::${col}`;
    const rawVal = edits[key] !== undefined ? edits[key] : ent.row[col];
    const colDt = columns.find((c) => c.name === col)?.dataType;
    return [
      {
        label: '置为 NULL',
        disabled: !editable || cellMenu!.isNull,
        onClick: () => onCellChange(ri, col, ''),
      },
      { label: '', separator: true },
      {
        label: '复制值',
        onClick: () => copyText(rawVal === null || rawVal === undefined ? '' : cellCopyText(rawVal, colDt)),
      },
      { label: '复制字段名', onClick: () => copyText(col) },
      { label: '', separator: true },
      {
        label: '编辑此字段',
        disabled: !editable,
        onClick: () => onCellDblClick(ri, col),
      },
    ];
  };

  return (
    <div className="p-2">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="rounded bg-accent/15 px-1.5 text-[length:calc(var(--pref-fs)*0.82)] font-medium text-accent">记录视图 · 第 {ri + 1} 行</span>
        {deleted && <span className="text-[length:calc(var(--pref-fs)*0.82)] text-destructive">已标记删除</span>}
        {!editable && <span className="text-[length:calc(var(--pref-fs)*0.82)] text-dim">只读模式</span>}
        <Button variant="outline" size="sm" onClick={onBack} className="ml-auto h-auto rounded border-line px-1.5 py-px text-[length:calc(var(--pref-fs)*0.82)] text-dim" title="返回表格（也可按 Tab）">
          返回表格 (Tab)
        </Button>
      </div>
      <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]">
        <thead className="sticky top-0 z-10">
          <tr className="bg-gradient-to-b from-panel2 to-panel3">
            <th className="w-56 border-b-2 border-r border-line px-2 py-1.5 text-left font-medium text-fg2">字段</th>
            <th className="border-b-2 border-line px-2 py-1.5 text-left font-medium text-fg2">值</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((c) => {
            const key = `${ri}::${c.name}`;
            const raw = edits[key] !== undefined ? edits[key] : ent.row[c.name];
            const isNull = raw === null || raw === undefined;
            const isEditing = editing?.ri === ri && editing.col === c.name;
            return (
              <tr key={c.name} className="hover:bg-hover/40">
                <td
                  className="w-56 border-b border-r border-line bg-panel px-2 py-1.5 align-top"
                  title={comments?.[c.name] ? `${c.name} · ${comments[c.name]}` : `${c.name}${c.dataType ? ` · ${c.dataType}` : ''}`}
                >
                  <span className="flex items-center gap-1">
                    <ColTypeIcon dataType={c.dataType} isPk={pkCols.includes(c.name)} />
                    <span className="font-medium text-fg">{c.name}</span>
                    {pkCols.includes(c.name) && (
                      <span className="rounded border border-warn/30 bg-warn/10 px-1 text-2xs leading-4 text-warn">PK</span>
                    )}
                    {c.dataType && <span className={`rounded border px-1 text-2xs leading-4 ${typeTagTone(c.dataType)}`}>{c.dataType}</span>}
                  </span>
                  {comments?.[c.name] && (
                    <span className="mt-1 block max-w-[300px] whitespace-normal break-words text-2xs leading-snug text-dim" title={comments[c.name]}>
                      {comments[c.name]}
                    </span>
                  )}
                </td>
                <td
                  className="relative border-b border-line px-2 py-1.5 text-left"
                  onDoubleClick={() => editable && onCellDblClick(ri, c.name)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setCellMenu({ x: e.clientX, y: e.clientY, col: c.name, isNull });
                  }}
                  title={editable ? '双击编辑 · 右键菜单' : '右键复制'}
                >
                  {/* 内联编辑：直接替换值内容（记录视图为竖向布局，无横向撑宽问题，对齐随列保持一致） */}
                  {isEditing ? (
                    isDateTimeType(c.dataType) ? (
                      /* 日期/时间类列：手输 + 日历时间选择弹窗（date 类型只有年月日） */
                      <DateTimeCellEditor
                        initialValue={edits[key] ?? editInit(ent.row[c.name], c.dataType)}
                        dataType={c.dataType}
                        autoOpen
                        onCommit={(v) => { if (editChanged(ent.row[c.name], v, c.dataType)) onCellChange(ri, c.name, v); onEditEnd(); }}
                        onCancel={onEditEnd}
                      />
                    ) : (
                      <input
                        autoFocus
                        defaultValue={edits[key] ?? editInit(ent.row[c.name], c.dataType)}
                        onBlur={(e) => {
                          if (editChanged(ent.row[c.name], e.target.value, c.dataType)) onCellChange(ri, c.name, e.target.value);
                          onEditEnd();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            if (editChanged(ent.row[c.name], (e.target as HTMLInputElement).value, c.dataType)) onCellChange(ri, c.name, (e.target as HTMLInputElement).value);
                            onEditEnd();
                          }
                          if (e.key === 'Escape') onEditEnd();
                          /* Ctrl+S：先写入当前输入值，再延迟触发提交（不让 window 监听重复触发） */
                          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault();
                            e.stopPropagation();
                            if (editChanged(ent.row[c.name], (e.target as HTMLInputElement).value, c.dataType)) onCellChange(ri, c.name, (e.target as HTMLInputElement).value);
                            onEditEnd();
                            onCommitShortcut();
                          }
                        }}
                        className="w-full bg-panel px-1 py-0.5 text-left text-[length:calc(var(--pref-fs)*0.9)] text-fg outline-none"
                      />
                    )
                  ) : isNull ? (
                    <span className="italic text-dim">(Null)</span>
                  ) : (
                    <span className={`block whitespace-pre-wrap break-all text-fg ${edits[key] !== undefined ? 'bg-warn/20' : ''}`}>{fmt(raw, c.dataType)}</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {cellMenu && <ContextMenu x={cellMenu.x} y={cellMenu.y} items={buildCellMenu()} onClose={() => setCellMenu(null)} />}
    </div>
  );
}

/** 表头「数据类型」小标签的语义配色（统一令牌，深浅主题自适应；纯展示，不影响列宽测量） */
function typeTagTone(dt?: string): string {
  const t = (dt ?? '').trim().toLowerCase();
  if (/bool/.test(t)) return 'border-ok/30 bg-ok/10 text-ok';
  if (/int|dec|num|float|double|real|numeric|money/.test(t)) return 'border-accent/30 bg-accent/10 text-accent';
  if (/date|time|timestamp/.test(t)) return 'border-warn/30 bg-warn/10 text-warn';
  if (/json|blob|binary|bytea|clob|text/.test(t)) return 'border-purple/30 bg-purple/10 text-purple';
  return 'border-line2 bg-panel/80 text-fg2';
}

/* 列宽自适应测量：用 canvas 按真实网格字号测算文本像素宽，
 * 避免 table-fixed 布局下 th.scrollWidth 不可靠（只读表头、且盒子宽度被 col 钳制）的坑。 */
let _measureCtx: CanvasRenderingContext2D | null = null;
export function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (_measureCtx) return _measureCtx;
  if (typeof document === 'undefined') return null;
  _measureCtx = document.createElement('canvas').getContext('2d');
  return _measureCtx;
}
export function getGridFont(): { fsz: number; ffam: string } {
  let fsz = 11; // 默认 = 14px * 0.786
  let ffam = "'JetBrains Mono', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif";
  try {
    const cs = getComputedStyle(document.documentElement);
    const pf = parseFloat(cs.getPropertyValue('--pref-fs')) || 0;
    if (pf) fsz = pf * 0.786;
    const fui = cs.getPropertyValue('--font-ui').trim();
    if (fui) ffam = fui;
  } catch { /* 忽略：退化为默认值 */ }
  return { fsz, ffam };
}

/** 单元格（memo）：仅当自身可见状态/值变化时才重渲染，避免选区拖拽时整表重渲染 */

export const GridCell = memo(function GridCell({
  ri, col, c, value, origValue, isEditing, isCellSel, isCurCell, editable, editValue, handlersRef,
}: {
  ri: number; col: string; c: QueryColumn; value: unknown; origValue: unknown;
  isEditing: boolean; isCellSel: boolean; isCurCell: boolean; editable: boolean;
  editValue?: string; handlersRef: MutableRefObject<GridHandlers>;
}) {
  const h = handlersRef.current;
  const isNull = value === null || value === undefined;
  const longVal = !isNull && isLongValue(value);
  const cellBg = isCurCell || isCellSel ? 'bg-accent/[0.13]' : '';
  return (
    <td
      className={`relative cursor-cell border-b border-line/70 border-r border-line/40 px-2.5 py-[6px] ${cellBg} text-left text-fg transition-colors ${isCurCell && !isEditing ? 'shadow-[inset_0_0_0_1.5px_rgb(var(--c-accent))]' : ''}`}
      onMouseDown={(e) => {
        // 编辑器内部点击（含 portal 到 body 的日历弹层）不触发选区/抢焦点
        if ((e.target as HTMLElement).closest('[data-dt-cell-editor]')) return;
        h.onCellMouseDown(ri, col, e);
      }}
      onMouseEnter={() => h.onCellMouseEnter(ri, col)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        h.onCellContextMenu?.(ri, col, e.clientX, e.clientY, isNull);
      }}
      onDoubleClick={() => editable && h.onCellDblClick(ri, col)}
    >
      {/* 原内容始终渲染以撑住列宽；编辑器用绝对定位悬浮覆盖。编辑态下原内容设为 invisible（保留占位宽度） */}
      {!isEditing && h.onBlobClick && !isNull && (isBlobType(c.dataType) || isBinaryValue(value)) ? (
        <button
          className="max-w-full truncate text-left text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
          title="点击查看 BLOB（十六进制 / 文本 / 图片 / 下载）"
          onClick={(e) => { e.stopPropagation(); h.onBlobClick!(ri, col); }}
        >
          [BLOB 查看] {fmt(value, c.dataType).slice(0, 40)}
        </button>
      ) : (
        <span
          className={`${isEditing ? 'invisible' : ''} ${isNull ? 'italic text-dim/55' : 'block truncate'}`}
          title={longVal ? '内容较长已省略显示 · 双击查看/编辑完整内容，复制仍为完整值' : undefined}
        >
          {isNull ? 'NULL' : fmtPreview(value, c.dataType)}
          {longVal && <span className="ml-1 text-2xs text-accent">⋯</span>}
        </span>
      )}
      {isEditing && (
        <div data-dt-cell-editor className="absolute inset-0 z-20 flex items-stretch">
          {isDateTimeType(c.dataType) ? (
            /* 日期/时间类列：手输 + 日历时间选择弹窗 */
            <DateTimeCellEditor
              initialValue={editValue ?? ''}
              dataType={c.dataType}
              autoOpen
              onCommit={(v) => { if (editChanged(origValue, v, c.dataType)) h.onCellChange(ri, col, v); h.onEditEnd(); }}
              onCancel={h.onEditEnd}
            />
          ) : (
            <input
              autoFocus
              defaultValue={editValue ?? editInit(origValue, c.dataType)}
              onBlur={(e) => {
                if (editChanged(origValue, e.target.value, c.dataType)) h.onCellChange(ri, col, e.target.value);
                h.onEditEnd();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (editChanged(origValue, (e.target as HTMLInputElement).value, c.dataType)) h.onCellChange(ri, col, (e.target as HTMLInputElement).value);
                  h.onEditEnd();
                }
                if (e.key === 'Escape') h.onEditEnd();
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  e.stopPropagation();
                  if (editChanged(origValue, (e.target as HTMLInputElement).value, c.dataType)) h.onCellChange(ri, col, (e.target as HTMLInputElement).value);
                  h.onEditEnd();
                  h.onCommitShortcut();
                }
              }}
              className="h-full w-full bg-background px-1 text-[length:calc(var(--pref-fs)*0.9)] text-foreground outline-none text-left"
            />
          )}
        </div>
      )}
    </td>
  );
});

/** 数据行（memo）：仅当本行选中/锚点/脏/编辑等状态或值变化时才重渲染 */

export const GridRow = memo(function GridRow({
  ri, row, rowNumber, columns, leftPadCols, rightPadCols, edits, deleted, isSel, isAnchor, isDirty, curCol, selCols, editingCol, editable, handlersRef,
}: {
  ri: number; row: Record<string, unknown>; rowNumber: number; columns: QueryColumn[];
  /** 列虚拟化占位：左右各跨过的隐藏列数（colSpan），0 = 未启用窗口化 */
  leftPadCols: number; rightPadCols: number;
  edits: Record<string, string>; deleted: boolean; isSel: boolean; isAnchor: boolean;
  isDirty: boolean; curCol: string | null; selCols: Set<string>; editingCol: string | null; editable: boolean;
  handlersRef: MutableRefObject<GridHandlers>;
}) {
  const h = handlersRef.current;
  // 斑马纹按展示行号奇偶（而非原始 ri），筛选/排序后仍逐行交替；选中/脏行优先级更高
  const zebra = rowNumber % 2 === 0 ? 'bg-hover/[0.4]' : '';
  const rowBg = isDirty && !isSel ? 'bg-warning/[0.16]' : isSel ? 'bg-accent/[0.07]' : zebra;
  return (
    <tr data-grid-row data-ri={ri} className={`group ${deleted ? 'opacity-40 line-through' : ''} ${rowBg} hover:bg-hover/70`}>
      <td
        className={`cursor-pointer border-b border-r border-line bg-panel2/70 px-1 py-[6px] text-right font-mono text-2xs tabular-nums transition-colors group-hover:bg-accent/10 ${isAnchor ? 'font-semibold text-accent shadow-[inset_2px_0_0_rgb(var(--c-accent))]' : isSel ? 'text-fg' : 'text-dim'}`}
        onMouseDown={(e) => { e.stopPropagation(); h.onGutterMouseDown(ri, e); }}
        onMouseEnter={() => h.onGutterMouseEnter(ri)}
        title="点击/拖拽选中该行（可沿行号栏上下拖拽多选整行）；标记删除请用工具栏「删除选中行」按钮；选中后按 Tab 切换记录视图"
      >
        {rowNumber}
      </td>
      {leftPadCols > 0 && <td colSpan={leftPadCols} aria-hidden className="border-b border-line p-0" />}
      {columns.map((c) => {
        const key = `${ri}::${c.name}`;
        const orig = row[c.name];
        const val = edits[key] !== undefined ? edits[key] : orig;
        const isEditing = editingCol === c.name;
        const isCellSel = isSel && selCols.has(c.name);
        const isCurCell = isAnchor && curCol === c.name;
        const editValue = isEditing ? (edits[key] ?? editInit(orig, c.dataType)) : undefined;
        return (
          <GridCell
            key={c.name}
            ri={ri} col={c.name} c={c}
            value={val} origValue={orig}
            isEditing={isEditing} isCellSel={isCellSel} isCurCell={isCurCell}
            editable={editable} editValue={editValue} handlersRef={handlersRef}
          />
        );
      })}
      {rightPadCols > 0 && <td colSpan={rightPadCols} aria-hidden className="border-b border-line p-0" />}
    </tr>
  );
});


export function EditableGrid({
  columns,
  pkCols,
  comments,
  displayRows,
  newRows,
  newRowAnchors,
  edits,
  deleted,
  editing,
  selected,
  curCol,
  selRows,
  selCols,
  editable,
  sort,
  onCellDblClick,
  onBlobClick,
  onCellChange,
  onCellContextMenu,
  onEditEnd,
  onCommitShortcut,
  onNewChange,
  onNewCellContextMenu,
  onCellMouseDown,
  onCellMouseEnter,
  onHeaderMouseDown,
  onHeaderMouseEnter,
  onGutterMouseDown,
  onGutterMouseEnter,
  onSort,
  scrollRef,
}: {
  columns: QueryColumn[];
  pkCols: string[];
  /** 字段注释映射（表头 hover 展示；无注释的列回退显示类型） */
  comments?: Record<string, string>;
  /** 筛选排序后的展示行（ri=原始行索引） */
  displayRows: { ri: number; row: Record<string, unknown> }[];
  newRows: Record<string, string>[];
  /** 新增行锚点：每条新增行对应一个 anchor —— 插入到哪个已存在行（ri）之下；null = 末尾追加 */
  newRowAnchors: (number | null)[];
  edits: Record<string, string>;
  deleted: Set<number>;
  editing: { ri: number; col: string } | null;
  selected: number | null;
  /** 当前单元格所在列（整列高亮） */
  curCol: string | null;
  /** 多选行集合 / 多选列集合（共同构成矩形选区） */
  selRows: Set<number>;
  selCols: Set<string>;
  editable: boolean;
  sort: { col: string; dir: 'asc' | 'desc' } | null;
  onCellDblClick: (ri: number, col: string) => void;
  onCellChange: (ri: number, col: string, val: string) => void;
  /** 值单元格右键菜单（x/y 为光标坐标，isNull 供「置为 NULL」禁用判断） */
  onCellContextMenu?: (ri: number, col: string, x: number, y: number, isNull: boolean) => void;
  onEditEnd: () => void;
  /** Ctrl+S 提交（延迟一拍，等编辑值写入 edits） */
  onCommitShortcut: () => void;
  onNewChange: (i: number, col: string, val: string) => void;
  /** 新增行单元格右键菜单（i = 新增行序号） */
  onNewCellContextMenu?: (i: number, col: string, x: number, y: number) => void;
  /** 值单元格按下（左键单选并进入拖拽；Shift 扩展矩形）；拖拽经过的单元格 */
  onCellMouseDown: (ri: number, col: string, e: React.MouseEvent) => void;
  onCellMouseEnter: (ri: number, col: string) => void;
  /** 表头按下 / 拖拽经过：整列或多列选区 */
  onHeaderMouseDown: (col: string, e: React.MouseEvent) => void;
  onHeaderMouseEnter: (col: string) => void;
  /** 行号栏按下 / 拖拽经过：整行或多行选区 */
  onGutterMouseDown: (ri: number, e: React.MouseEvent) => void;
  onGutterMouseEnter: (ri: number) => void;
  onSort: (col: string) => void;
  /** 点击 BLOB 单元格打开查看器（不传则不显示查看入口） */
  onBlobClick?: (ri: number, col: string) => void;
  isPg: boolean;
  /** 外层滚动容器（父级 gridWrapRef），用于行窗口化时读取 scrollTop / 视口高度 */
  scrollRef?: RefObject<HTMLElement>;
}) {
  // —— 性能优化：大宽表卡顿治理 ——
  // 1) 所有回调收进 ref，memo 子组件读取 ref.current，避免父级状态变化（选区拖拽等）时连带重渲染单元格
  const handlersRef = useRef<GridHandlers>(null as unknown as GridHandlers);
  handlersRef.current = {
    onCellMouseDown, onCellMouseEnter, onCellContextMenu, onCellDblClick,
    onGutterMouseDown, onGutterMouseEnter, onHeaderMouseDown, onHeaderMouseEnter,
    onSort, onEditEnd, onCellChange, onCommitShortcut, onBlobClick,
  };

  // —— 列宽：按内容自适应（表头 + 抽样数据行实测），超出 MAX_COL_W 即封顶、内容省略号截断 ——
  // 不再依赖 table-fixed 下不可靠的 th.scrollWidth（只读表头且盒子宽被 col 钳制）；改用 canvas 按真实网格字号测文本宽。
  const MAX_COL_W = 360;
  const MIN_COL_W = 56;
  // 列宽抽样行数：从 400 降到 96。measureText 逐列×逐样本调用，行数×列数一大首屏就要
  // 做上万次文本测量，是「大表打开卡」的主因之一；96 行均匀分布样本已能覆盖绝大多数列宽，
  // 配合下方按文本缓存，重复值（NULL/状态/枚举）只测一次。
  const SAMPLE_ROWS = 96;
  const PAD = 22; // px-2.5 左右内边距(10×2) + 余量
  const [userWidths, setUserWidths] = useState<Record<string, number>>({}); // 用户拖拽覆盖（优先于自适应）
  const colRefs = useRef<Record<string, HTMLTableColElement | null>>({});
  const tableRef = useRef<HTMLTableElement | null>(null);
  const colKey = columns.map((c) => c.name).join('|');

  // 内容自适应列宽：表头天然宽 + 抽样数据行最宽值，封顶 MAX_COL_W（与经典 DB 客户端一致：按内容变宽，超长固定 + 截断）
  const autoWidths = useMemo(() => {
    const w: Record<string, number> = {};
    const ctx = getMeasureCtx();
    if (!ctx) { for (const c of columns) w[c.name] = MIN_COL_W; return w; }
    const { fsz, ffam } = getGridFont();
    ctx.font = `${fsz}px ${ffam}`;
    // 按文本缓存测量宽度：大表里 NULL/枚举/重复值极多，避免同一个字符串被 measureText 上千次
    const measureCache = new Map<string, number>();
    const m = (s: string) => {
      if (!s) return 0;
      const hit = measureCache.get(s);
      if (hit !== undefined) return hit;
      const w = ctx.measureText(s).width;
      measureCache.set(s, w);
      return w;
    };
    for (const c of columns) {
      // 表头：列名（+ 主键图标）+ 数据类型小字（max-w-[88px]）的天然宽
      let headerW = m(c.name) + (pkCols.includes(c.name) ? 16 : 0);
      if (c.dataType) headerW += 92;
      let max = headerW + PAD + 6;
      // 抽样数据行（均匀散布），取较长内容的宽度。
      // 超宽表（>120 列）再降采样到 24 行：300 列 × 96 行 ≈ 2.9 万次 fmt/measureText，
      // 是打开宽表的另一处一次性开销；24 个均匀样本已足够覆盖绝大多数列宽。
      const n = displayRows.length;
      const sampleRows = columns.length > 120 ? Math.min(SAMPLE_ROWS, 24) : SAMPLE_ROWS;
      const sample = Math.min(sampleRows, n);
      for (let i = 0; i < sample; i++) {
        const row = displayRows[Math.floor((i + 0.5) * n / Math.max(1, sample))];
        if (!row) continue;
        const v = row.row[c.name];
        // 测量只用短预览串：宽字段（text/json）每行可能几十 KB，measureText 全量测是打开卡顿主因。
        // 120 字符已远超 MAX_COL_W（360px），足够判定封顶；缓存 key 也随之变短，省内存。
        const s = v == null ? 'NULL' : fmtPreview(v, c.dataType, 120);
        const mm = m(s) + PAD;
        if (mm > max) max = mm;
        // 已封顶就不必再测其余样本（宽字段第一个样本即可封顶，省掉几十次测量）
        if (max + PAD >= MAX_COL_W) break;
      }
      w[c.name] = Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(max)));
    }
    return w;
    // colKey 刻意保留：columns 引用可能复用而列名序列已变（换表/改列序），用它兜底触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey, columns, displayRows, pkCols]);

  // 最终列宽：用户拖拽值优先，否则内容自适应值
  const colWidths = useMemo(() => {
    const w: Record<string, number> = {};
    for (const c of columns) w[c.name] = userWidths[c.name] ?? autoWidths[c.name] ?? MIN_COL_W;
    return w;
  }, [columns, userWidths, autoWidths]);

  // 表格总宽 = 行号栏(44) + 各列宽之和。必须给确定的像素宽：
  // `width: max-content` 会让 Chromium 按内容推导内在宽再按比例分摊列宽，直接击穿 table-fixed 的封顶（长字段列仍被撑爆）。
  const tableW = useMemo(
    () => 44 + columns.reduce((s, c) => s + (colWidths[c.name] ?? MIN_COL_W), 0),
    [columns, colWidths],
  );

  // —— 列虚拟化（横向窗口化）：宽表（如 300 列）只渲染视口附近的列，DOM 从「行×列」降到「视口行×视口列」——
  // 行窗口化只减少行，列仍全量渲染；300 列 × 20 行 = 6000+ 个带输入框/事件的 td，是宽表打开卡的主因。
  // 两侧用占位 col/td 撑起总宽，保持 table-fixed 布局与横向滚动位置不变。
  const COL_WINDOW_THRESHOLD = 40; // 超过该列数才启用，小表行为完全不变
  const COL_OVERSCAN = 3; // 视口两侧多渲染几列，横向滚动跟手
  const colWindowed = columns.length > COL_WINDOW_THRESHOLD;
  const [scrollLeft, setScrollLeft] = useState(0);
  // 首帧即按窗口渲染：若初始为 0，第一帧会退化成「全量列 × 全量行」的昂贵提交
  // （300 列 × 可视行才是宽表打开卡的真凶）。给合理默认视口，useLayoutEffect 在 paint 前用真实尺寸覆盖。
  const [viewportW, setViewportW] = useState(1200);
  // 列左边界前缀和：offsets[i] = 第 i 列左边缘相对表格起点（含 44px 行号栏）。
  // 二分查找滚动位置对应的首列，O(log n)，避免每帧遍历 300 列。
  const colOffsets = useMemo(() => {
    const off = new Array<number>(columns.length + 1);
    off[0] = 44; // 行号栏
    for (let i = 0; i < columns.length; i++) off[i + 1] = off[i] + (colWidths[columns[i].name] ?? MIN_COL_W);
    return off;
  }, [columns, colWidths]);
  const findColAt = (x: number): number => {
    // 返回左边缘 <= x 的最右列下标（在 [0, n) 内）
    let lo = 0, hi = columns.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (colOffsets[mid] <= x) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };
  let rawColStart = colWindowed && viewportW > 0 ? Math.max(0, findColAt(scrollLeft + 44) - COL_OVERSCAN) : 0;
  let rawColEnd = colWindowed && viewportW > 0
    ? Math.min(columns.length, findColAt(scrollLeft + viewportW + 44) + COL_OVERSCAN + 1)
    : columns.length;
  // 编辑中的列必须留在窗口内：否则编辑器卸载（uncontrolled input 不触发 blur）会丢失未提交输入
  if (editing) {
    const ei = columns.findIndex((c) => c.name === editing.col);
    if (ei >= 0) {
      if (ei < rawColStart) rawColStart = ei;
      if (ei >= rawColEnd) rawColEnd = ei + 1;
    }
  }
  const colStart = rawColStart;
  const colEnd = rawColEnd;
  // 用 useMemo 固定引用：滚动经过同一批列时 visCols 不变，GridRow / GridCell 的 memo 才不会失效
  const visCols = useMemo(
    () => (colWindowed ? columns.slice(colStart, colEnd) : columns),
    [colWindowed, columns, colStart, colEnd],
  );
  // 左右占位用 colSpan（而非改 colgroup）：colgroup 保留全部列，列宽/拖拽/引用逻辑完全不变，
  // 占位单元格跨过隐藏列即可撑出正确宽度，每行 td 总数与原列数一致。
  const leftPadCols = colWindowed ? colStart : 0;
  const rightPadCols = colWindowed ? columns.length - colEnd : 0;

  const startResize = (colName: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const colEl = colRefs.current[colName];
    const startW = userWidths[colName] ?? autoWidths[colName] ?? colRefs.current[colName]?.offsetWidth ?? 96;
    const startX = e.clientX;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(48, Math.round(startW + (ev.clientX - startX)));
      if (colEl) colEl.style.width = next + 'px';
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      const finalW = colEl ? parseInt(colEl.style.width || String(startW), 10) : startW;
      setUserWidths((prev) => ({ ...prev, [colName]: finalW }));
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 2) 脏行集合：O(edits) 预计算，替代每行渲染时扫全表 edits（原 O(行×编辑数)）
  const dirtyRis = useMemo(() => {
    const s = new Set<number>();
    for (const k of Object.keys(edits)) {
      const idx = k.indexOf('::');
      if (idx > 0) s.add(Number(k.slice(0, idx)));
    }
    return s;
  }, [edits]);

  // 3) 行窗口化（垂直虚拟滚动）：仅渲染可视区附近行，大表 DOM 节点从「行×列」降到「视口行×列」
  const ROW_H = 31;
  const ROW_OVERSCAN = 8;
  const ROW_WINDOW_THRESHOLD = 120;
  const [scrollTop, setScrollTop] = useState(0);
  // 首帧就得拿到视口高度：用 useLayoutEffect 在 paint 前同步测量。
  // 之前用 useEffect + 初始 0，导致首帧 `windowed && viewportH>0` 为 false →
  // 退化成全量渲染（切到 1000/5000 档位时首帧挂几千行 DOM）→「打开卡死」。
  const [viewportH, setViewportH] = useState(600);
  useLayoutEffect(() => {
    const el = scrollRef?.current;
    if (!el) return;
    // paint 前同步设置，保证首帧即按窗口渲染（行 + 列）
    setViewportH(el.clientHeight);
    setScrollTop(el.scrollTop);
    setViewportW(el.clientWidth);
    setScrollLeft(el.scrollLeft);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        setViewportH(el.clientHeight);
        setViewportW(el.clientWidth);
      });
      ro.observe(el);
    }
    return () => { ro?.disconnect(); };
  }, [scrollRef]);
  useEffect(() => {
    const el = scrollRef?.current;
    if (!el) return;
    // 滚动节流：scroll 事件可每秒触发上百次，直接 setState 会让整个网格（表头 + 可视行）反复重渲染。
    // 用 rAF 合并到每帧最多一次，既跟手又不浪费渲染。横纵滚动分别只在变化时更新，避免无效重渲染。
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setScrollTop((v) => (v === el.scrollTop ? v : el.scrollTop));
        if (colWindowed) setScrollLeft((v) => (v === el.scrollLeft ? v : el.scrollLeft));
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scrollRef, colWindowed]);

  // 统一渲染序列（基行 + 穿插新增行）。必须基于「全部已载入行」构建，
  // 真正的窗口化（只渲染可视区附近行）统一交给下面的 vis 切片处理。
  // ⚠️ 不要在这里先对 displayRows 做窗口切片：否则 merged 只会含可视区少量行，
  //    外层 totalRows 偏小 → 窗口化被判定为「无需窗口」→ 永远只渲染几十行、滚动到不了后续行。
  type Merged =
    | { kind: 'base'; ri: number; row: Record<string, unknown>; order: number }
    | { kind: 'new'; i: number };
  const merged = useMemo<Merged[]>(() => {
    const newAnchorMap = new Map<number, number[]>();
    const trailingNew: number[] = [];
    const allRis = new Set(displayRows.map((s) => s.ri));
    newRows.forEach((_, i) => {
      const a = newRowAnchors[i] ?? null;
      if (a == null || !allRis.has(a)) trailingNew.push(i);
      else {
        if (!newAnchorMap.has(a)) newAnchorMap.set(a, []);
        newAnchorMap.get(a)!.push(i);
      }
    });
    const out: Merged[] = [];
    displayRows.forEach(({ ri, row }, order) => {
      out.push({ kind: 'base', ri, row, order });
      const ns = newAnchorMap.get(ri);
      if (ns) for (const i of ns) out.push({ kind: 'new', i });
    });
    trailingNew.forEach((i) => out.push({ kind: 'new', i }));
    return out;
  }, [displayRows, newRows, newRowAnchors]);

  const totalRows = merged.length;
  const windowed = totalRows > ROW_WINDOW_THRESHOLD;
  const start = windowed && viewportH > 0
    ? Math.max(0, Math.floor(scrollTop / ROW_H) - ROW_OVERSCAN)
    : 0;
  const end = windowed && viewportH > 0
    ? Math.min(totalRows, Math.ceil((scrollTop + viewportH) / ROW_H) + ROW_OVERSCAN)
    : totalRows;
  const vis = windowed ? merged.slice(start, end) : merged;
  const topPad = start * ROW_H;
  const bottomPad = (totalRows - end) * ROW_H;

  /* 设计稿网格：无整列高亮；选中格 = accent 10% 底 + inset 描边（见下方 cellBg / isCurCell） */
  return (
    <table
      ref={tableRef}
      className="select-none table-fixed border-separate border-spacing-0 text-[length:calc(var(--pref-fs)*0.9)]"
      style={{ tableLayout: 'fixed', width: tableW }}
    >
      <colgroup>
        <col style={{ width: 44 }} />
        {columns.map((c) => (
          <col key={c.name} ref={(el) => { colRefs.current[c.name] = el; }} style={{ width: colWidths[c.name] ?? 1 }} />
        ))}
      </colgroup>
      <thead className="sticky top-0 z-10">
        {/* 表头：图标 + 列名，点击排序（asc → desc → 取消） */}
        <tr className="bg-gradient-to-b from-panel2 via-panel2 to-panel2/60 shadow-[inset_0_2px_0_rgba(59,123,240,.10)]">
          <th
            className="w-11 cursor-pointer select-none border-b-2 border-r border-line2 bg-panel2/90 px-1 py-[7px] text-right font-mono text-2xs text-dim hover:bg-accent/10 hover:text-accent"
            onMouseDown={(e) => onGutterMouseDown(-1, e)}
            onMouseEnter={() => onGutterMouseEnter(-1)}
            title="点击/拖拽选中所有行"
          >#</th>
          {leftPadCols > 0 && <th colSpan={leftPadCols} aria-hidden className="border-b border-r border-line bg-panel2 p-0" />}
          {visCols.map((c) => {
            const isSorted = sort?.col === c.name;
            const isColSel = selCols.has(c.name);
            return (
              <th
                key={c.name}
                onClick={() => onSort(c.name)}
                onMouseDown={(e) => onHeaderMouseDown(c.name, e)}
                onMouseEnter={() => onHeaderMouseEnter(c.name)}
                title={`${c.name}${comments?.[c.name] ? ` · ${comments[c.name]}` : c.dataType ? ` · ${c.dataType}` : ''}${c.nullable === false ? ' · NOT NULL' : ''}（点击排序；拖拽可选中多列；拖动列右边缘可调整列宽）`}
                className={`group/th relative cursor-pointer select-none whitespace-nowrap border-b-2 border-r border-line2 px-2.5 py-[7px] text-2xs font-semibold transition-colors ${isColSel ? 'bg-accent/[0.14]' : 'hover:bg-accent/[0.07]'} ${isSorted ? 'text-accent' : 'text-fg'}`}
              >
                {isSorted && <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-gradient-to-r from-accent to-accent2" />}
                <div className="flex min-w-0 flex-col items-start gap-[3px] leading-tight">
                  <span className="flex w-full min-w-0 items-center gap-1">
                    <span className="min-w-0 truncate font-semibold tracking-tight" title={c.name}>{c.name}</span>
                    {pkCols.includes(c.name) && (
                      <span className="inline-flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-[3px] bg-warn/15" title="主键">
                        <Icon name="key" className="h-2.5 w-2.5 text-warn"  />
                      </span>
                    )}
                    {c.dataType && <span className={`max-w-[88px] shrink-0 truncate rounded border px-1 py-px text-[9px] font-medium leading-none tracking-wide ${typeTagTone(c.dataType)}`}>{c.dataType}</span>}
                    {isSorted && <span className="shrink-0 text-accent">{sort?.dir === 'asc' ? '▲' : '▼'}</span>}
                  </span>
                  {comments?.[c.name] && (
                    <span className="max-w-[200px] truncate text-2xs leading-none text-dim" title={comments[c.name]}>
                      {comments[c.name]}
                    </span>
                  )}
                </div>
                <div
                  className="absolute right-0 top-0 z-20 h-full w-1.5 cursor-col-resize bg-transparent transition-colors hover:bg-primary/40"
                  onMouseDown={(e) => startResize(c.name, e)}
                  onClick={(e) => e.stopPropagation()}
                  title="拖拽调整列宽"
                />
              </th>
            );
          })}
          {rightPadCols > 0 && <th colSpan={rightPadCols} aria-hidden className="border-b border-r border-line bg-panel2 p-0" />}
        </tr>
      </thead>
      <tbody>
        {windowed && topPad > 0 && (
          <tr aria-hidden>
            <td colSpan={columns.length + 1} className="p-0" style={{ height: topPad, padding: 0, lineHeight: 0, fontSize: 0 }}>
              <div style={{ height: topPad }} />
            </td>
          </tr>
        )}
        {vis.map((item, visOrder) => {
          const gidx = start + visOrder;
          const rowNumber = gidx + 1;
          if (item.kind === 'new') {
            const i = item.i;
            const nr = newRows[i];
            return (
              <tr key={`n${i}`} className="bg-ok/[0.09]">
                <td
                  className="border-b border-r border-line bg-ok/10 px-1 py-[6px] text-right font-mono text-2xs font-semibold tabular-nums text-ok"
                  title="新增行（右键：粘贴/删除）"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onNewCellContextMenu?.(i, columns[0]?.name ?? '', e.clientX, e.clientY);
                  }}
                >
                  +{i + 1}
                </td>
                {leftPadCols > 0 && <td colSpan={leftPadCols} aria-hidden className="border-b border-line p-0" />}
                {visCols.map((c) => (
                  <td
                    key={c.name}
                    className="border-b border-line border-r border-line/50 px-2.5 py-[6px]"
                    onContextMenu={(e) => {
                      // 输入框内原生右键（系统剪贴板菜单）保留；其余区域弹自定义菜单
                      if ((e.target as HTMLElement).tagName === 'INPUT' && window.getSelection()?.toString()) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onNewCellContextMenu?.(i, c.name, e.clientX, e.clientY);
                    }}
                  >
                    {isDateTimeType(c.dataType) ? (
                      <DateTimeCellEditor
                        initialValue={nr[c.name] ?? ''}
                        dataType={c.dataType}
                        onCommit={(v) => onNewChange(i, c.name, v)}
                        onCancel={() => {}}
                      />
                    ) : (
                      <input
                        value={nr[c.name] ?? ''}
                        onChange={(e) => onNewChange(i, c.name, e.target.value)}
                        placeholder={pkCols.includes(c.name) ? '自增可留空' : ''}
                        className="w-full min-w-0 bg-transparent text-[length:calc(var(--pref-fs)*0.9)] text-foreground outline-none placeholder:text-muted-foreground"
                      />
                    )}
                  </td>
                ))}
                {rightPadCols > 0 && <td colSpan={rightPadCols} aria-hidden className="border-b border-line p-0" />}
              </tr>
            );
          }
          const { ri, row } = item;
          const isDeleted = deleted.has(ri);
          const isSel = selRows.has(ri);
          const isAnchor = selected === ri;
          const isDirty = dirtyRis.has(ri);
          const editingCol = editing?.ri === ri ? editing.col : null;
          return (
            <GridRow
              key={`b${ri}`}
              ri={ri}
              row={row}
              rowNumber={rowNumber}
              columns={visCols}
              leftPadCols={leftPadCols}
              rightPadCols={rightPadCols}
              edits={edits}
              deleted={isDeleted}
              isSel={isSel}
              isAnchor={isAnchor}
              isDirty={isDirty}
              curCol={curCol}
              selCols={selCols}
              editingCol={editingCol}
              editable={editable}
              handlersRef={handlersRef}
            />
          );
        })}
        {windowed && bottomPad > 0 && (
          <tr aria-hidden>
            <td colSpan={columns.length + 1} className="p-0" style={{ height: bottomPad, padding: 0, lineHeight: 0, fontSize: 0 }}>
              <div style={{ height: bottomPad }} />
            </td>
          </tr>
        )}

        {displayRows.length === 0 && newRows.length === 0 && (
          <tr>
            <td colSpan={columns.length + 1} className="p-0">
              <div className="flex h-[320px] flex-col items-center justify-center gap-3">
                <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-border/70 bg-muted/30">
                  <Icon name="database" className="h-7 w-7 text-muted-foreground/40" strokeWidth={1.4}  />
                </span>
                <div className="text-center">
                  <div className="text-[length:calc(var(--pref-fs)*1.05)] font-medium text-muted-foreground">暂无数据</div>
                  <div className="mt-1 text-2xs text-muted-foreground/70">该表没有符合条件的记录，可清除筛选条件或点击「刷新」重试</div>
                </div>
              </div>
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

export function DateTimeCellEditor({ initialValue, dataType, onCommit, onCancel, autoOpen = false }: {
  initialValue: string;
  dataType?: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
  /** true：挂载即直接弹出日历（双击单元格进入编辑用）；false：聚焦输入框才弹出（新增行用） */
  autoOpen?: boolean;
}) {
  const t = (dataType ?? '').trim().toLowerCase();
  // 纯时间列：time / time without time zone 等，但不含 timestamp（负向断言排除）
  const timeOnly = /^time(?!stamp)/.test(t);
  const parsed = parseDateTimeStr(initialValue);
  /** 纯 date：只有年月日（Oracle DATE 带时间部分时为 false） */
  const pureDate = !timeOnly && /^date$/.test(t) && !(parsed?.hasTime ?? false);
  const showCal = !timeOnly;
  const showTime = timeOnly || !pureDate;

  const base = parsed?.d ?? new Date();
  const [draft, setDraft] = useState(initialValue);
  const [open, setOpen] = useState(autoOpen);
  const [vy, setVy] = useState(base.getFullYear());
  const [vm, setVm] = useState(base.getMonth());
  const [hh, setHh] = useState(base.getHours());
  const [mm, setMm] = useState(base.getMinutes());
  const [ss, setSs] = useState(base.getSeconds());
  const wrapRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  /** draft 的最新值镜像（供事件监听 / onBlur 读取，避免闭包过期） */
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** 提交防重：失焦 / 外部点击 / Enter / 确定按钮可能连续触发 */
  const doneRef = useRef(false);
  const commit = (v: string) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit(v.trim());
  };

  const p2 = (n: number) => String(n).padStart(2, '0');
  const fmtParts = (y: number, mo: number, d: number) =>
    timeOnly
      ? `${p2(hh)}:${p2(mm)}:${p2(ss)}`
      : `${y}-${p2(mo + 1)}-${p2(d)}${showTime ? ` ${p2(hh)}:${p2(mm)}:${p2(ss)}` : ''}`;

  /** 根据单元格位置计算弹层定位（靠近窗口底部/右侧自动翻上/内缩） */
  const placePopup = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    const W = 240;
    const H = showCal ? (showTime ? 318 : 292) : 96;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - W - 8);
    const top = r.bottom + H > window.innerHeight - 8 ? Math.max(8, r.top - H - 4) : r.bottom + 4;
    setPos({ left, top });
  };
  const openPopup = () => { placePopup(); setOpen(true); doneRef.current = false; };

  // 弹层打开期间：定位 + 点击外部提交关闭 + 滚动/缩放跟随定位刷新
  useEffect(() => {
    if (!open) return;
    placePopup();
    const onDoc = (e: MouseEvent) => {
      const tgt = e.target as Node;
      if (popupRef.current?.contains(tgt) || wrapRef.current?.contains(tgt)) return;
      setOpen(false);
      commit(draftRef.current);
    };
    document.addEventListener('mousedown', onDoc, true);
    window.addEventListener('resize', placePopup);
    window.addEventListener('scroll', placePopup, true);
    return () => {
      document.removeEventListener('mousedown', onDoc, true);
      window.removeEventListener('resize', placePopup);
      window.removeEventListener('scroll', placePopup, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 点选某天：纯 date 类型立即提交关闭；带时间类型仅更新草稿，时间可继续调整 */
  const pickDay = (d: number) => {
    const val = fmtParts(vy, vm, d);
    setDraft(val);
    if (!showTime) {
      setOpen(false);
      commit(val);
    }
  };

  /** 修改时:分:秒：若草稿是可解析的日期时间则同步更新草稿 */
  const setTime = (h: number, m: number, s: number) => {
    setHh(h); setMm(m); setSs(s);
    const pd = parseDateTimeStr(draft);
    if (pd) {
      const val = timeOnly
        ? `${p2(h)}:${p2(m)}:${p2(s)}`
        : `${pd.d.getFullYear()}-${p2(pd.d.getMonth() + 1)}-${p2(pd.d.getDate())} ${p2(h)}:${p2(m)}:${p2(s)}`;
      setDraft(val);
    }
  };

  const setNow = () => {
    const n = new Date();
    setVy(n.getFullYear()); setVm(n.getMonth());
    setHh(n.getHours()); setMm(n.getMinutes()); setSs(n.getSeconds());
    const val = timeOnly
      ? `${p2(n.getHours())}:${p2(n.getMinutes())}:${p2(n.getSeconds())}`
      : `${n.getFullYear()}-${p2(n.getMonth() + 1)}-${p2(n.getDate())}${showTime ? ` ${p2(n.getHours())}:${p2(n.getMinutes())}:${p2(n.getSeconds())}` : ''}`;
    setDraft(val);
    setOpen(false);
    // 「现在」是用户明确意图，必须无条件写入；绕过 commit 的 doneRef 守卫，
    // 否则外部点击关弹层时已置位的 doneRef 会把这次提交吞掉，导致值进不了表格
    doneRef.current = true;
    onCommit(val.trim());
  };

  // 周一为首列；选中日与今天高亮
  const firstDow = (new Date(vy, vm, 1).getDay() + 6) % 7;
  const daysInMonth = new Date(vy, vm + 1, 0).getDate();
  const sel = parseDateTimeStr(draft)?.d;
  const today = new Date();
  const isSelDay = (d: number) =>
    !!sel && sel.getFullYear() === vy && sel.getMonth() === vm && sel.getDate() === d;
  const isToday = (d: number) =>
    today.getFullYear() === vy && today.getMonth() === vm && today.getDate() === d;

  return (
    <div ref={wrapRef} className="flex h-full w-full items-center">
      <input
        autoFocus={autoOpen}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={openPopup}
        onBlur={(e) => {
          // 焦点移入弹层（如时:分:秒输入框）时不提交，等弹层内操作完成
          if (popupRef.current?.contains(e.relatedTarget as Node)) return;
          setOpen(false);
          commit(draftRef.current);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit(draftRef.current);
          // 弹层打开时 Esc 先关弹层，再按一次才取消编辑
          else if (e.key === 'Escape') { if (open) setOpen(false); else onCancel(); }
        }}
        placeholder={timeOnly ? 'HH:mm:ss' : pureDate ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss'}
        className="h-full w-full min-w-0 bg-background px-1 text-[length:calc(var(--pref-fs)*0.9)] text-foreground outline-none"
      />
      {open && pos && createPortal(
        <div
          ref={popupRef}
          data-dt-cell-editor
          className="fixed z-50 w-[240px] rounded-md border border-border bg-popover p-2 text-foreground shadow-lg"
          style={{ left: pos.left, top: pos.top }}
          onMouseDown={(e) => e.preventDefault()}
          /* 弹层虽 portal 到 body，但 React 合成事件仍沿 React 树冒泡到 td（触发 onCellMouseDown 抢焦点
             → blur 提交旧草稿）。必须在此截断冒泡，且根节点带 data-dt-cell-editor 供 td 守卫识别 */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {showCal && (
            <>
              {/* 年月导航：« 上一年 / ‹ 上月 / 标题 / › 下月 / » 下一年 */}
              <div className="mb-1 flex items-center justify-between px-0.5">
                <Button variant="ghost" size="sm" className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground" title="上一年" onClick={() => setVy((v) => v - 1)}>«</Button>
                <Button variant="ghost" size="sm" className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground" title="上月" onClick={() => { vm === 0 ? (setVy((v) => v - 1), setVm(11)) : setVm((m) => m - 1); }}>‹</Button>
                <span className="text-[length:calc(var(--pref-fs)*0.95)] font-medium tabular-nums">{vy}-{p2(vm + 1)}</span>
                <Button variant="ghost" size="sm" className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground" title="下月" onClick={() => { vm === 11 ? (setVy((v) => v + 1), setVm(0)) : setVm((m) => m + 1); }}>›</Button>
                <Button variant="ghost" size="sm" className="h-auto px-1 py-0 text-muted-foreground hover:text-foreground" title="下一年" onClick={() => setVy((v) => v + 1)}>»</Button>
              </div>
              <div className="grid grid-cols-7 gap-px text-center text-[length:calc(var(--pref-fs)*0.82)]">
                {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
                  <span key={w} className="py-0.5 text-muted-foreground">{w}</span>
                ))}
                {Array.from({ length: firstDow }).map((_, i) => (
                  <span key={`b${i}`} />
                ))}
                {Array.from({ length: daysInMonth }).map((_, i) => {
                  const d = i + 1;
                  return (
                    <Button
                      key={d}
                      variant="ghost"
                      size="sm"
                      onClick={() => pickDay(d)}
                      className={`h-auto rounded py-0.5 font-normal tabular-nums hover:bg-primary hover:text-white ${
                        isSelDay(d) ? 'bg-primary text-white' : isToday(d) ? 'text-primary' : 'text-foreground'
                      }`}
                    >
                      {d}
                    </Button>
                  );
                })}
              </div>
            </>
          )}
          {showTime && (
            <div className="mt-1 flex items-center justify-center gap-1">
              <TimeNum value={hh} max={23} onChange={(v) => setTime(v, mm, ss)} />
              <span className="text-muted-foreground">:</span>
              <TimeNum value={mm} max={59} onChange={(v) => setTime(hh, v, ss)} />
              <span className="text-muted-foreground">:</span>
              <TimeNum value={ss} max={59} onChange={(v) => setTime(hh, mm, v)} />
            </div>
          )}
          <div className="mt-1 flex items-center gap-1 border-t border-border pt-1 text-[length:calc(var(--pref-fs)*0.9)]">
            <Button
              variant="ghost"
              size="sm"
              className="h-auto rounded px-1.5 py-0.5 font-normal text-muted-foreground hover:text-foreground"
              title="置为 NULL"
              onClick={() => { setOpen(false); commit(''); }}
            >
              NULL
            </Button>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" className="h-auto rounded px-1.5 py-0.5 font-normal text-muted-foreground hover:text-foreground" onClick={setNow}>
              现在
            </Button>
            <Button
              size="sm"
              className="h-auto rounded bg-primary px-2 py-0.5 text-white"
              onClick={() => { setOpen(false); commit(draft); }}
            >
              确定
            </Button>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

/** 弹层内 时/分/秒 数字输入（两位显示，越界自动截断；stopPropagation 放行默认聚焦以便鼠标编辑） */
export function TimeNum({ value, max, onChange }: { value: number; max: number; onChange: (v: number) => void }) {
  return (
    <input
      onMouseDown={(e) => e.stopPropagation()}
      value={String(Math.min(Math.max(0, value), max)).padStart(2, '0')}
      onChange={(e) => {
        const n = parseInt(e.target.value.replace(/\D/g, ''), 10);
        onChange(Number.isNaN(n) ? 0 : Math.min(Math.max(0, n), max));
      }}
      className="w-9 rounded border border-border bg-background px-1 text-center text-[length:calc(var(--pref-fs)*0.9)] tabular-nums text-foreground outline-none focus:border-primary"
    />
  );
}
