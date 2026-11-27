import * as React from 'react';
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type Row,
  type Table as TanstackTable,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from '@renderer/utils/cn';

/**
 * 通用虚拟表格（shadcn/ui 风格）：@tanstack/react-table（表头/列模型/排序）+ @tanstack/react-virtual（行窗口化）。
 * 只渲染视口附近的行，10 万行也只挂载可见行；滚动容器需有确定高度（由外层 height / className 控制）。
 * 与自研 EditableGrid 并存：本组件用于「只读/轻交互大数据列表」，需要单元格内联编辑/列宽拖拽仍用 EditableGrid。
 */
export interface VirtualTableProps<T> {
  /** 稳定引用（用 useMemo 包裹），避免每次渲染重建列模型 */
  columns: ColumnDef<T>[];
  /** 稳定引用（用 useMemo 包裹） */
  data: T[];
  /** 单行高度（px），固定行高场景传数字；不等高传函数 */
  rowHeight?: number | ((row: Row<T>) => number);
  /** 容器高度（px），默认 480 */
  height?: number;
  /** 上下额外渲染行数，默认 8 */
  overscan?: number;
  /** 表头固定（sticky），默认 true */
  stickyHeader?: boolean;
  className?: string;
  /** 行点击 */
  onRowClick?: (row: T, index: number) => void;
  /** 空数据展示 */
  emptyText?: string;
  /** 排序态变化回调（配合外部受控排序）；不传则使用 table 内部排序状态 */
  onSortingChange?: (sorting: { id: string; desc: boolean }[]) => void;
}

export function VirtualTable<T>({
  columns,
  data,
  rowHeight = 32,
  height = 480,
  overscan = 8,
  stickyHeader = true,
  className,
  onRowClick,
  emptyText = '无数据',
}: VirtualTableProps<T>) {
  const parentRef = React.useRef<HTMLDivElement>(null);

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const rows = table.getRowModel().rows;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) =>
      typeof rowHeight === 'function' ? rowHeight(rows[index]) : rowHeight,
    overscan,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const totalHeight = virtualizer.getTotalSize();

  // 用 padding-top/bottom 撑出滚动高度（table-fixed + colgroup 保持列宽对齐）
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const paddingBottom =
    virtualRows.length > 0 ? totalHeight - virtualRows[virtualRows.length - 1].end : 0;

  return (
    <div
      ref={parentRef}
      className={cn('w-full overflow-auto rounded-md border border-border bg-background', className)}
      style={{ height }}
    >
      <table className="w-full table-fixed caption-bottom border-collapse text-sm">
        <thead
          className={cn(
            'z-10 bg-muted text-[length:calc(var(--pref-fs)*0.786)]',
            stickyHeader && 'sticky top-0',
          )}
        >
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id} className="border-b border-border">
              {headerGroup.headers.map((header) => (
                <th
                  key={header.id}
                  className="h-8 truncate border-r border-border px-2 text-left font-medium text-muted-foreground last:border-r-0"
                  style={{ width: header.getSize() }}
                >
                  {header.isPlaceholder
                    ? null
                    : flexRender(header.column.columnDef.header, header.getContext())}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {paddingTop > 0 && (
            <tr aria-hidden>
              <td colSpan={columns.length} style={{ height: paddingTop, padding: 0 }} />
            </tr>
          )}
          {virtualRows.map((virtualRow) => {
            const row = rows[virtualRow.index];
            return (
              <tr
                key={row.id}
                className="border-b border-border transition-colors hover:bg-muted/50"
                style={{ height: virtualRow.size }}
                onClick={() => onRowClick?.(row.original, virtualRow.index)}
              >
                {row.getVisibleCells().map((cell) => (
                  <td
                    key={cell.id}
                    className="truncate border-r border-border px-2 py-1 text-foreground last:border-r-0"
                    style={{ width: cell.column.getSize() }}
                    title={typeof cell.getValue() === 'string' ? String(cell.getValue()) : undefined}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            );
          })}
          {paddingBottom > 0 && (
            <tr aria-hidden>
              <td colSpan={columns.length} style={{ height: paddingBottom, padding: 0 }} />
            </tr>
          )}
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                {emptyText}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** 便于外部读取 table 实例的 hook（需要排序/筛选/列显隐等高级能力时按需取用） */
export function useVirtualTable<T>(options: {
  columns: ColumnDef<T>[];
  data: T[];
}) {
  return useReactTable({
    data: options.data,
    columns: options.columns,
    getCoreRowModel: getCoreRowModel(),
  });
}

export type { ColumnDef, Row, TanstackTable };
