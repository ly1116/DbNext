import { useEffect, useMemo, useRef, useState } from 'react';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { api } from '@renderer/api';
import type { DbColumn, DbForeignKey } from '@shared/types';
import { Loading, Empty, InlineError } from '@renderer/components/common/States';

interface TableNode {
  name: string;
  columns: DbColumn[];
  fks: DbForeignKey[];
  x: number;
  y: number;
}

const NODE_W = 224;
const ROW_H = 21;
const HEAD_H = 38;
const MAX_COLS = 15;
const GAP_X = 28;
const GAP_Y = 26;
const COLS = 5;

/** 节点实际高度（含超出列提示行） */
function nodeHeight(cols: number): number {
  const shown = Math.min(cols, MAX_COLS);
  return HEAD_H + shown * ROW_H + (cols > MAX_COLS ? 22 : 0) + 8;
}

/** 瀑布流布局：每个节点放到当前最短的列，按实际高度累加，杜绝重叠 */
function layout(tables: { name: string; columns: DbColumn[]; fks: DbForeignKey[] }[]): TableNode[] {
  const heights = Array(COLS).fill(32);
  return tables.map((t) => {
    let ci = 0;
    for (let i = 1; i < COLS; i++) if (heights[i] < heights[ci]) ci = i;
    const x = 32 + ci * (NODE_W + GAP_X);
    const y = heights[ci];
    heights[ci] = y + nodeHeight(t.columns.length) + GAP_Y;
    return { ...t, x, y };
  });
}

/**
 * ER 关系图：拉取连接下所有表的列与外键，用原生 SVG 绘制表节点 + 外键连线。
 * 瀑布流布局避免节点重叠；节点可拖拽、画布可缩放、表名可筛选。
 */
