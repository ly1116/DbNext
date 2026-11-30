import { useEffect, useRef, useState } from 'react';

/**
 * Nacos 屏公共工具：格式常量 / 类型推断 / 下载 / 左右分栏拖拽。
 * 从 NacosScreen 拆出，供配置页、服务页、编辑器、同步弹窗共用。
 */

/** 详情页格式 chips（对齐参考实现：TEXT JSON XML YAML HTML Properties TOML） */
export const FORMAT_CHIPS = ['TEXT', 'JSON', 'XML', 'YAML', 'HTML', 'Properties', 'TOML'] as const;
/** chip → nacos type 小写值（用于高亮匹配） */
export const chipType = (chip: string) => chip.toLowerCase();

/** 每页条数可选项 */
export const PAGE_SIZE_OPTIONS = [10, 20, 30, 50, 100] as const;

/** 推断新建配置默认格式（按 dataId 后缀启发式；命中不了回退 text） */
export function inferType(dataId: string): string {
  const lower = dataId.toLowerCase();
  if (lower.endsWith('.json') || lower.endsWith('.js')) return 'json';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower.endsWith('.xml')) return 'xml';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.properties') || lower.endsWith('.conf') || lower.endsWith('.cfg') || lower.endsWith('.ini')) return 'properties';
  return 'text';
}

/** 格式 chip 是否高亮（编辑态按当前类型；新建未选按 dataId 推断） */
export function chipActive(chip: string, type: string): boolean {
  const c = chipType(chip);
  if (c === 'properties') return type === 'properties';
  return c === type;
}

/** 列表「格式」列的色调（按类型微区分，保持克制） */
export function fmtToneClass(fmt: string): string {
  switch (fmt) {
    case 'yaml':
    case 'yml':
      return 'text-warning';
    case 'json':
      return 'text-success';
    case 'xml':
    case 'html':
      return 'text-destructive';
    case 'properties':
    case 'toml':
      return 'text-muted-foreground';
    default:
      return 'text-muted-foreground';
  }
}

/** 将文本作为文件下载（导出 / 另存为 / 批量导出共用） */
export function downloadText(filename: string, text: string) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 左右分栏拖拽 hook：返回容器 ref / 左宽百分比 / 拖拽事件（clamp 20%~70%，双击回默认） */
export function useSplitter(defaultPct = 42) {
  const splitRef = useRef<HTMLDivElement>(null);
  const [leftPct, setLeftPct] = useState(defaultPct);
  const drag = useRef<{ startX: number; startPct: number } | null>(null);
  const onSplitDown = (e: React.PointerEvent) => {
    drag.current = { startX: e.clientX, startPct: leftPct };
    e.preventDefault();
  };
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!drag.current || !splitRef.current) return;
      const rect = splitRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = drag.current.startPct + ((e.clientX - drag.current.startX) / rect.width) * 100;
      setLeftPct(Math.min(70, Math.max(20, pct)));
    };
    const up = () => {
      drag.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, []);
  return { splitRef, leftPct, onSplitDown, setLeftPct };
}

/** 分隔线（悬停/拖拽高亮，双击恢复默认） */
export function Splitter({ onDown, onReset }: { onDown: (e: React.PointerEvent) => void; onReset: () => void }) {
  return (
    <div onPointerDown={onDown} onDoubleClick={onReset} className="group relative w-1 shrink-0 cursor-col-resize bg-background" title="拖拽调节左右宽度">
      <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-primary/70" />
    </div>
  );
}
