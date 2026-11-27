import { useEffect, useMemo, useState } from 'react';
import { ConnectionPicker } from '@renderer/components/common/ConnectionPicker';
import { Empty, ErrorBox, InlineError, Loading } from '@renderer/components/common/States';
import { FullScreenHeader } from '@renderer/components/shell/FullScreenHeader';
import { api } from '@renderer/api';
import { useConnections } from '@renderer/store/connectionStore';
import { Button } from '@renderer/components/ui/button';
import type { SchemaDiffResult } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';

/**
 * ⑦ 结构对比屏幕（真实实现）。
 *
 * 选两个已连接的 MySQL/PostgreSQL（类型须一致），点「对比」经 `api.runDiff()`
 * 对两侧库做真实内省（information_schema），逐表展示 新增 / 修改(列类型变化) / 删除。
 * PG 连接可分别为两侧指定 目标库 + 模式（默认 public）；MySQL 可指定目标库。
 * 仅统计实体表（BASE TABLE），排除视图/物化视图噪音（如 PostGIS 系统视图）。
 *
 * @since 0.1.0
 */
type Filter = 'all' | 'added' | 'modified' | 'removed';

const META: Record<string, { label: string; cls: string }> = {
  added: { label: '新增', cls: 'bg-success/15 text-success' },
  modified: { label: '修改', cls: 'bg-warn/15 text-warning' },
  removed: { label: '删除', cls: 'bg-destructive/15 text-destructive' },
};

