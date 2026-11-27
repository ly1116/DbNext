import { Icon } from '@renderer/components/common/icons';

export function ColKeyIcon() {
  return (
    <Icon name="primaryKey" className="h-3 w-3 shrink-0"  />
  );
}
export function ColNumIcon() {
  return (
    <Icon name="dtKey" className="h-3 w-3 shrink-0"  />
  );
}
export function ColTextIcon() {
  return (
    <Icon name="dtText" className="h-3 w-3 shrink-0"  />
  );
}
export function ColDateIcon() {
  return (
    <Icon name="dtDate" className="h-3 w-3 shrink-0" strokeWidth={1.4} />
  );
}
export function ColGenericIcon() {
  return (
    <Icon name="dtField" className="h-3 w-3 shrink-0" strokeWidth={1.4} />
  );
}
/** 按数据类型挑表头图标 */
export function ColTypeIcon({ dataType, isPk }: { dataType?: string; isPk: boolean }) {
  if (isPk) return <ColKeyIcon />;
  const t = (dataType ?? '').toLowerCase();
  if (/int|decimal|numeric|float|double|real|number|bit|serial|money/.test(t)) return <ColNumIcon />;
  if (/char|text|clob|string|enum|json|uuid|xml/.test(t)) return <ColTextIcon />;
  if (/date|time/.test(t)) return <ColDateIcon />;
  return <ColGenericIcon />;
}

/** Navicat 风格数据网格（行号列 + 表头类型图标 + 整列高亮 + 当前单元格描边 + 排序 + 列筛选 + 内联编辑） */
/** 记录视图（选中行按 Tab 切换）：该行竖排为 字段名 / 值 两列，Navicat「记录」页风格；双击值单元格进入编辑（与表格网格同款编辑器） */