export function ErDiagramScreen({ initialConnectionId }: { initialConnectionId?: string }) {
  const [connId, setConnId] = useState(initialConnectionId ?? '');
  const [db, setDb] = useState('');
  const [schema, setSchema] = useState('public');
  /** 可选的库 / schema 列表（从连接元数据拉取，避免手填） */
  const [dbs, setDbs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);
  const [nodes, setNodes] = useState<TableNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [maxTables, setMaxTables] = useState('60');
  const [scale, setScale] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const dragRef = useRef<{ name: string; startX: number; startY: number; ox: number; oy: number } | null>(null);

  const load = async () => {
    if (!connId) return;
    setLoading(true);
    setError(null);
    setNodes([]);
    try {
      const tables = await api.listObjects(connId, 'table', schema || 'public', db || undefined);
      const limit = Math.max(1, Number(maxTables) || 60);
      const limited = tables.slice(0, limit);
      const built = await Promise.all(limited.map(async (name) => {
        const [cols, fks] = await Promise.all([
          api.listColumns(connId, schema || 'public', name, db || undefined).catch(() => [] as DbColumn[]),
          api.listForeignKeys(connId, schema || 'public', name, db || undefined).catch(() => [] as DbForeignKey[]),
        ]);
        return { name, columns: cols, fks };
      }));
      setNodes(layout(built));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { if (connId) void load(); }, [connId]);

  /** 连接切换：拉库列表，重置选择 */
  useEffect(() => {
    setDb('');
    setSchema('public');
    setDbs([]);
    setSchemas([]);
    if (!connId) return;
    void api.listDatabases(connId).then((list) => {
      setDbs(list ?? []);
      if (list?.length) setDb(list[0]);
    }).catch(() => setDbs([]));
  }, [connId]);

  /** 库切换：拉该库的 schema 列表（MySQL 通常只有库名本身） */
  useEffect(() => {
    if (!connId) return;
    void api.listSchemas(connId, db || undefined).then((list) => {
      setSchemas(list ?? []);
      if (list?.length) setSchema(list.includes('public') ? 'public' : list[0]);
      else setSchema(db || 'public');
    }).catch(() => setSchemas([]));
  }, [connId, db]);

  const visible = useMemo(() => {
    const kw = filter.trim().toLowerCase();
    return kw ? nodes.filter((n) => n.name.toLowerCase().includes(kw)) : nodes;
  }, [nodes, filter]);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.name, n])), [nodes]);

  /** 外键连线：源表列 → 目标表列（超出显示范围的列不连线） */
  const edges = useMemo(() => {
    const out: { key: string; x1: number; y1: number; x2: number; y2: number; label: string; highlight: boolean }[] = [];
    for (const n of visible) {
      for (const fk of n.fks) {
        const targetName = fk.refTable.includes('.') ? fk.refTable.split('.').pop()! : fk.refTable;
        const tgt = nodeMap.get(targetName);
        if (!tgt) continue;
        const srcIdx = n.columns.findIndex((c) => fk.columns.includes(c.name));
        const tgtIdx = tgt.columns.findIndex((c) => fk.refColumns.includes(c.name));
        if (srcIdx < 0 || tgtIdx < 0 || srcIdx >= MAX_COLS || tgtIdx >= MAX_COLS) continue;
        out.push({
          key: `${n.name}-${fk.name}`,
          x1: n.x + NODE_W,
          y1: n.y + HEAD_H + srcIdx * ROW_H + ROW_H / 2,
          x2: tgt.x,
          y2: tgt.y + HEAD_H + tgtIdx * ROW_H + ROW_H / 2,
          label: `${n.name}.${fk.columns.join(',')} → ${targetName}.${fk.refColumns.join(',')}`,
          highlight: !selected || selected === n.name || selected === targetName,
        });
      }
    }
    return out;
  }, [visible, nodeMap, selected]);

  const onMouseDown = (e: React.MouseEvent, n: TableNode) => {
    e.stopPropagation();
    dragRef.current = { name: n.name, startX: e.clientX, startY: e.clientY, ox: n.x, oy: n.y };
    setSelected(n.name);
  };
  const onMouseMove = (e: React.MouseEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.startX) / scale;
    const dy = (e.clientY - d.startY) / scale;
    setNodes((prev) => prev.map((n) => n.name === d.name ? { ...n, x: d.ox + dx, y: d.oy + dy } : n));
  };
  const onMouseUp = () => { dragRef.current = null; };

  const contentW = Math.max(1200, ...nodes.map((n) => n.x + NODE_W + 120));
  const contentH = Math.max(600, ...nodes.map((n) => n.y + nodeHeight(n.columns.length) + 120));

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="ER 关系图"
        subtitle={`${nodes.length} 张表 · ${edges.length} 个外键关系 · 拖拽表节点调整布局`}
        actions={
          <div className="flex items-center gap-2">
            <ConnectionPicker kind={['mysql', 'postgres', 'oracle']} value={connId} onChange={setConnId} placeholder="选择连接…" />
            <select value={db} onChange={(e) => setDb(e.target.value)} className="h-8 max-w-[140px] rounded-md border border-border bg-background px-2 text-xs" title="选择数据库">
              <option value="">库（默认）</option>
              {dbs.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select value={schema} onChange={(e) => setSchema(e.target.value)} className="h-8 max-w-[140px] rounded-md border border-border bg-background px-2 text-xs" title="选择 Schema">
              {(schemas.length ? schemas : [schema || 'public']).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <Button size="sm" className="h-8" onClick={() => void load()} disabled={!connId || loading}>{loading ? '加载中' : '加载'}</Button>
          </div>
        }
      />

      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="筛选表名…" className="h-8 w-48 text-xs" />
        <span className="text-2xs text-muted-foreground">最多表数</span>
        <Input value={maxTables} onChange={(e) => setMaxTables(e.target.value)} className="h-8 w-16 text-xs" title="加载的表数量上限，改后点「加载」生效" />
        <span className="text-2xs text-muted-foreground">缩放 {Math.round(scale * 100)}%</span>
        <Button variant="outline" size="sm" className="h-7 w-7 p-0" onClick={() => setScale((s) => Math.max(0.4, s - 0.15))} title="缩小">−</Button>
        <Button variant="outline" size="sm" className="h-7 w-7 p-0" onClick={() => setScale((s) => Math.min(2, s + 0.15))} title="放大">＋</Button>
        <Button variant="outline" size="sm" className="h-7" onClick={() => setScale(1)}>重置缩放</Button>
        <Button variant="outline" size="sm" className="h-7" onClick={() => setNodes((prev) => layout(prev.map(({ name, columns, fks }) => ({ name, columns, fks }))))} title="按实际高度重新排列，消除拖拽后的错位">自动布局</Button>
        {selected && <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setSelected(null)}>取消选中 {selected}</Button>}
        {nodes.length > 0 && edges.length === 0 && <span className="ml-auto text-2xs text-muted-foreground">该库无外键约束，仅展示表结构</span>}
      </div>

      {error ? (
        <div className="p-3"><InlineError text={error} tone="prod" /></div>
      ) : loading ? (
        <Loading text="正在读取表结构与外键…" />
      ) : nodes.length === 0 ? (
        <Empty text={connId ? '该库没有表' : '请选择连接后加载'} />
      ) : visible.length === 0 ? (
        <Empty text="没有匹配的表名" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto bg-muted/10" onMouseMove={onMouseMove} onMouseUp={onMouseUp} onMouseLeave={onMouseUp}>
          <svg width={contentW * scale} height={contentH * scale} viewBox={`0 0 ${contentW} ${contentH}`} className="block">
            <defs>
              <pattern id="er-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <circle cx="1.5" cy="1.5" r="1" fill="hsl(var(--border))" opacity={0.55} />
              </pattern>
              <marker id="er-dot" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="6" markerHeight="6">
                <circle cx="4" cy="4" r="2.5" fill="hsl(var(--primary))" />
              </marker>
              <filter id="er-shadow" x="-15%" y="-15%" width="130%" height="130%">
                <feDropShadow dx="0" dy="3" stdDeviation="4" floodColor="hsl(var(--foreground))" floodOpacity="0.09" />
              </filter>
            </defs>
            <rect width={contentW} height={contentH} fill="url(#er-grid)" />

            {/* 外键连线：贝塞尔曲线 + 端点圆点 */}
            {edges.map((e) => {
              const mx = (e.x1 + e.x2) / 2;
              const path = `M ${e.x1} ${e.y1} C ${mx} ${e.y1}, ${mx} ${e.y2}, ${e.x2} ${e.y2}`;
              return (
                <g key={e.key} opacity={e.highlight ? 1 : 0.12}>
                  <path d={path} fill="none" stroke="hsl(var(--primary))" strokeWidth={1.6} markerEnd="url(#er-dot)" />
                  <title>{e.label}</title>
                </g>
              );
            })}

            {/* 表节点卡片 */}
            {visible.map((n) => {
              const h = nodeHeight(n.columns.length);
              const dim = selected && selected !== n.name;
              const isSel = selected === n.name;
              return (
                <g key={n.name} transform={`translate(${n.x},${n.y})`} opacity={dim ? 0.45 : 1} onMouseDown={(e) => onMouseDown(e, n)} className="cursor-move">
                  {/* 卡片主体 + 阴影 */}
                  <rect width={NODE_W} height={h} rx={9} fill="hsl(var(--card))" stroke={isSel ? 'hsl(var(--primary))' : 'hsl(var(--border))'} strokeWidth={isSel ? 2 : 1} filter="url(#er-shadow)" />
                  {/* 表头：实色带（圆角矩形 + 补平底部圆角）+ 底部细线 */}
                  <rect width={NODE_W} height={HEAD_H + 9} rx={9} fill="hsl(var(--primary) / 0.1)" />
                  <rect y={HEAD_H - 9} width={NODE_W} height={9} fill="hsl(var(--primary) / 0.1)" />
                  <line x1={0} y1={HEAD_H} x2={NODE_W} y2={HEAD_H} stroke="hsl(var(--border))" />
                  {/* 左侧强调条 */}
                  <rect x={0} y={9} width={3} height={HEAD_H - 9} rx={1.5} fill="hsl(var(--primary))" />
                  {/* 表名 */}
                  <text x={12} y={24} fontSize={13} fontWeight={600} fill="hsl(var(--foreground))">
                    {n.name.length > 26 ? `${n.name.slice(0, 26)}…` : n.name}
                  </text>
                  {/* 列数徽标 */}
                  <text x={NODE_W - 10} y={24} fontSize={10} textAnchor="end" fill="hsl(var(--muted-foreground))">{n.columns.length}</text>
                  {/* 列 */}
                  {n.columns.slice(0, MAX_COLS).map((c, i) => {
                    const y = HEAD_H + i * ROW_H;
                    const pk = c.key === 'PRI';
                    return (
                      <g key={c.name}>
                        {i > 0 && <line x1={10} y1={y} x2={NODE_W - 10} y2={y} stroke="hsl(var(--border))" strokeOpacity={0.5} />}
                        {pk && <circle cx={14} cy={y + ROW_H / 2} r={2.5} fill="hsl(var(--warning))" />}
                        <text x={pk ? 22 : 14} y={y + 15} fontSize={11.5} fontFamily="var(--font-mono)" fontWeight={pk ? 600 : 400} fill="hsl(var(--foreground))">
                          {c.name.length > 22 ? `${c.name.slice(0, 22)}…` : c.name}
                        </text>
                        <text x={NODE_W - 10} y={y + 15} fontSize={9.5} textAnchor="end" fill="hsl(var(--muted-foreground))" opacity={0.85}>{c.dataType}</text>
                      </g>
                    );
                  })}
                  {n.columns.length > MAX_COLS && (
                    <text x={12} y={HEAD_H + MAX_COLS * ROW_H + 16} fontSize={10} fill="hsl(var(--muted-foreground))" fontStyle="italic">
                      … 还有 {n.columns.length - MAX_COLS} 列
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}
