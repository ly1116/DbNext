import { useMemo, useState } from 'react';
import { Button } from '@renderer/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select';

/**
 * 查询结果图表视图（轻量 SVG，无第三方图表库）。
 *
 * 从结果列里自动识别数值列作为 Y 轴候选，文本列作为 X 轴标签；支持柱状 / 折线切换。
 * 只渲染当前已载入的行（与数据页签一致），不做额外查询。
 *
 * @since 0.2.2
 */

/** 数值列判定：列名提示 + 实际值双重判断，至少一行能转成有限数字即视为数值列 */
const isNumericColumn = (name: string, rows: Record<string, unknown>[]): boolean => {
  if (!/id|num|count|sum|avg|amount|price|total|value|qty|age|score|rate|size|length|time|年|月|数量|金额|计数|合计/i.test(name)) {
    // 名称不像数值列时，仍用值兜底（如自定义别名 col1）
    return rows.slice(0, 20).some((r) => r[name] !== null && r[name] !== '' && Number.isFinite(Number(r[name])));
  }
  return rows.slice(0, 20).some((r) => r[name] !== null && r[name] !== '' && Number.isFinite(Number(r[name])));
};

const toNum = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** 把大数压缩成短标签（1.2k / 3.4M） */
function shortNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

export function ResultChart({
  columns,
  rows,
}: {
  columns: string[];
  rows: Record<string, unknown>[];
}) {
  const numericCols = useMemo(
    () => columns.filter((c) => isNumericColumn(c, rows)),
    [columns, rows],
  );
  const labelCols = useMemo(
    () => columns.filter((c) => !numericCols.includes(c)),
    [columns, numericCols],
  );
  const [yCol, setYCol] = useState<string | null>(null);
  const [xCol, setXCol] = useState<string | null>(null);
  const [kind, setKind] = useState<'bar' | 'line'>('bar');

  const y = yCol && numericCols.includes(yCol) ? yCol : numericCols[0];
  const x = xCol && labelCols.includes(xCol) ? xCol : labelCols[0];

  /** 图表数据：最多取前 60 行，避免点太密 */
  const points = useMemo(() => {
    if (!y) return [];
    return rows.slice(0, 60).map((r, i) => ({
      label: x ? String(r[x] ?? i + 1) : String(i + 1),
      value: toNum(r[y]),
    }));
  }, [rows, x, y]);

  const W = 720;
  const H = 260;
  const PAD = { l: 52, r: 16, t: 16, b: 40 };
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;

  const maxV = Math.max(1, ...points.map((p) => p.value));
  const minV = Math.min(0, ...points.map((p) => p.value));
  const range = maxV - minV || 1;
  const scaleY = (v: number) => PAD.t + plotH - ((v - minV) / range) * plotH;
  const stepX = points.length > 1 ? plotW / (points.length - 1) : 0;
  const scaleX = (i: number) => PAD.l + (points.length > 1 ? i * stepX : plotW / 2);

  /** Y 轴刻度（5 档） */
  const ticks = Array.from({ length: 5 }, (_, i) => minV + (range * i) / 4);

  if (!y) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[length:calc(var(--pref-fs)*0.857)] text-muted-foreground">
        当前结果没有可识别的数值列，无法生成图表
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-2 p-3">
      {/* 控制条 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-[length:calc(var(--pref-fs)*0.786)]">
        <span className="text-muted-foreground">X 轴</span>
        <Select value={x ?? '__row__'} onValueChange={(v) => setXCol(v === '__row__' ? null : v)}>
          <SelectTrigger className="h-7 w-32 text-[length:calc(var(--pref-fs)*0.786)]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="__row__">行号</SelectItem>
            {labelCols.map((c) => (<SelectItem key={c} value={c}>{c}</SelectItem>))}
          </SelectContent>
        </Select>
        <span className="text-muted-foreground">Y 轴</span>
        <Select value={y} onValueChange={setYCol}>
          <SelectTrigger className="h-7 w-32 text-[length:calc(var(--pref-fs)*0.786)]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {numericCols.map((c) => (<SelectItem key={c} value={c}>{c}</SelectItem>))}
          </SelectContent>
        </Select>
        <div className="ml-2 flex items-center gap-1">
          <Button variant={kind === 'bar' ? 'secondary' : 'ghost'} size="sm" className="h-7 px-2" onClick={() => setKind('bar')}>柱状</Button>
          <Button variant={kind === 'line' ? 'secondary' : 'ghost'} size="sm" className="h-7 px-2" onClick={() => setKind('line')}>折线</Button>
        </div>
        <span className="ml-auto text-muted-foreground">共 {points.length} 个点</span>
      </div>

      {/* 图表 */}
      <div className="min-h-0 flex-1 overflow-auto">
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label={`${y} 的${kind === 'bar' ? '柱状' : '折线'}图`}>
          {/* Y 轴刻度 + 网格 */}
          {ticks.map((t, i) => {
            const yy = scaleY(t);
            return (
              <g key={i}>
                <line x1={PAD.l} y1={yy} x2={W - PAD.r} y2={yy} stroke="currentColor" strokeOpacity={0.12} strokeWidth={1} />
                <text x={PAD.l - 6} y={yy + 3} textAnchor="end" className="fill-muted-foreground" style={{ fontSize: 10 }}>{shortNum(t)}</text>
              </g>
            );
          })}
          {/* 柱状 */}
          {kind === 'bar' && points.map((p, i) => {
            const bh = Math.max(1, scaleY(minV) - scaleY(p.value));
            const bw = Math.min(28, Math.max(4, stepX ? stepX * 0.7 : 20));
            return (
              <g key={i}>
                <rect
                  x={scaleX(i) - bw / 2}
                  y={scaleY(p.value)}
                  width={bw}
                  height={bh}
                  rx={2}
                  fill="hsl(var(--primary))"
                  fillOpacity={0.75}
                >
                  <title>{`${p.label}: ${p.value}`}</title>
                </rect>
              </g>
            );
          })}
          {/* 折线 */}
          {kind === 'line' && (
            <>
              <polyline
                points={points.map((p, i) => `${scaleX(i)},${scaleY(p.value)}`).join(' ')}
                fill="none"
                stroke="hsl(var(--primary))"
                strokeWidth={2}
              />
              {points.map((p, i) => (
                <circle key={i} cx={scaleX(i)} cy={scaleY(p.value)} r={3} fill="hsl(var(--primary))">
                  <title>{`${p.label}: ${p.value}`}</title>
                </circle>
              ))}
            </>
          )}
          {/* X 轴标签：点多时每隔几个显示，避免重叠 */}
          {points.map((p, i) => {
            const skip = Math.ceil(points.length / 12);
            if (i % skip !== 0 && i !== points.length - 1) return null;
            return (
              <text key={i} x={scaleX(i)} y={H - PAD.b + 16} textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 10 }}>
                {p.label.length > 8 ? `${p.label.slice(0, 8)}…` : p.label}
              </text>
            );
          })}
          {/* 轴线 */}
          <line x1={PAD.l} y1={scaleY(minV)} x2={W - PAD.r} y2={scaleY(minV)} stroke="currentColor" strokeOpacity={0.3} strokeWidth={1} />
        </svg>
      </div>
    </div>
  );
}
