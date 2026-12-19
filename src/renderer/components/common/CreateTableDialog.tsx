import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@renderer/api';
import { shortTypeName } from '@renderer/utils/dbTypes';
import type { DbColumnSpec, DbColumnAlterSpec, DbCreateOptions } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Badge } from '@renderer/components/ui/badge';
import { cn } from '@renderer/utils/cn';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@renderer/components/ui/select';

/** 字段行（带稳定 uid：编辑模式按 uid 对齐原行做 diff，改名/删行都不会错位） */
type ColRow = DbColumnSpec & { uid: number };

interface CreateTableDialogProps {
  connectionId: string;
  /** 预置：db/schema/objectKind/editName */
  preset?: { db?: string; schema?: string; objectKind?: 'table' | 'view' | 'mview' | 'sequence' | 'function'; editName?: string };
  onClose: () => void;
  onCreated: () => void;
}

export function CreateTableDialog({ connectionId, preset, onClose, onCreated }: CreateTableDialogProps) {
  const isEditing = !!preset?.editName;
  const kind = preset?.objectKind ?? 'table';
  const db = preset?.db;
  const schema = preset?.schema;
  const initialName = preset?.editName ?? '';

  const [name, setName] = useState(initialName);
  const uidRef = useRef(1);
  const [columns, setColumns] = useState<ColRow[]>([{ name: '', fullType: 'varchar(255)', nullable: true, uid: 0 }]);
  /** 编辑模式：加载时的原始行快照（按 uid 对齐）与原始表注释，保存时据此 diff */
  const [origRows, setOrigRows] = useState<ColRow[]>([]);
  const [origComment, setOrigComment] = useState('');
  const [comment, setComment] = useState('');
  const [pkCols, setPkCols] = useState<string[]>([]);
  /** 编辑模式：加载时的原始主键快照，避免把所有列误判为「原有主键」 */
  const [origPkCols, setOrigPkCols] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<DbCreateOptions | null>(null);
  const [dialect, setDialect] = useState<'mysql' | 'postgres' | 'oracle'>('mysql');
  /** 高级选项（字符集 / 排序规则 / 表空间）：仅展示用，不参与建表 SQL */
  const [charset, setCharset] = useState('');
  const [collation, setCollation] = useState('');
  const [tablespace, setTablespace] = useState('');

  // 常用类型下拉（按方言区分）
  const [commonTypes] = useState(() => {
    const base = [
      'varchar(255)', 'char(36)', 'text', 'longtext',
      'int', 'bigint', 'smallint', 'tinyint',
      'decimal(10,2)', 'float', 'double',
      'date', 'datetime', 'timestamp', 'time',
      'boolean', 'json', 'uuid'
    ];
    return base;
  });
  // 加载连接方言和方言选项（字符集/排序规则/PG 表空间等）
  useEffect(() => {
    let cancelled = false;
    api.listConnections().then((conns) => {
      const conn = conns.find((c) => c.id === connectionId);
      if (conn && !cancelled) setDialect(conn.kind === 'postgres' ? 'postgres' : conn.kind === 'oracle' ? 'oracle' : 'mysql');
    });
    api.dbCreateOptions(connectionId).then((o) => {
      if (!cancelled) setOptions(o);
    });
    return () => { cancelled = true; };
  }, [connectionId]);

  const addColumn = () => setColumns((c) => [...c, { name: '', fullType: 'varchar(255)', nullable: true, uid: uidRef.current++ }]);
  const removeColumn = (i: number) => setColumns((c) => c.filter((_, idx) => idx !== i));
  const updateColumn = (i: number, field: keyof DbColumnSpec, value: string | boolean) =>
    setColumns((c) => c.map((col, idx) => (idx === i ? { ...col, [field]: value } : col)));

  const togglePk = (colName: string) =>
    setPkCols((p) => p.includes(colName) ? p.filter((n) => n !== colName) : [...p, colName]);

  const handleSubmit = async () => {
    if (!name.trim()) { setError('请输入表名'); return; }
    if (columns.some((c) => !c.name.trim())) { setError('所有字段必须填写名称'); return; }
    // MySQL 自增约束：必须为整数类型列且已设为主键（否则服务端建表报错）
    if (!isEditing && dialect === 'mysql') {
      for (const c of columns) {
        if (!c.autoIncrement) continue;
        const base = splitFullType(c.fullType).base.toLowerCase();
        if (!/^(tinyint|smallint|mediumint|int|integer|bigint)$/.test(base)) {
          setError(`自增列「${c.name}」必须是整数类型（当前 ${base}）`);
          return;
        }
        if (!pkCols.includes(c.name.trim())) {
          setError(`自增列「${c.name}」必须设置为主键`);
          return;
        }
      }
    }
    setLoading(true);
    setError(null);
    try {
      if (isEditing) {
        await saveEdits();
      } else {
        let sql = '';
        if (dialect === 'mysql') {
          sql = buildMySQLCreateTable(name.trim(), columns, pkCols, comment);
        } else if (dialect === 'postgres') {
          sql = buildPGCreateTable(name.trim(), columns, pkCols, comment, schema);
        } else if (dialect === 'oracle') {
          sql = buildOracleCreateTable(name.trim(), columns, pkCols, comment);
        } else {
          throw new Error('不支持的方言: ' + dialect);
        }
        await api.runSql(connectionId, sql);
      }
      onCreated();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  /**
   * 编辑模式保存：与加载时的快照做 diff，逐项提交真实的 DDL：
   * - 新增字段 → addColumn；删除字段 → dropColumn；修改字段 → alterColumn（仅变化项）；
   * - 主键变化 → 按方言 DROP/ADD PRIMARY KEY；
   * - 表注释变化 → 按方言 ALTER ... COMMENT / COMMENT ON TABLE。
   */
  const saveEdits = async () => {
    const table = name.trim();
    const origMap = new Map(origRows.map((r) => [r.uid, r]));
    const curUids = new Set(columns.map((c) => c.uid));

    // 1) 新增 / 修改字段
    for (const row of columns) {
      const orig = origMap.get(row.uid);
      if (!orig) {
        if (!row.name.trim()) continue;
        await api.addColumn(connectionId, schema, table, row, db);
        continue;
      }
      const spec: DbColumnAlterSpec = {};
      const changed =
        row.name.trim() !== orig.name ||
        row.fullType !== orig.fullType ||
        row.nullable !== orig.nullable ||
        (row.defaultValue ?? '') !== (orig.defaultValue ?? '') ||
        (row.comment ?? '') !== (orig.comment ?? '') ||
        (!!row.autoIncrement) !== (!!orig.autoIncrement);
      if (!changed) continue;
      if (row.name.trim() !== orig.name) spec.name = row.name.trim();
      if (row.fullType !== orig.fullType) spec.fullType = row.fullType;
      if (row.nullable !== orig.nullable) spec.nullable = row.nullable;
      if ((row.defaultValue ?? '') !== (orig.defaultValue ?? '')) spec.defaultValue = row.defaultValue ?? '';
      if ((row.comment ?? '') !== (orig.comment ?? '')) spec.comment = row.comment ?? '';
      if (dialect === 'mysql') {
        // MySQL MODIFY 是整列定义替换：必须带上完整定义（含未变化的默认值/注释），否则会被清掉
        spec.fullType = row.fullType;
        spec.nullable = row.nullable;
        spec.defaultValue = row.defaultValue ?? '';
        spec.comment = row.comment ?? '';
        spec.autoIncrement = row.autoIncrement === true;
      }
      await api.alterColumn(connectionId, schema, table, orig.name, spec, db);
    }

    // 2) 删除字段
    for (const orig of origRows) {
      if (!curUids.has(orig.uid)) await api.dropColumn(connectionId, schema, table, orig.name, db);
    }

    // 3) 主键变化 → DROP/ADD PRIMARY KEY（按方言）；重命名的主键列映射为新名
    const renames = new Map(origRows.filter((r) => curUids.has(r.uid)).map((r) => [r.name, columns.find((c) => c.uid === r.uid)?.name ?? r.name]));
    const beforePk = origPkCols.map((n) => renames.get(n) ?? n);
    const afterPk = pkCols.map((n) => renames.get(n) ?? n);
    const pkChanged = JSON.stringify([...beforePk].sort()) !== JSON.stringify([...afterPk].sort());
    if (pkChanged) {
      const hasPkBefore = beforePk.length > 0;
      // PG/Vastbase 的主键约束名不一定是 <table>_pkey（Vastbase 常见 <table>_key），
      // 直接硬编码 DROP 会报 "constraint ... does not exist"。先查真实名字再生成 DDL。
      let pkName = `${table}_pkey`;
      if (dialect === 'postgres' && hasPkBefore) {
        pkName = (await findPgPkConstraintName(connectionId, db, schema, table)) ?? pkName;
      }
      for (const stmt of pkStatements(dialect, schema, table, afterPk, hasPkBefore, afterPk.length > 0, pkName)) {
        await api.runSql(connectionId, stmt, db);
      }
    }

    // 4) 表注释变化
    if (comment !== origComment) {
      await api.runSql(connectionId, tableCommentStatement(dialect, schema, table, comment), db);
    }
  };

  // 如果是编辑模式，加载现有表结构（含表注释回填），并留存快照供保存时 diff
  useEffect(() => {
    if (isEditing && preset?.editName) {
      let cancelled = false;
      api.listColumns(connectionId, schema ?? '', preset.editName, db).then((cols) => {
        if (!cancelled) {
          const rows: ColRow[] = cols.map((c) => ({
            uid: uidRef.current++,
            name: c.name,
            fullType: shortTypeName(c.fullType ?? c.dataType),
            nullable: c.nullable,
            defaultValue: c.defaultValue,
            comment: c.comment,
            autoIncrement: c.key === 'PRI' && c.dataType.includes('int'),
            identity: c.key === 'PRI' && c.dataType.includes('int') ? 'default' : undefined,
          }));
          setColumns(rows);
          setOrigRows(rows);
          const loadedPk = cols.filter((c) => c.key === 'PRI').map((c) => c.name);
          setPkCols(loadedPk);
          setOrigPkCols(loadedPk);
        }
      });
      api
        .listObjectsMeta(connectionId, 'table', schema ?? '', db)
        .then((metas) => {
          if (!cancelled) {
            const c = metas.find((m) => m.name === preset?.editName)?.comment ?? '';
            setComment(c);
            setOrigComment(c);
          }
        })
        .catch(() => undefined);
      return () => { cancelled = true; };
    }
  }, [isEditing, preset?.editName, connectionId, schema, db]);

  /** 对话框内紧凑输入框（与数据网格编辑态一致的 h-7 尺寸，shadcn Input 尺寸覆盖） */
  const cellInputCls = 'h-7 w-full min-w-0 border-input bg-background px-1.5 text-xs shadow-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring';

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[92vh] max-w-[940px] flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border bg-gradient-to-r from-primary/[0.06] via-primary/[0.02] to-transparent px-5 py-3.5">
          <div className="flex items-center gap-3 pr-7">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-primary/70 text-primary-foreground shadow-sm">
              <Icon name="table-2" className="h-[18px] w-[18px]" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-[length:var(--fs-body)] font-semibold">
                {isEditing ? '编辑表' : kind === 'table' ? '新建表' : `新建${kind}`}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-[length:var(--fs-micro)] text-muted-foreground">
                {isEditing ? '修改表结构与字段定义' : '定义表基本信息与字段结构'}
              </DialogDescription>
            </div>
            <div className="min-w-0 flex-1" />
            <span className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-background/80 px-2 py-1 text-[length:var(--fs-micro)] shadow-sm">
              <Icon name="database" className="h-3 w-3 shrink-0 text-muted-foreground" />
              <span className="max-w-[200px] truncate font-mono text-muted-foreground">{name || '<未命名>'}</span>
            </span>
            {schema && (
              <Badge variant="secondary" className="shrink-0 rounded font-mono font-normal text-muted-foreground">{schema}</Badge>
            )}
          </div>
        </DialogHeader>

        {/* 主体 */}
        <div className="min-h-0 flex-1 space-y-3 overflow-auto bg-muted/20 p-4">
          {/* 基本信息：卡片分区 + 图标标签 */}
          <div className="rounded-lg border border-border bg-card p-3 shadow-sm">
            <div className="mb-2.5 flex items-center gap-2">
              <span className="flex h-5 w-5 items-center justify-center rounded bg-primary/10 text-primary">
                <Icon name="info" className="h-3 w-3" strokeWidth={2} />
              </span>
              <span className="text-[length:calc(var(--pref-fs)*0.9)] font-semibold text-foreground">基本信息</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">表名 <span className="text-destructive">*</span></label>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={isEditing}
                  className="h-8 text-xs disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/20"
                  placeholder="输入表名"
                  autoFocus
                />
              </div>
              <div>
                <label className="mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">备注</label>
                <Input
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  className="h-8 text-xs focus-visible:ring-2 focus-visible:ring-primary/20"
                  placeholder="表注释"
                />
              </div>
            </div>
          </div>

          {/* 字段定义：网格同款表头 + 紧凑编辑行 */}
          <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
            <div className="flex h-10 items-center gap-2 border-b border-border bg-gradient-to-r from-primary/[0.07] to-transparent px-3">
              <span className="flex h-5 w-5 items-center justify-center rounded bg-primary/10 text-primary">
                <Icon name="list" className="h-3 w-3" strokeWidth={2} />
              </span>
              <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.9)] font-semibold text-foreground">字段定义</span>
              <Badge className="h-[18px] shrink-0 rounded-full px-1.5 font-mono text-[length:calc(var(--pref-fs)*0.78)] font-medium tabular-nums">
                {columns.length} 列
              </Badge>
              <span className="min-w-0 flex-1 truncate text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">默认值为裸表达式：0 / '文本' / CURRENT_TIMESTAMP</span>
              <Button variant="ghost" size="sm" className="h-6 shrink-0 gap-1 px-1.5 text-[length:calc(var(--pref-fs)*0.82)] font-medium text-primary hover:bg-primary/10" onClick={addColumn}>
                <Icon name="plus" className="h-3 w-3" />
                添加字段
              </Button>
            </div>
            <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.9)]" style={{ tableLayout: 'fixed' }}>
              <colgroup>
                <col style={{ width: '36px' }} />
                <col style={{ width: '170px' }} />
                <col style={{ width: '150px' }} />
                <col style={{ width: '140px' }} />
                <col style={{ width: '68px' }} />
                <col style={{ width: '132px' }} />
                <col style={{ width: '48px' }} />
                <col style={{ width: '44px' }} />
                <col style={{ width: '44px' }} />
                <col style={{ width: '40px' }} />
              </colgroup>
              {/* 表头：数据网格同款（muted 渐变 + 2px 下边线） */}
              <thead>
                <tr className="bg-gradient-to-b from-muted to-muted/70 text-muted-foreground">
                  <th className="border-b-2 border-border px-1 py-1.5 text-right font-normal">#</th>
                  <th className="border-b-2 border-border px-2 py-1.5 text-left font-medium text-foreground">字段名</th>
                  <th className="border-b-2 border-border px-2 py-1.5 text-left font-medium text-foreground">注释</th>
                  <th className="border-b-2 border-border px-2 py-1.5 text-left font-medium text-foreground">类型</th>
                  <th className="border-b-2 border-border px-2 py-1.5 text-left font-medium text-foreground">长度</th>
                  <th className="border-b-2 border-border px-2 py-1.5 text-left font-medium text-foreground">默认值</th>
                  <th className="border-b-2 border-border px-1 py-1.5 text-center font-medium text-foreground">允许空</th>
                  <th className="border-b-2 border-border px-1 py-1.5 text-center font-medium text-foreground">主键</th>
                  <th className="border-b-2 border-border px-1 py-1.5 text-center font-medium text-foreground">自增</th>
                  <th className="border-b-2 border-border px-1 py-1.5 text-center font-medium text-foreground">操作</th>
                </tr>
              </thead>
              <tbody>
                {columns.map((col, i) => {
                  const base = splitFullType(col.fullType).base;
                  const hasArgs = TYPES_WITH_ARGS.has(base);
                  // 当前 fullType 与基类型默认参数不同（如 varchar(50)）时，下拉首项动态显示真实类型
                  const customType = col.fullType !== defaultFullType(base);
                  const isPk = pkCols.includes(col.name);
                  return (
                    <tr key={col.uid} className={cn('transition-colors hover:bg-primary/[0.045]', isPk && 'bg-primary/[0.03]')}>
                      <td className="border-b border-border px-1 py-1 text-right">
                        <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded bg-muted px-1 font-mono text-[length:calc(var(--pref-fs)*0.78)] tabular-nums text-muted-foreground">{i + 1}</span>
                      </td>
                      <td className="border-b border-border px-2 py-1">
                        <Input
                          value={col.name}
                          onChange={(e) => updateColumn(i, 'name', e.target.value)}
                          className={cellInputCls}
                          placeholder="字段名"
                        />
                      </td>
                      <td className="border-b border-border px-2 py-1">
                        <Input
                          value={col.comment ?? ''}
                          onChange={(e) => updateColumn(i, 'comment', e.target.value)}
                          className={cellInputCls}
                          placeholder="字段注释"
                        />
                      </td>
                      <td className="border-b border-border px-2 py-1">
                        <Select
                          value={customType ? '__custom__' : base}
                          onValueChange={(v) => { if (v !== '__custom__') updateColumn(i, 'fullType', defaultFullType(v)); }}
                        >
                          <SelectTrigger className={cellInputCls} title={col.fullType}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {customType && <SelectItem value="__custom__">{col.fullType}</SelectItem>}
                            {commonTypes.map((t) => (
                              <SelectItem key={t} value={t.split('(')[0]}>{t}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </td>
                      <td className="border-b border-border px-2 py-1">
                        <Input
                          value={splitFullType(col.fullType).args}
                          onChange={(e) => {
                            const { base: b } = splitFullType(col.fullType);
                            updateColumn(i, 'fullType', e.target.value.trim() ? `${b}(${e.target.value.trim()})` : b);
                          }}
                          disabled={!hasArgs}
                          className={`${cellInputCls} text-center disabled:opacity-40`}
                          placeholder={hasArgs ? (['decimal', 'numeric'].includes(base) ? '精度,标度' : '长度') : '—'}
                        />
                      </td>
                      <td className="border-b border-border px-2 py-1">
                        <DefCombo
                          value={col.defaultValue ?? ''}
                          onChange={(v) => updateColumn(i, 'defaultValue', v)}
                        />
                      </td>
                      <td className="border-b border-border px-1 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={col.nullable}
                          onChange={(e) => updateColumn(i, 'nullable', e.target.checked)}
                          className="h-3.5 w-3.5 cursor-pointer accent-primary"
                          title="允许 NULL"
                        />
                      </td>
                      <td className="border-b border-border px-1 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={pkCols.includes(col.name)}
                          onChange={() => togglePk(col.name)}
                          className="h-3.5 w-3.5 cursor-pointer accent-primary"
                          title="主键"
                        />
                      </td>
                      <td className="border-b border-border px-1 py-1 text-center">
                        <input
                          type="checkbox"
                          checked={!!col.autoIncrement}
                          disabled={dialect !== 'mysql'}
                          onChange={(e) => updateColumn(i, 'autoIncrement', e.target.checked)}
                          className="h-3.5 w-3.5 cursor-pointer accent-primary disabled:opacity-40"
                          title={dialect === 'mysql' ? 'AUTO_INCREMENT（需为主键的整数列）' : '仅 MySQL 支持自增；PG 可用 serial/identity 类型'}
                        />
                      </td>
                      <td className="border-b border-border px-1 py-1 text-center">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeColumn(i)}
                          disabled={columns.length === 1}
                          className="h-5 w-5 text-destructive hover:bg-destructive/10"
                          title="删除字段"
                        >
                          <Icon name="trash" className="h-3 w-3" />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 方言特有选项 */}
          {options && (
            <details className="group/adv rounded-lg border border-border bg-muted/30 open:bg-card">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-[length:calc(var(--pref-fs)*0.9)] font-medium text-foreground hover:text-primary">
                <Icon name="chevronRight" className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open/adv:rotate-90" />
                <Icon name="settings" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                高级选项
                <Badge variant="secondary" className="rounded font-mono font-normal text-muted-foreground">{dialect}</Badge>
              </summary>
              <div className="border-t border-border px-3 pb-1 pt-3">
                <div className="grid grid-cols-2 gap-3">
                {options.charsets?.length && (
                  <div>
                    <label className="mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">字符集</label>
                    <Select value={charset || '__def__'} onValueChange={(v) => setCharset(v === '__def__' ? '' : v)}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__def__">默认</SelectItem>
                        {options.charsets.map((c: unknown) => {
                          const cs = c as { name: string } | string;
                          const val = typeof cs === 'string' ? cs : cs.name;
                          return <SelectItem key={val} value={val}>{val}</SelectItem>;
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {options.collations?.length && (
                  <div>
                    <label className="mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">排序规则</label>
                    <Select value={collation || '__def__'} onValueChange={(v) => setCollation(v === '__def__' ? '' : v)}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__def__">默认</SelectItem>
                        {options.collations.map((c: unknown) => {
                          const cl = c as { name: string } | string;
                          const val = typeof cl === 'string' ? cl : cl.name;
                          return <SelectItem key={val} value={val}>{val}</SelectItem>;
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {options.tablespaces?.length && (
                  <div>
                    <label className="mb-1 block text-[length:calc(var(--pref-fs)*0.82)] text-muted-foreground">表空间</label>
                    <Select value={tablespace || '__def__'} onValueChange={(v) => setTablespace(v === '__def__' ? '' : v)}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__def__">默认</SelectItem>
                        {(options.tablespaces as string[]).map((t) => <SelectItem key={t} value={t}>{t}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                </div>
              </div>
            </details>
          )}

          {error && <div className="rounded border border-destructive/20 bg-destructive/10 p-2 text-[length:calc(var(--pref-fs)*0.9)] text-destructive">{error}</div>}
        </div>

        {/* 底部按钮 */}
        <DialogFooter className="shrink-0 border-t border-border bg-muted/30 px-5 py-3">
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={onClose} disabled={loading}>取消</Button>
          <Button size="sm" className="h-8 bg-gradient-to-r from-primary to-primary/85 px-4 text-xs shadow-sm" onClick={handleSubmit} disabled={loading}>
            {loading ? '创建中…' : isEditing ? '保存修改' : '创建'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// —— 类型参数规则：切换基类型时重置括号参数，避免把 varchar(255) 的 255 拼到 decimal 上 ——
/** 默认值预设（「默认值」列下拉，与结构网格 DEF_PRESETS 保持一致；'' = 无默认值） */
const DEF_PRESETS = ['', 'NULL', '0', '1', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'now()', 'gen_random_uuid()'];

/** 预设下拉浮层（portal 到 body，避免被弹窗滚动容器裁剪；点击其他区域关闭） */
function DefMenu({ rect, onPick, onClose }: { rect: { left: number; top: number; width: number }; onPick: (v: string) => void; onClose: () => void }) {
  useEffect(() => {
    const h = () => onClose();
    window.addEventListener('mousedown', h);
    return () => window.removeEventListener('mousedown', h);
  }, [onClose]);
  return createPortal(
    <div
      className="fixed z-[60] max-h-64 min-w-[150px] overflow-auto rounded-md border border-border bg-popover py-1 font-mono text-md text-popover-foreground shadow-lg"
      style={{ left: rect.left, top: rect.top, width: rect.width }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {DEF_PRESETS.map((t, i) => (
        <div
          key={`${t}-${i}`}
          onMouseDown={(e) => { e.preventDefault(); onPick(t); }}
          className="cursor-pointer px-2.5 py-1 hover:bg-secondary hover:text-foreground"
        >
          {t === '' ? "''（无默认）" : t}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** 默认值组合输入：可输入 + ▾ 预设下拉（↓ 打开下拉，点选写回） */
function DefCombo({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const sync = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (r) setRect({ left: r.left, top: r.bottom + 2, width: Math.max(r.width, 150) });
  };
  return (
    <>
      <div
        ref={wrapRef}
        className="flex h-7 w-full min-w-0 items-center gap-0.5 rounded border border-input bg-background px-0.5 text-[length:calc(var(--pref-fs)*0.9)] outline-none focus-within:ring-1 focus-within:ring-ring"
      >
        <input
          value={value}
          size={2}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && !open) { e.preventDefault(); sync(); setOpen(true); }
          }}
          placeholder="0 / '文本' / …"
          className="min-w-0 flex-1 bg-transparent font-mono text-foreground outline-none placeholder:text-muted-foreground"
          title="DEFAULT 表达式：字符串需自带引号，如 0、'abc'、CURRENT_TIMESTAMP；↓ 打开预设"
        />
        <button
          tabIndex={-1}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); sync(); setOpen((o) => !o); }}
          className="grid h-4 w-4 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
          title="常用值"
        >
          <Icon name="chevronDown" className="h-3 w-3" strokeWidth={2.2} />
        </button>
      </div>
      {open && rect && (
        <DefMenu
          rect={rect}
          onPick={(v) => { setOpen(false); onChange(v); }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** 允许带括号参数的基类型（decimal/numeric 参数为「精度,标度」） */
const TYPES_WITH_ARGS = new Set(['varchar', 'char', 'decimal', 'numeric', 'float', 'double']);
/** 基类型切换时的默认 fullType（不在表内的基类型一律不带参数） */
const TYPE_DEFAULT_ARGS: Record<string, string> = { varchar: 'varchar(255)', char: 'char(36)', decimal: 'decimal(10,2)', numeric: 'numeric(10,2)' };

/** 由基类型得到切换后的默认 fullType */
function defaultFullType(base: string): string {
  return TYPE_DEFAULT_ARGS[base] ?? base;
}

/** 从 fullType 拆出基类型与括号内参数（无参数返回 ''） */
function splitFullType(fullType: string): { base: string; args: string } {
  const i = fullType.indexOf('(');
  if (i < 0) return { base: fullType, args: '' };
  return { base: fullType.slice(0, i), args: fullType.slice(i + 1, -1) };
}

// —— 方言化建表 SQL 生成 ——
function buildMySQLCreateTable(name: string, cols: DbColumnSpec[], pkCols: string[], comment: string): string {
  const colDefs = cols.map((c) => {
    let def = `\`${c.name}\` ${c.fullType}`;
    if (!c.nullable) def += ' NOT NULL';
    if (c.defaultValue !== undefined && c.defaultValue !== '') def += ` DEFAULT ${c.defaultValue}`;
    if (c.autoIncrement) def += ' AUTO_INCREMENT';
    if (c.comment) def += ` COMMENT '${c.comment.replace(/'/g, "\\'")}'`;
    return def;
  });
  if (pkCols.length > 0) {
    colDefs.push(`PRIMARY KEY (${pkCols.map((n) => `\`${n}\``).join(', ')})`);
  }
  let sql = `CREATE TABLE \`${name}\` (\n  ${colDefs.join(',\n  ')}\n)`;
  if (comment) sql += ` COMMENT='${comment.replace(/'/g, "\\'")}'`;
  sql += ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;';
  return sql;
}

function buildPGCreateTable(name: string, cols: DbColumnSpec[], pkCols: string[], comment: string, schema?: string): string {
  const prefix = schema ? `"${schema}".` : '';
  const colDefs = cols.map((c) => {
    let def = `"${c.name}" ${c.fullType}`;
    if (!c.nullable) def += ' NOT NULL';
    if (c.defaultValue !== undefined && c.defaultValue !== '') def += ` DEFAULT ${c.defaultValue}`;
    if (c.identity) def += c.identity === 'always' ? ' GENERATED ALWAYS AS IDENTITY' : ' GENERATED BY DEFAULT AS IDENTITY';
    return def;
  });
  if (pkCols.length > 0) {
    colDefs.push(`PRIMARY KEY (${pkCols.map((n) => `"${n}"`).join(', ')})`);
  }
  let sql = `CREATE TABLE ${prefix}"${name}" (\n  ${colDefs.join(',\n  ')}\n);`;
  if (comment) sql += ` COMMENT ON TABLE ${prefix}"${name}" IS '${comment.replace(/'/g, "''")}';`;
  return sql;
}

function buildOracleCreateTable(name: string, cols: DbColumnSpec[], pkCols: string[], comment: string): string {
  const colDefs = cols.map((c) => {
    let def = `"${c.name}" ${c.fullType}`;
    if (!c.nullable) def += ' NOT NULL';
    if (c.defaultValue !== undefined && c.defaultValue !== '') def += ` DEFAULT ${c.defaultValue}`;
    return def;
  });
  if (pkCols.length > 0) {
    colDefs.push(`CONSTRAINT "${name}_PK" PRIMARY KEY (${pkCols.map((n) => `"${n}"`).join(', ')})`);
  }
  let sql = `CREATE TABLE "${name}" (\n  ${colDefs.join(',\n  ')}\n);`;
  if (comment) sql += ` COMMENT ON TABLE "${name}" IS '${comment.replace(/'/g, "''")}';`;
  return sql;
}

// —— 编辑模式辅助：主键 / 表注释的方言化 DDL ——

/** MySQL 单引号转义（与建表生成保持一致） */
const escMy = (s: string) => s.replace(/'/g, "\\'");

/** 限定表名（编辑模式 DDL 用）：MySQL 库前缀反引号；PG 模式前缀双引号；Oracle 双引号 */
function qualifiedName(dialect: string, schema: string | undefined, table: string): string {
  if (dialect === 'mysql') return `\`${table.replace(/`/g, '``')}\``;
  const t = `"${table.replace(/"/g, '""')}"`;
  if (dialect === 'postgres' && schema) return `"${schema.replace(/"/g, '""')}".${t}`;
  return t;
}

/** 主键列清单片段 */
function pkList(dialect: string, cols: string[]): string {
  const q = (n: string) => (dialect === 'mysql' ? `\`${n.replace(/`/g, '``')}\`` : `"${n.replace(/"/g, '""')}"`);
  return cols.map(q).join(', ');
}

/**
 * 查询 PG/Vastbase 表上真实的主键约束名。
 * Vastbase(openGauss) 的默认约束名是 <table>_key 而非 PG 的 <table>_pkey，
 * 用户自建表也可能显式命名；硬编码名字 DROP 会报 "constraint ... does not exist"。
 * 内省失败时返回 undefined，由调用方回退到 <table>_pkey。
 */
async function findPgPkConstraintName(connectionId: string, db: string | undefined, schema: string | undefined, table: string): Promise<string | undefined> {
  try {
    const sc = (schema?.trim() || 'public').replace(/'/g, "''");
    const tb = table.replace(/'/g, "''");
    const res = await api.runSql(
      connectionId,
      `SELECT c.conname AS pkname
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE c.contype = 'p' AND n.nspname = '${sc}' AND r.relname = '${tb}'
        LIMIT 1`,
      db,
    );
    const name = res.rows?.[0]?.pkname;
    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/** 主键变化时的 DDL 语句序列（hasPkBefore/hasPkAfter 决定 DROP/ADD；pkName 为已存在的真实约束名） */
function pkStatements(dialect: string, schema: string | undefined, table: string, pkCols: string[], hasPkBefore: boolean, hasPkAfter: boolean, pkName: string): string[] {
  const t = qualifiedName(dialect, schema, table);
  const stmts: string[] = [];
  if (hasPkBefore && !hasPkAfter) {
    stmts.push(dialect === 'postgres' ? `ALTER TABLE ${t} DROP CONSTRAINT "${pkName}";` : `ALTER TABLE ${t} DROP PRIMARY KEY;`);
  } else if (hasPkBefore && hasPkAfter) {
    if (dialect === 'mysql') stmts.push(`ALTER TABLE ${t} DROP PRIMARY KEY, ADD PRIMARY KEY (${pkList(dialect, pkCols)});`);
    else if (dialect === 'postgres') stmts.push(`ALTER TABLE ${t} DROP CONSTRAINT "${pkName}", ADD CONSTRAINT "${pkName}" PRIMARY KEY (${pkList(dialect, pkCols)});`);
    else { stmts.push(`ALTER TABLE ${t} DROP PRIMARY KEY;`); stmts.push(`ALTER TABLE ${t} ADD PRIMARY KEY (${pkList(dialect, pkCols)});`); }
  } else if (!hasPkBefore && hasPkAfter) {
    stmts.push(dialect === 'postgres' ? `ALTER TABLE ${t} ADD CONSTRAINT "${pkName}" PRIMARY KEY (${pkList(dialect, pkCols)});` : `ALTER TABLE ${t} ADD PRIMARY KEY (${pkList(dialect, pkCols)});`);
  }
  return stmts;
}

/** 表注释更新语句（按方言） */
function tableCommentStatement(dialect: string, schema: string | undefined, table: string, comment: string): string {
  if (dialect === 'mysql') return `ALTER TABLE ${qualifiedName(dialect, schema, table)} COMMENT='${escMy(comment)}';`;
  return `COMMENT ON TABLE ${qualifiedName(dialect, schema, table)} IS '${comment.replace(/'/g, "''")}';`;
}
