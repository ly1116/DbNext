import { useMemo, useState } from 'react';
import { Badge } from '@renderer/components/ui/badge';
import { Button } from '@renderer/components/ui/button';
import { Icon } from '@renderer/components/common/icons';
import type { ExplainNode } from './explainParser';
import { explainStats } from './explainParser';

/**
 * 执行计划可视化面板：树形展示节点（成本/行数/耗时），高亮热点节点。
 */
export function ExplainPanel({ nodes, rawText, onClose }: { nodes: ExplainNode[]; rawText: string; onClose: () => void }) {
  const [selected, setSelected] = useState<ExplainNode | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const stats = useMemo(() => explainStats(nodes), [nodes]);
  const maxCost = stats.maxCost ?? 1;

  const renderNode = (n: ExplainNode, depth: number, key: string) => {
    const isHot = n.cost && Number(n.cost.split('..')[1]) / maxCost > 0.5;
    const isScan = /Seq Scan|ALL/i.test(n.kind);
    return (
      <div key={key}>
        <button
          onClick={() => setSelected(n)}
          className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${selected === n ? 'bg-secondary' : 'hover:bg-secondary/60'}`}
          style={{ paddingLeft: `${8 + depth * 20}px` }}
          title={n.raw}
        >
          <span className="w-3 shrink-0 text-2xs text-muted-foreground">{depth > 0 ? '└' : ''}</span>
          <Icon name={isScan ? 'warning' : 'chevronRight'} className={`h-3.5 w-3.5 shrink-0 ${isScan ? 'text-warning' : 'text-muted-foreground'}`} />
          <span className="min-w-0 flex-1 truncate font-medium">{n.title}</span>
          {n.table && <span className="shrink-0 text-2xs text-muted-foreground">{n.table}</span>}
          {n.cost && <Badge variant="secondary" className={`shrink-0 border-0 text-2xs ${isHot ? 'bg-warning/20 text-warning' : ''}`}>cost {n.cost}</Badge>}
          {n.estRows !== undefined && <span className="shrink-0 text-2xs text-muted-foreground">rows ~{n.estRows}</span>}
          {n.actualTime && <Badge variant="outline" className="shrink-0 border-0 text-2xs">{n.actualTime} ms</Badge>}
          {n.actualRows !== undefined && <span className="shrink-0 text-2xs text-muted-foreground">实际 {n.actualRows} 行</span>}
        </button>
        {n.details.map((d, i) => (
          <div key={i} className="truncate py-0.5 font-mono text-2xs text-muted-foreground" style={{ paddingLeft: `${34 + depth * 20}px` }} title={d}>
            {d}
          </div>
        ))}
        {n.children.map((c, i) => renderNode(c, depth + 1, `${key}-${i}`))}
      </div>
    );
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <Icon name="bolt" className="h-4 w-4 text-primary" />
        <span className="text-md font-medium">执行计划</span>
        <Badge variant="secondary" className="border-0 text-2xs">{stats.count} 节点</Badge>
        {stats.maxActualMs !== undefined && <Badge variant="secondary" className="border-0 text-2xs">最慢 {stats.maxActualMs.toFixed(2)} ms</Badge>}
        {stats.tableScans > 0 && <Badge variant="destructive" className="border-0 text-2xs">{stats.tableScans} 处全表扫描</Badge>}
        <div className="flex-1" />
        <Button variant="ghost" size="sm" className="h-7 text-2xs" onClick={() => setShowRaw((v) => !v)}>{showRaw ? '树形' : '原文'}</Button>
        <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={onClose} title="关闭"><Icon name="close" className="h-3.5 w-3.5" /></Button>
      </div>

      {showRaw ? (
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-2xs leading-5">{rawText}</pre>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {nodes.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">无法解析该执行计划，请切换「原文」查看</div>
          ) : nodes.map((n, i) => renderNode(n, 0, `root-${i}`))}
        </div>
      )}

      {selected && !showRaw && (
        <div className="shrink-0 border-t border-border bg-muted/30 px-3 py-2">
          <div className="mb-1 flex items-center gap-2">
            <span className="text-xs font-medium">{selected.title}</span>
            <Button variant="link" size="sm" className="h-auto p-0 text-2xs" onClick={() => setSelected(null)}>收起</Button>
          </div>
          <div className="flex flex-wrap gap-3 text-2xs text-muted-foreground">
            {selected.kind && <span>类型: <span className="font-mono text-foreground">{selected.kind}</span></span>}
            {selected.cost && <span>成本: <span className="font-mono text-foreground">{selected.cost}</span></span>}
            {selected.estRows !== undefined && <span>预估行数: <span className="font-mono text-foreground">{selected.estRows}</span></span>}
            {selected.actualRows !== undefined && <span>实际行数: <span className="font-mono text-foreground">{selected.actualRows}</span></span>}
            {selected.actualTime && <span>实际耗时: <span className="font-mono text-foreground">{selected.actualTime} ms</span></span>}
          </div>
          {selected.details.length > 0 && (
            <div className="mt-1 space-y-0.5">
              {selected.details.map((d, i) => <div key={i} className="truncate font-mono text-2xs text-muted-foreground" title={d}>{d}</div>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