/** 一侧的 库/模式 选择器（PG=库+模式；MySQL=库；选择器跟随连接类型显隐） */
function SideTargets({
  connId,
  db,
  schema,
  onDb,
  onSchema,
}: {
  connId: string | null;
  db: string;
  schema: string;
  onDb: (v: string) => void;
  onSchema: (v: string) => void;
}) {
  const connections = useConnections((s) => s.connections);
  const conn = connections.find((c) => c.id === connId);
  const isPg = conn?.kind === 'postgres';
  const isDbKind = conn?.kind === 'mysql' || isPg;
  const [dbs, setDbs] = useState<string[]>([]);
  const [schemas, setSchemas] = useState<string[]>([]);

  // 连接变化 → 自动连接（幂等，已连接直接返回）→ 拉取库清单（建链失败静默：下拉留空，对比时仍走连接默认库）
  useEffect(() => {
    setDbs([]);
    setSchemas([]);
    if (!connId || !isDbKind) return;
    let alive = true;
    const ready = conn && conn.status !== 'connected' ? api.connect(connId).catch(() => undefined) : Promise.resolve();
    ready
      .then(() => api.listDatabases(connId))
      .then((list) => { if (alive) setDbs(list); })
      .catch(() => {});
    return () => { alive = false; };
  }, [connId, isDbKind]);

  // 库清单到位后给默认值：优先连接配置里填的库，否则取第一个
  useEffect(() => {
    if (!isDbKind || !dbs.length) return;
    if (db && dbs.includes(db)) return;
    onDb((conn?.database && dbs.includes(conn.database) ? conn.database : dbs[0]) ?? '');
  }, [dbs, db, isDbKind, conn?.database, onDb]);

  // PG：库变化 → 拉取该库的模式清单（public 排最前由后端保证），默认 public
  useEffect(() => {
    if (!isPg || !connId) return;
    let alive = true;
    api
      .listSchemas(connId, db || undefined)
      .then((list) => {
        if (!alive) return;
        setSchemas(list);
        onSchema(list.includes(schema) ? schema : list.includes('public') ? 'public' : (list[0] ?? 'public'));
      })
      .catch(() => {});
    return () => { alive = false; };
    // schema 故意不入依赖：仅在 库/连接 变化时校正，避免用户手选后被覆盖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, db, isPg]);

  if (!connId || !isDbKind) return null;
  return (
    <>
      <label className="flex items-center gap-2">
        <span className="w-8 shrink-0 text-[11px] text-muted-foreground">库</span>
        <select value={db} onChange={(e) => onDb(e.target.value)} className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {!dbs.length && <option value="">（连接默认库）</option>}
          {dbs.map((d) => (
            <option key={d} value={d}>{d}</option>
          ))}
        </select>
      </label>
      {isPg && (
        <label className="flex items-center gap-2">
          <span className="w-8 shrink-0 text-[11px] text-muted-foreground">模式</span>
          <select value={schema} onChange={(e) => onSchema(e.target.value)} className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {!schemas.length && <option value="public">public</option>}
            {schemas.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}

export function SchemaDiffScreen() {
  const [leftId, setLeftId] = useState<string | null>(null);
  const [rightId, setRightId] = useState<string | null>(null);
  const [leftDb, setLeftDb] = useState('');
  const [rightDb, setRightDb] = useState('');
  const [leftSchema, setLeftSchema] = useState('public');
  const [rightSchema, setRightSchema] = useState('public');
  const [filter, setFilter] = useState<Filter>('all');
  const [result, setResult] = useState<SchemaDiffResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 同步 SQL 预览：方向 + 每条 DDL 的勾选状态（DROP 默认不勾选） */
  const [syncPreview, setSyncPreview] = useState<{
    direction: 'right' | 'left';
    statements: { sql: string; item: string; checked: boolean; destructive: boolean }[];
  } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  const run = async () => {
    if (!leftId || !rightId) { setError('请选择源与目标两个连接'); return; }
    setRunning(true); setError(null);
    try {
      setResult(await api.runDiff(
        leftId,
        rightId,
        { database: leftDb || undefined, schema: leftSchema || undefined },
        { database: rightDb || undefined, schema: rightSchema || undefined },
      ));
    } catch (e) {
      setError((e as Error).message); setResult(null);
    } finally { setRunning(false); }
  };

  /** 生成同步 SQL 预览（不执行）：把差异项的 DDL 展开为可勾选列表 */
  const openSyncPreview = (direction: 'right' | 'left') => {
    if (!result) return;
    setSyncMsg(null);
    const statements: { sql: string; item: string; checked: boolean; destructive: boolean }[] = [];
    for (const item of result.items) {
      const ddl = direction === 'right' ? item.ddlToRight : item.ddlToLeft;
      for (const sql of ddl ?? []) {
        const destructive = /DROP\s+(TABLE|COLUMN)/i.test(sql);
        statements.push({ sql, item: item.name, checked: !destructive, destructive });
      }
    }
    if (statements.length === 0) { setError('没有需要同步的结构差异'); return; }
    setSyncPreview({ direction, statements });
  };

  /** 执行勾选的同步 DDL */
  const applySync = async () => {
    if (!syncPreview) return;
    const chosen = syncPreview.statements.filter((s) => s.checked).map((s) => s.sql);
    if (!chosen.length) { setSyncMsg('请至少勾选一条语句'); return; }
    const targetId = syncPreview.direction === 'right' ? rightId : leftId;
    const targetDb = syncPreview.direction === 'right' ? rightDb : leftDb;
    if (!targetId) { setSyncMsg('目标连接无效'); return; }
    setSyncing(true);
    setSyncMsg(null);
    try {
      const r = await api.applySchemaSync(targetId, chosen, targetDb || undefined);
      if (r.error) {
        setSyncMsg(`已执行 ${r.executed}/${r.total} 条；${r.error}`);
      } else {
        setSyncMsg(`结构同步完成：${r.executed} 条 DDL 已执行`);
        setSyncPreview(null);
        // 重新对比，刷新差异状态
        void run();
      }
    } catch (e) {
      setSyncMsg(`同步失败：${(e as Error).message}`);
    } finally {
      setSyncing(false);
    }
  };

  const rows = result ? result.items.filter((i) => filter === 'all' || (filter === 'added' && !i.inLeft) || (filter === 'removed' && !i.inRight) || (filter === 'modified' && i.changes.length > 0 && i.inLeft && i.inRight)) : [];

  // 统计：用于左栏概览卡与右栏筛选按钮角标
  const stat = useMemo(() => {
    if (!result) return null;
    let added = 0, modified = 0, removed = 0;
    for (const i of result.items) {
      if (!i.inLeft) added++;
      else if (!i.inRight) removed++;
      else if (i.changes.length) modified++;
    }
    return { added, modified, removed, total: result.items.length, diff: added + modified + removed };
  }, [result]);

  const FILTERS: { id: Filter; label: string; n: number | null }[] = [
    { id: 'all', label: '全部', n: stat?.total ?? null },
    { id: 'added', label: META.added.label, n: stat?.added ?? null },
    { id: 'modified', label: META.modified.label, n: stat?.modified ?? null },
    { id: 'removed', label: META.removed.label, n: stat?.removed ?? null },
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background">
      <FullScreenHeader
        title="结构对比"
        subtitle="对两个库做真实内省，逐表列出新增 / 修改 / 删除"
        actions={
          stat && (
            <span className="flex items-center gap-2 text-[11px]">
              <span className="text-muted-foreground">共 {stat.total} 个对象</span>
              <span className={stat.diff ? 'text-warning' : 'text-success'}>{stat.diff ? `${stat.diff} 处差异` : '结构一致'}</span>
            </span>
          )
        }
      />

      {/* —— 主体：左配置 / 右结果 —— */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3 xl:grid-cols-[minmax(300px,360px)_1fr] xl:overflow-hidden">
        {/* ══ 左栏：源 → 目标 → 对比 ══ */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-auto">
          <SidePanel step={1} title="源库" tone="accent">
            <label className="flex items-center gap-2">
              <span className="w-8 shrink-0 text-[11px] text-muted-foreground">连接</span>
              <ConnectionPicker kind={['mysql', 'postgres']} value={leftId} onChange={(id) => { setLeftId(id); setLeftDb(''); setLeftSchema('public'); }} placeholder="选择连接…" />
            </label>
            <SideTargets connId={leftId} db={leftDb} schema={leftSchema} onDb={setLeftDb} onSchema={setLeftSchema} />
          </SidePanel>

          <div className="flex items-center gap-2 pl-1 text-[11px] text-muted-foreground">
            <Icon name="arrowRight" className="h-3.5 w-3.5 shrink-0 text-primary"  />
            对比方向
          </div>

          <SidePanel step={2} title="目标库" tone="ok">
            <label className="flex items-center gap-2">
              <span className="w-8 shrink-0 text-[11px] text-muted-foreground">连接</span>
              <ConnectionPicker kind={['mysql', 'postgres']} value={rightId} onChange={(id) => { setRightId(id); setRightDb(''); setRightSchema('public'); }} placeholder="选择连接…" />
            </label>
            <SideTargets connId={rightId} db={rightDb} schema={rightSchema} onDb={setRightDb} onSchema={setRightSchema} />
          </SidePanel>

          {error && <InlineError text={error} tone="prod" />}

          <div className="mt-auto shrink-0 pt-1">
            <Button
              onClick={() => void run()}
              disabled={running || !leftId || !rightId}
              className="h-9 w-full text-[12px]"
            >
              {running ? '对比中…' : '开始对比'}
            </Button>
          </div>
        </div>

        {/* ══ 右栏：结果表 ══ */}
        <div className="flex flex-col gap-3 xl:min-h-0 xl:overflow-hidden">
          {/* 结果表 */}
          <section className="flex h-[320px] flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm xl:h-auto xl:min-h-0 xl:flex-1">
            <header className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-[13px] font-medium text-foreground">
              <span>差异明细</span>
              {result && (
                <span className="text-[11px] text-muted-foreground">
                  {rows.length === result.items.length
                    ? `${rows.length} 个对象`
                    : `${rows.length} / ${result.items.length} 个对象`}
                </span>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <div className="flex gap-1 rounded-lg border border-border bg-background p-0.5">
                  {FILTERS.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => setFilter(t.id)}
                      className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[11px] transition-colors ${
                        filter === t.id ? 'bg-primary font-medium text-primary-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                      }`}
                    >
                      {t.label}
                      {t.n !== null && (
                        <span className={`tabular-nums ${filter === t.id ? 'text-primary-foreground/75' : 'text-muted-foreground'}`}>{t.n}</span>
                      )}
                    </button>
                  ))}
                </div>
                {stat && stat.diff > 0 && (
                  <>
                    <span className="h-4 w-px bg-border" />
                    <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => openSyncPreview('right')} title="生成把左库结构同步到右库的 SQL（预览确认后执行）">
                      同步 → 右库
                    </Button>
                    <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => openSyncPreview('left')} title="生成把右库结构同步到左库的 SQL（预览确认后执行）">
                      ← 同步到左库
                    </Button>
                  </>
                )}
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-auto">
              {!result && !error && !running && (
                <Empty text="选择源与目标两个数据库（PG 可指定库与模式），点击「开始对比」查看真实结构差异。" />
              )}
              {running && <Loading text="内省数据库结构…" />}
              {error && !result && <ErrorBox message={error} onRetry={run} />}
              {result && (
                <table className="w-full text-[12px]">
                  <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
                    <tr className="border-b border-border text-left">
                      <th className="w-24 px-4 py-2 font-normal">状态</th>
                      <th className="px-3 py-2 font-medium">对象</th>
                      <th className="px-3 py-2 font-medium">变更说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((d) => {
                      const kind = !d.inLeft ? 'added' : !d.inRight ? 'removed' : 'modified';
                      return (
                        <tr key={d.name} className="border-b border-border/50 transition-colors hover:bg-secondary/50">
                          <td className="px-4 py-2"><span className={`rounded px-1.5 py-0.5 text-[10px] ${META[kind].cls}`}>{META[kind].label}</span></td>
                          <td className="px-3 py-2 font-mono text-foreground">{d.name}</td>
                          <td className="px-3 py-2 text-muted-foreground">{d.changes.length ? d.changes.join('；') : '结构一致'}</td>
                        </tr>
                      );
                    })}
                    {rows.length === 0 && (
                      <tr><td colSpan={3} className="px-3 py-6 text-center text-muted-foreground">
                        {filter === 'all' ? '两侧结构完全一致，无差异' : `无「${META[filter].label}」类差异`}
                      </td></tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* 同步 SQL 预览对话框：逐条勾选，确认后真实执行 */}
      {syncPreview && (
        <div className="fixed inset-0 z-[130] flex items-center justify-center bg-black/50" onMouseDown={() => !syncing && setSyncPreview(null)}>
          <div className="flex max-h-[80vh] w-[720px] flex-col rounded-lg border border-border bg-card shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <header className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <div>
                <div className="text-[13px] font-medium text-foreground">结构同步 SQL 预览</div>
                <div className="text-[11px] text-muted-foreground">
                  方向：左库 → {syncPreview.direction === 'right' ? '右库' : '左库'} · 共 {syncPreview.statements.length} 条语句（删除类默认不勾选）
                </div>
              </div>
              <button className="text-muted-foreground hover:text-foreground" onClick={() => setSyncPreview(null)} title="关闭">✕</button>
            </header>
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
              {syncPreview.statements.map((s, i) => (
                <label key={`${s.item}-${i}`} className={`block rounded-md border p-2.5 ${s.destructive ? 'border-destructive/40 bg-destructive/5' : 'border-border'}`}>
                  <div className="mb-1 flex items-center gap-2 text-[11px]">
                    <input
                      type="checkbox"
                      checked={s.checked}
                      onChange={(e) => setSyncPreview((p) => p ? {
                        ...p,
                        statements: p.statements.map((x, j) => j === i ? { ...x, checked: e.target.checked } : x),
                      } : p)}
                      className="h-3.5 w-3.5 accent-primary"
                    />
                    <span className="font-mono text-foreground">{s.item}</span>
                    {s.destructive && <span className="rounded bg-destructive/15 px-1.5 text-[10px] text-destructive">破坏性操作</span>}
                  </div>
                  <pre className={`whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed ${s.destructive ? 'text-destructive' : 'text-foreground/90'}`}>{s.sql}</pre>
                </label>
              ))}
            </div>
            <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-4 py-3">
              <span className={`text-[11px] ${syncMsg?.startsWith('同步失败') || syncMsg?.includes('失败') ? 'text-destructive' : 'text-success'}`}>{syncMsg ?? ''}</span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={syncing} onClick={() => setSyncPreview(null)}>取消</Button>
                <Button size="sm" disabled={syncing || !syncPreview.statements.some((s) => s.checked)} onClick={() => void applySync()}>
                  {syncing ? '执行中…' : `确认执行（${syncPreview.statements.filter((s) => s.checked).length} 条）`}
                </Button>
              </div>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}

/** 左栏配置分组卡片（与数据传输屏同款视觉语言） */
function SidePanel({
  step,
  title,
  tone,
  children,
}: {
  step: number;
  title: string;
  tone: 'accent' | 'ok';
  children: React.ReactNode;
}) {
  const bar = tone === 'accent' ? 'bg-primary' : 'bg-success';
  return (
    <section className="rounded-lg border border-border bg-card shadow-sm">
      <header className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3 text-[13px] font-medium text-foreground">
        <span className={`h-3.5 w-0.5 rounded-full ${bar}`} />
        <span>{title}</span>
        <span className="ml-auto text-[10px] text-muted-foreground">步骤 {step}</span>
      </header>
      <div className="space-y-2 p-2.5">{children}</div>
    </section>
  );
}
