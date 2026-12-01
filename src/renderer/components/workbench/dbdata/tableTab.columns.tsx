import type { RefObject } from 'react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@renderer/components/common/icons';
import { createPortal } from 'react-dom';
import { errMsg } from '@renderer/utils/errMsg';
import { useTabVisible } from '@renderer/utils/useTabVisible';
import { Button } from '@renderer/components/ui/button';
import type { DbColumn, DbColumnAlterSpec } from '@shared/types';
import { ColKeyIcon } from './tableTab.colIcons';
import { commonTypesFor, splitType, DEF_PRESETS, DraftCol, StructEditField, DefRect } from './tableTab.utils';

export function InlineEditInput({ initial, editRef, onCommit, onCancel }: { initial: string; editRef: RefObject<HTMLInputElement>; onCommit: (v: string) => void; onCancel: () => void }) {
  return (
    <input
      ref={editRef}
      defaultValue={initial}
      /* size=2 压掉 input 固有宽度：auto 列布局下 input 的默认 size(≈20字符) 会把整列撑宽 */
      size={2}
      className="absolute inset-0 h-full w-full bg-background px-1 text-left text-foreground outline-none"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onCommit((e.target as HTMLInputElement).value);
        if (e.key === 'Escape') onCancel();
      }}
      onBlur={(e) => onCommit(e.target.value)}
    />
  );
}

/** 默认值预设下拉锚点矩形 */

export const StructRow = memo(function StructRow({
  col,
  isPk,
  staged,
  dropped,
  editing,
  defRect,
  dialect,
  editRef,
  onEdit,
  onCommit,
  onCommitNullable,
  onCopy,
  onDropCol,
  onDefMenu,
  onCloseDefMenu,
  onCancelEdit,
}: {
  col: DbColumn;
  isPk: boolean;
  /** 该字段的预操作修改（null = 无；行内即时预览新值，执行前不影响数据库） */
  staged: DbColumnAlterSpec | null;
  /** 该字段是否已预操作删除（行内划线标红，再点删除按钮可撤销） */
  dropped: boolean;
  /** 该行正在编辑的字段（null = 未编辑） */
  editing: StructEditField | null;
  /** 默认值预设下拉锚点矩形（null = 未打开；仅本行打开时非空） */
  defRect: DefRect | null;
  dialect: string;
  editRef: RefObject<HTMLInputElement>;
  onEdit: (col: DbColumn, field: StructEditField, hint: string) => { onDoubleClick: () => void; title: string };
  onCommit: (field: StructEditField, value: string, col: DbColumn) => void;
  onCommitNullable: (col: DbColumn, nullable: boolean) => void;
  onCopy: (col: DbColumn) => void;
  onDropCol: (name: string) => void;
  onDefMenu: (col: DbColumn, el: HTMLButtonElement) => void;
  onCloseDefMenu: () => void;
  onCancelEdit: () => void;
}) {
  // 预操作预览值：有暂存修改时行内直接展示新值（编辑定位仍用原字段名）
  const name = staged?.name ?? col.name;
  const fullType = staged?.fullType ?? col.fullType ?? col.dataType;
  const nullable = staged?.nullable ?? col.nullable;
  const defaultValue = staged && 'defaultValue' in staged ? (staged.defaultValue ?? '') : (col.defaultValue ?? '');
  const comment = staged && 'comment' in staged ? (staged.comment ?? '') : (col.comment ?? '');
  const { base, len } = splitType(fullType);
  return (
    <tr className={dropped ? 'bg-destructive/5 line-through decoration-destructive/50' : staged ? 'bg-primary/10' : 'hover:bg-secondary/60'}>
      <td className="border-b border-r border-border bg-background px-1 py-[3px] text-right text-muted-foreground tabular-nums">{Number.isFinite(col.ordinal) ? col.ordinal : ''}</td>
      {/* 操作：复制（以该列属性预填末行草稿）/ 删除字段（预操作，可撤销） */}
      <td className="border-b border-r border-border px-1 py-[3px] text-center">
        <div className="flex items-center justify-center gap-0.5">
          <button
            tabIndex={-1}
            onClick={() => onCopy(col)}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-primary"
            title={`复制 ${col.name} 属性为新字段（暂存到底部）`}
          >
            <Icon name="copy" className="h-3 w-3" />
          </button>
          <button
            tabIndex={-1}
            onClick={() => onDropCol(col.name)}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-destructive/80 hover:bg-destructive/10 hover:text-destructive"
            title={dropped ? `撤销删除 ${col.name}（预操作）` : `删除字段 ${col.name}（预操作，确认后执行 DROP COLUMN）`}
          >
            <Icon name={dropped ? 'refresh' : 'trash'} className="h-3 w-3" />
          </button>
        </div>
      </td>
      <td className="relative cursor-text border-b border-r border-border px-2 py-[3px] text-foreground" {...onEdit(col, 'name', '修改字段名（RENAME）')}>
        {editing === 'name' ? (
          <InlineEditInput initial={name} editRef={editRef} onCommit={(v) => onCommit('name', v, col)} onCancel={onCancelEdit} />
        ) : (
          <span className="flex items-center gap-1.5">
            {isPk && <ColKeyIcon />}
            <span className={`truncate ${staged?.name ? 'font-medium text-primary' : ''}`} title={name}>{name}</span>
          </span>
        )}
      </td>
      <td className="relative cursor-text border-b border-r border-border px-2 py-[3px] font-mono text-primary" {...onEdit(col, 'type', '修改数据类型（含长度，ALTER TYPE / MODIFY）')}>
        {editing === 'type' ? (
          <InlineCombo
            initial={fullType}
            options={commonTypesFor(dialect)}
            onCommit={(v) => void onCommit('type', v, col)}
            onCancel={onCancelEdit}
          />
        ) : (
          <span className="block truncate" title={`${fullType}（双击编辑）`}>{base}</span>
        )}
      </td>
      <td className="relative cursor-text border-b border-r border-border px-2 py-[3px] text-muted-foreground" {...onEdit(col, 'len', '修改长度/精度')}>
        {editing === 'len' ? (
          <InlineEditInput initial={len} editRef={editRef} onCommit={(v) => onCommit('len', v, col)} onCancel={onCancelEdit} />
        ) : (
          <span className="block truncate tabular-nums">{len}</span>
        )}
      </td>
      <td className="border-b border-r border-border px-2 py-[3px] text-center">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-accent"
          checked={nullable}
          disabled={isPk}
          onChange={(e) => void onCommitNullable(col, e.target.checked)}
          title={isPk ? '主键列固定非空' : '勾选 = 可为空（预操作，Ctrl+S 确认后生效）'}
        />
      </td>
      <td className="border-b border-r border-border px-2 py-[3px] text-center">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-accent"
          checked={isPk}
          disabled
          title={isPk ? '主键列' : '已有字段的主键约束请通过 DDL / 索引管理'}
        />
      </td>
      <td className="relative cursor-text border-b border-r border-border px-1 py-[3px] text-muted-foreground" {...onEdit(col, 'default', '修改默认值（清空 = 移除默认值）')}>
        {editing === 'default' ? (
          <InlineCombo
            initial={defaultValue}
            options={DEF_PRESETS}
            emptyLabel="''（无默认）"
            onCommit={(v) => void onCommit('default', v, col)}
            onCancel={onCancelEdit}
          />
        ) : (
          <div className="flex items-center gap-0.5">
            <span className="min-w-0 flex-1 truncate font-mono text-primary" title={defaultValue}>{defaultValue}</span>
            <button
              tabIndex={-1}
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onClick={(e) => { e.stopPropagation(); if (defRect) onCloseDefMenu(); else onDefMenu(col, e.currentTarget); }}
              className="grid h-4 w-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
              title="选择常用默认值"
            >
              <Icon name="chevronDown" className="h-3 w-3" strokeWidth={2.2} />
            </button>
          </div>
        )}
        {defRect && (
          <OptionMenu
            rect={defRect}
            options={DEF_PRESETS}
            emptyLabel="''（无默认）"
            onPick={(v) => { onCloseDefMenu(); void onCommit('default', v, col); }}
            onClose={onCloseDefMenu}
          />
        )}
      </td>
      <td className="relative cursor-text border-b border-border px-2 py-[3px] text-muted-foreground" {...onEdit(col, 'comment', '修改注释（清空 = 清除注释）')}>
        {editing === 'comment' ? <InlineEditInput initial={comment} editRef={editRef} onCommit={(v) => onCommit('comment', v, col)} onCancel={onCancelEdit} /> : <span className="block truncate" title={comment}>{comment}</span>}
      </td>
    </tr>
  );
});

/** 属性子页：列结构网格（DBeaver 式行内编辑：#/操作/字段名/类型/长度/可为空/主键/默认值/注释）。
 *  **一切操作都是预操作**：新增字段 / 修改字段（名称/类型/长度/默认值/注释）/ 勾选可为空 / 删除字段
 *  全部先暂存（行内即时预览效果，不影响数据库），「确认」/Ctrl+S 弹出本次全部变动的 SQL →
 *  复制 / 复制并执行 / 执行 后才真正落库。 */

export function ColumnsView({ meta, loading, ddlMsg, dialect, db, table, onExecDdl, onPreviewAlter }: {
  meta: DbColumn[];
  loading: boolean;
  ddlMsg: string | null;
  /** 连接方言（mysql / postgres / oracle），决定内联编辑与 DDL 生成的行为 */
  dialect: string;
  /** 所属库（PG 的 schema / MySQL 的 database；用于生成限定表名） */
  db: string | undefined;
  table: string;
  /** 确认弹窗「执行/复制并执行」→ 逐条执行本次变动的 SQL；resolve = 全部成功（父组件已刷新结构） */
  onExecDdl: (sqls: string[]) => Promise<void>;
  /** 预览某个已有字段的修改 SQL（主进程 dryRun 生成，与真实执行语句完全一致，不执行） */
  onPreviewAlter: (oldName: string, spec: DbColumnAlterSpec) => Promise<string[]>;
}) {
  /** 内联编辑状态：目标列 + 编辑字段 + 当前输入值（null = 未在编辑） */
  const [edit, setEdit] = useState<{ name: string; field: 'name' | 'type' | 'len' | 'default' | 'comment'; value: string } | null>(null);
  /** 默认值预设下拉：目标列名 + 锚点矩形（点单元格右侧 ▾ 弹出） */
  const [defMenu, setDefMenu] = useState<{ name: string; rect: { left: number; top: number; width: number } } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // 常驻挂载：隐藏的「列」子页不能拦截 Ctrl+S 或执行 DDL
  const { ref: rootRef, isHidden } = useTabVisible<HTMLDivElement>();
  useEffect(() => {
    if (edit) inputRef.current?.focus();
  }, [edit]);

  /** 暂存行（新增字段，可多行）：点底部「+」追加，确认弹窗执行成功后清空 */
  const [pendings, setPendings] = useState<(DraftCol & { id: number })[]>([]);
  const nextPid = useRef(1);
  /** 已有字段的预操作修改（key = 原字段名，多个编辑合并；执行成功后清空） */
  const [alters, setAlters] = useState<Record<string, DbColumnAlterSpec>>({});
  /** 预操作删除的字段名（执行成功后清空；再次点击可撤销） */
  const [drops, setDrops] = useState<string[]>([]);
  /** 确认弹窗：SQL 预览（确认时快照）/ 执行中 / 执行错误 / 已复制提示 */
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmSqls, setConfirmSqls] = useState<string[]>([]);
  const [execBusy, setExecBusy] = useState(false);
  const [execErr, setExecErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** 暂存行校验错误（确认时校验，展示在表格末尾） */
  const [pendingErr, setPendingErr] = useState<string | null>(null);
  /** 字段筛选（匹配 名称/类型/注释，不区分大小写）：列多时快速定位，同时减少渲染行数 */
  const [colFilter, setColFilter] = useState('');
  const filteredMeta = useMemo(() => {
    const k = colFilter.trim().toLowerCase();
    if (!k) return meta;
    return meta.filter((c) => c.name.toLowerCase().includes(k) || (c.comment ?? '').toLowerCase().includes(k) || (c.fullType ?? c.dataType).toLowerCase().includes(k));
  }, [meta, colFilter]);

  // 注意：所有 Hooks 必须无条件调用（React 规约 4.1 / rules-of-hooks）。
  // 加载态的提前 return 已下移到所有 Hooks 之后（见下方主 return 前），
  // 否则首帧 loading 时跳过这些 Hook、加载完成后又执行，触发「Rendered more hooks than during the previous render」崩溃。

  /**
   * 暂存（预操作）一个已有字段的修改：多个编辑按原字段名合并。
   * MySQL 语义要求完整列定义，故始终携带 fullType/nullable/autoIncrement 兜底。
   * 若合并后所有字段都与原值一致（用户改回了原值），则撤销该字段的整条预操作。
   */
  const stageAlter = useCallback((colName: string, patch: DbColumnAlterSpec, col: DbColumn) => {
    setAlters((m) => {
      const prev = m[colName] ?? {};
      const base: DbColumnAlterSpec =
        dialect === 'mysql'
          ? { ...prev, fullType: col.fullType ?? col.dataType, nullable: col.nullable, ...(col.extra === 'auto_increment' ? { autoIncrement: true } : {}) }
          : { ...prev };
      const merged: DbColumnAlterSpec = { ...base, ...patch };
      const origType = col.fullType ?? col.dataType;
      const same =
        (merged.name ?? col.name) === col.name &&
        (merged.fullType ?? origType) === origType &&
        (merged.nullable ?? col.nullable) === col.nullable &&
        (merged.defaultValue ?? col.defaultValue ?? '') === (col.defaultValue ?? '') &&
        (merged.comment ?? col.comment ?? '') === (col.comment ?? '');
      const next = { ...m };
      if (same) delete next[colName];
      else next[colName] = merged;
      return next;
    });
  }, [dialect]);

  /** 双击提交编辑 → 暂存（仅暂存变化的字段，不改数据库；行内即时预览新值） */
  const commit = useCallback((field: 'name' | 'type' | 'len' | 'default' | 'comment', value: string, col: DbColumn) => {
    setEdit(null);
    const patch: DbColumnAlterSpec = {};
    if (field === 'name') {
      const nv = value.trim();
      if (nv && nv !== col.name) patch.name = nv;
    } else if (field === 'type') {
      const tv = value.trim();
      if (tv && tv !== (col.fullType ?? col.dataType)) patch.fullType = tv;
    } else if (field === 'len') {
      const { base, len } = splitType(col.fullType ?? col.dataType);
      const nv = value.trim();
      if (nv === len) return;
      patch.fullType = nv ? `${base}(${nv})` : base;
    } else if (field === 'default') {
      if (value !== (col.defaultValue ?? '')) patch.defaultValue = value;
    } else if (field === 'comment') {
      if (value !== (col.comment ?? '')) patch.comment = value;
    }
    if (Object.keys(patch).length === 0) return;
    stageAlter(col.name, patch, col);
  }, [stageAlter]);

  /** 勾选空性 → 暂存（主键列固定非空不可勾；勾回原值 = 撤销该条预操作） */
  const commitNullable = useCallback((col: DbColumn, nullable: boolean) => {
    stageAlter(col.name, { nullable }, col);
  }, [stageAlter]);

  /** 暂存 / 撤销删除字段（预操作，执行前不影响数据库；同时撤销该列的其他预操作修改） */
  const stageDrop = useCallback((name: string) => {
    setDrops((d) => (d.includes(name) ? d.filter((x) => x !== name) : [...d, name]));
    setAlters((m) => {
      if (!(name in m)) return m;
      const n = { ...m };
      delete n[name];
      return n;
    });
  }, []);

  /** 双击进入内联编辑（useCallback 保持引用稳定，配合 StructRow 的 memo 避免全表重渲染） */
  const startEdit = useCallback((col: DbColumn, field: 'name' | 'type' | 'len' | 'default' | 'comment', hint: string) => ({
    onDoubleClick: () => setEdit({ name: col.name, field, value: '' }),
    title: `${hint}（双击编辑，Enter 提交 / Esc 取消）`,
  }), []);

  /** 打开默认值预设下拉（记录锚点矩形） */
  const openDefMenu = useCallback((col: DbColumn, el: HTMLButtonElement) => {
    const r = el.getBoundingClientRect();
    setDefMenu({ name: col.name, rect: { left: r.left, top: r.bottom + 2, width: Math.max(r.width, 150) } });
  }, []);

  /** 单元格通用双击起点（样式类合并进各自的 className，避免覆盖） */
  /** 点底部「+」：追加一行暂存字段 */
  const addPending = () => {
    setPendingErr(null);
    setPendings((p) => [...p, { id: nextPid.current++, name: '', base: 'varchar', len: '255', nullable: true, pk: false, def: '', comment: '' }]);
  };
  const updatePending = (id: number, patch: Partial<DraftCol>) =>
    setPendings((p) => p.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  const removePending = (id: number) => setPendings((p) => p.filter((d) => d.id !== id));

  /** 复制字段：以该列属性追加一行暂存字段（列名加 _copy 后缀） */
  /** 复制已有字段属性为新暂存行 */
  const copyToPending = useCallback((col: DbColumn) => {
    const { base, len } = splitType(col.fullType ?? col.dataType);
    setPendingErr(null);
    setPendings((p) => [
      ...p,
      { id: nextPid.current++, name: `${col.name}_copy`, base, len, nullable: col.nullable, pk: false, def: col.defaultValue ?? '', comment: col.comment ?? '' },
    ]);
  }, []);

  /** 取消编辑 / 关闭默认值下拉（useCallback 稳定引用，供 memo 行使用） */
  const cancelEdit = useCallback(() => setEdit(null), []);
  const closeDefMenu = useCallback(() => setDefMenu(null), []);

  /** 生成限定表名（MySQL 反引号，其余双引号；与主进程 quoteIdent 语义一致） */
  const qualifiedTable = () => {
    const q = (n: string) => (dialect === 'mysql' ? `\`${n.replace(/`/g, '``')}\`` : `"${n.replace(/"/g, '""')}"`);
    return db ? `${q(db)}.${q(table)}` : q(table);
  };

  /** 生成新增暂存行的 DDL：每个暂存行一条 ADD COLUMN（MySQL 注释内联 / PG·Oracle 单独 COMMENT ON），勾选主键再补 ADD PRIMARY KEY */
  const buildAddDdl = (): string[] => {
    const tbl = qualifiedTable();
    const isMysql = dialect === 'mysql';
    const q = (n: string) => (isMysql ? `\`${n.replace(/`/g, '``')}\`` : `"${n.replace(/"/g, '""')}"`);
    const sqls: string[] = [];
    for (const d of pendings) {
      const name = d.name.trim();
      const base = d.base.trim();
      const len = d.len.trim();
      const parts = [`${q(name)} ${len ? `${base}(${len})` : base}`];
      if (!d.nullable) parts.push('NOT NULL');
      if (d.def.trim()) parts.push(`DEFAULT ${d.def.trim()}`);
      if (isMysql && d.comment.trim()) parts.push(`COMMENT '${d.comment.trim().replace(/'/g, "''")}'`);
      sqls.push(`ALTER TABLE ${tbl} ADD COLUMN ${parts.join(' ')}`);
      if (!isMysql && d.comment.trim()) sqls.push(`COMMENT ON COLUMN ${tbl}.${q(name)} IS '${d.comment.trim().replace(/'/g, "''")}'`);
      if (d.pk) sqls.push(`ALTER TABLE ${tbl} ADD PRIMARY KEY (${q(name)})`);
    }
    return sqls;
  };

  /** 生成删除字段的 DDL（删除同样是预操作，确认后才执行） */
  const buildDropDdl = (name: string): string => {
    const isMysql = dialect === 'mysql';
    const qn = isMysql ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
    return `ALTER TABLE ${qualifiedTable()} DROP COLUMN ${qn}`;
  };

  /** 本次预操作总数（新增行 + 已有字段修改 + 删除） */
  const changeCount = pendings.length + Object.keys(alters).length + drops.length;

  /** 确认（按钮 / Ctrl+S）：先校验暂存行，再由主进程生成全部预览 SQL（快照），弹出确认弹窗 */
  const tryConfirm = async () => {
    if (execBusy || changeCount === 0) return;
    for (const d of pendings) {
      const name = d.name.trim();
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        setPendingErr(`字段「${name || '(未填写)'}」列名仅允许字母、数字、下划线，且以字母或下划线开头`);
        return;
      }
      if (!d.base.trim()) {
        setPendingErr(`字段「${name}」请填写数据类型`);
        return;
      }
    }
    const names = pendings.map((d) => d.name.trim().toLowerCase());
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) {
      setPendingErr(`新增字段名重复：${dup}`);
      return;
    }
    const clash = meta.find((c) => !drops.includes(c.name) && names.includes(c.name.toLowerCase()));
    if (clash) {
      setPendingErr(`字段「${clash.name}」已存在于表中`);
      return;
    }
    // 组装 SQL：修改已有字段（主进程 dryRun 生成，与执行语句一致）→ 新增字段 → 删除字段
    const sqls: string[] = [];
    try {
      for (const [oldName, spec] of Object.entries(alters)) {
        sqls.push(...(await onPreviewAlter(oldName, spec)));
      }
    } catch (e) {
      setPendingErr(errMsg(e));
      return;
    }
    sqls.push(...buildAddDdl());
    for (const n of drops) sqls.push(buildDropDdl(n));
    setPendingErr(null);
    setExecErr(null);
    setCopied(false);
    setConfirmSqls(sqls);
    setConfirmOpen(true);
  };

  /** Ctrl+S（Cmd+S）= 确认：存在预操作时拦截浏览器保存 */
  useEffect(() => {
    if (changeCount === 0) return;
    const h = (e: KeyboardEvent) => {
      if (isHidden()) return; // 常驻挂载：隐藏 tab 不拦截快捷键、不执行 DDL
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!confirmOpen) void tryConfirm();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  /** 弹窗执行（executeOnly=false 时先复制 SQL）；成功后清空全部预操作并关闭弹窗 */
  const executeDdl = async (alsoCopy: boolean) => {
    const sqls = confirmSqls;
    if (sqls.length === 0) return;
    if (alsoCopy) {
      try {
        await navigator.clipboard.writeText(sqls.join(';\n') + ';');
        setCopied(true);
      } catch {
        /* 剪贴板失败不阻塞执行 */
      }
    }
    setExecBusy(true);
    setExecErr(null);
    try {
      await onExecDdl(sqls);
      setPendings([]);
      setAlters({});
      setDrops([]);
      setConfirmOpen(false);
    } catch (e) {
      setExecErr(errMsg(e));
    } finally {
      setExecBusy(false);
    }
  };

  /** 草稿行编辑态输入框样式（常驻可编辑观感：浅描边，聚焦高亮） */
  const draftInputCls = 'w-full min-w-0 rounded-sm border border-border bg-background px-1 py-0.5 text-foreground outline-none focus:border-primary';

  // 加载态提前 return：必须位于所有 Hooks 之后，保证每次渲染 Hook 调用顺序一致。
  if (loading && meta.length === 0)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <div className="p-3 text-[length:calc(var(--pref-fs)*0.786)] text-muted-foreground">加载列结构…</div>
      </div>
    );

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      {/* 卡头：bar + 标题 + 列数 pill + 编辑提示 + 新增（追加末行草稿） */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <span className="h-3.5 w-[3px] shrink-0 rounded-full bg-primary" />
        <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.857)] font-semibold text-foreground">结构</span>
        <span className="shrink-0 rounded-full border border-border/70 bg-muted px-2 text-[length:calc(var(--pref-fs)*0.714)] leading-4 tabular-nums text-muted-foreground">
          {colFilter.trim() ? `${filteredMeta.length}/${meta.length} 列` : `${meta.length} 列`}
        </span>
        {/* 字段筛选：匹配 名称/类型/注释（列多时定位 + 减少渲染行数） */}
        <div className="relative shrink-0">
          <Icon name="search" className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={colFilter}
            onChange={(e) => setColFilter(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setColFilter(''); }}
            placeholder="筛选字段"
            spellCheck={false}
            className="h-6 w-32 rounded border border-border bg-background pl-6 pr-5 text-[length:calc(var(--pref-fs)*0.714)] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
            title="按 字段名 / 类型 / 注释 过滤（不区分大小写，Esc 清空）"
          />
          {colFilter && (
            <button
              onClick={() => setColFilter('')}
              className="absolute right-0.5 top-1/2 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
              title="清空筛选"
            >
              <Icon name="close-2" className="h-2.5 w-2.5" strokeWidth={2.4} />
            </button>
          )}
        </div>
        {ddlMsg && <span className="shrink-0 text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">{ddlMsg}</span>}
        <span className="min-w-0 flex-1 truncate text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">双击 字段名/类型/长度/默认值/注释 编辑 · 勾选可为空 · 删除字段 —— 均为预操作，Ctrl+S 确认后才执行</span>
        {changeCount > 0 && (
          <Button
            size="sm"
            className="shrink-0"
            onClick={() => void tryConfirm()}
            title={`确认本次 ${changeCount} 项变更（Ctrl+S），预览 SQL 后执行才真正变更到数据库`}
          >
            <Icon name="check" className="h-3.5 w-3.5" strokeWidth={2.4} />
            确认变更（{changeCount}）
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {/* 固定布局 + 百分比列宽用内联 style：复用 dev 服务的 JIT 缓存可能停更，内联保证生效 */}
        <table className="w-full border-collapse text-[length:calc(var(--pref-fs)*0.786)]" style={{ tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '4%' }} />
            <col style={{ width: '7%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '11%' }} />
            <col style={{ width: '7%' }} />
            <col style={{ width: '6%' }} />
            <col style={{ width: '5.5%' }} />
            <col style={{ width: '13%' }} />
            <col />
          </colgroup>
          <thead className="sticky top-0 z-10">
            <tr className="bg-muted">
              <th className="w-9 border-b-2 border-r border-border bg-background px-1 py-1 text-right text-muted-foreground">#</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-center font-medium text-foreground">操作</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">字段名</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">类型</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">长度</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-center font-medium text-foreground">可为空</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-center font-medium text-foreground">主键</th>
              <th className="whitespace-nowrap border-b-2 border-r border-border bg-muted px-2 py-1 text-left font-medium text-foreground">默认值</th>
              <th className="whitespace-nowrap border-b-2 border-border bg-muted px-2 py-1 text-left font-medium text-foreground">注释</th>
            </tr>
          </thead>
          <tbody>
            {filteredMeta.map((c) => (
              <StructRow
                key={c.name}
                col={c}
                isPk={c.key === 'PRI'}
                staged={alters[c.name] ?? null}
                dropped={drops.includes(c.name)}
                editing={edit?.name === c.name ? edit.field : null}
                defRect={defMenu?.name === c.name ? defMenu.rect : null}
                dialect={dialect}
                editRef={inputRef}
                onEdit={startEdit}
                onCommit={commit}
                onCommitNullable={commitNullable}
                onCopy={copyToPending}
                onDropCol={stageDrop}
                onDefMenu={openDefMenu}
                onCloseDefMenu={closeDefMenu}
                onCancelEdit={cancelEdit}
              />
            ))}
            {filteredMeta.length === 0 && pendings.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-6 text-center text-muted-foreground">
                  {colFilter.trim() ? `无匹配字段（筛选：${colFilter.trim()}）` : '无字段'}
                </td>
              </tr>
            )}
            {/* 暂存行（新增字段，可多行）：填写完点卡头「确认新增」或 Ctrl+S 预览 SQL 后才落库 */}
            {pendings.map((d, idx) => (
              <tr key={d.id} className="bg-primary/10">
                <td className="border-b border-r border-border bg-background px-1 py-[3px] text-right text-primary tabular-nums">{meta.length + idx + 1}</td>
                <td className="border-b border-r border-border px-1 py-[3px] text-center">
                  <button
                    tabIndex={-1}
                    onClick={() => removePending(d.id)}
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
                    title="移除该行（不执行任何 SQL）"
                  >
                    <Icon name="close-2" className="h-3 w-3" strokeWidth={2.2} />
                  </button>
                </td>
                <td className="border-b border-r border-border px-1 py-[3px]">
                  <input
                    autoFocus
                    value={d.name}
                    onChange={(e) => updatePending(d.id, { name: e.target.value })}
                    placeholder="column_name"
                    spellCheck={false}
                    className={draftInputCls}
                  />
                </td>
                <td className="border-b border-r border-border px-1 py-[3px]">
                  <DraftCombo
                    value={d.base}
                    options={commonTypesFor(dialect)}
                    onChange={(v) => updatePending(d.id, { base: v })}
                    onPick={(v) => { const s = splitType(v); updatePending(d.id, { base: s.base, len: s.len }); }}
                  />
                </td>
                <td className="border-b border-r border-border px-1 py-[3px]">
                  <input
                    value={d.len}
                    onChange={(e) => updatePending(d.id, { len: e.target.value })}
                    placeholder="-"
                    spellCheck={false}
                    className={`${draftInputCls} tabular-nums`}
                  />
                </td>
                <td className="border-b border-r border-border px-2 py-[3px] text-center">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-accent"
                    checked={d.nullable && !d.pk}
                    disabled={d.pk}
                    onChange={(e) => updatePending(d.id, { nullable: e.target.checked })}
                    title="勾选 = 可为空（主键列固定非空）"
                  />
                </td>
                <td className="border-b border-r border-border px-2 py-[3px] text-center">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-accent"
                    checked={d.pk}
                    onChange={(e) => updatePending(d.id, { pk: e.target.checked })}
                    title="勾选 = 设为主键（确认时生成 ADD PRIMARY KEY）"
                  />
                </td>
                <td className="border-b border-r border-border px-1 py-[3px]">
                  <DraftCombo
                    value={d.def}
                    options={DEF_PRESETS}
                    emptyLabel="''（无默认）"
                    onChange={(v) => updatePending(d.id, { def: v })}
                    onPick={(v) => updatePending(d.id, { def: v })}
                  />
                </td>
                <td className="border-b border-border px-1 py-[3px]">
                  <input
                    value={d.comment}
                    onChange={(e) => updatePending(d.id, { comment: e.target.value })}
                    placeholder="字段备注（可选）"
                    className={draftInputCls}
                  />
                </td>
              </tr>
            ))}
            {/* 底部「+」行：+ 号位于序号列下方，点击追加一行新字段（预操作） */}
            <tr className="cursor-pointer hover:bg-secondary" onClick={addPending} title="点击新增一行字段（预操作，确认后执行 SQL 落库）">
              <td className="border-b border-border px-1 py-[3px] text-center text-primary">
                <Icon name="plus" className="inline h-3.5 w-3.5" strokeWidth={2.4} />
              </td>
              <td colSpan={8} className="border-b border-border px-2 py-[3px] text-muted-foreground">
                点击添加新字段
              </td>
            </tr>
            {pendingErr && (
              <tr>
                <td colSpan={9} className="px-3 py-1.5 text-destructive" title={pendingErr}>
                  {pendingErr}
                </td>
              </tr>
            )}
            {meta.length === 0 && !loading && pendings.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-6 text-center text-muted-foreground">
                  无列信息，点击下方「+」添加字段
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 确认弹窗：预览本次全部变动（修改/新增/删除）的 SQL → 复制 / 复制并执行 / 执行（执行成功才真正变更数据库） */}
      {confirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={() => !execBusy && setConfirmOpen(false)}>
          <div className="flex max-h-[80vh] w-[640px] flex-col rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <div className="mb-2 flex items-center gap-2">
              <span className="text-[length:calc(var(--pref-fs)*0.929)] font-semibold text-foreground">本次变更（{changeCount} 项）</span>
              <span className="text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">
                {[
                  Object.keys(alters).length > 0 ? `修改 ${Object.keys(alters).length}` : '',
                  pendings.length > 0 ? `新增 ${pendings.length}` : '',
                  drops.length > 0 ? `删除 ${drops.length}` : '',
                ].filter(Boolean).join(' · ')}
              </span>
              <span className="text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">确认无误后执行才会变更到数据库</span>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto rounded border border-border bg-background p-2.5 font-mono text-[12px] leading-relaxed text-foreground" spellCheck={false}>
              {confirmSqls.join(';\n') + ';'}
            </pre>
            {copied && <div className="mt-1.5 text-[length:calc(var(--pref-fs)*0.714)] text-success">SQL 已复制到剪贴板</div>}
            {execErr && <div className="mt-1.5 text-[length:calc(var(--pref-fs)*0.714)] text-destructive" title={execErr}>执行失败：{execErr}</div>}
            <div className="mt-3 flex justify-end gap-2">
              <Button
                variant="outline" size="sm" className="h-7"
                disabled={execBusy}
                onClick={() => {
                  void navigator.clipboard.writeText(confirmSqls.join(';\n') + ';').then(() => setCopied(true)).catch(() => undefined);
                }}
                title="复制 SQL 到剪贴板（不执行）"
              >
                复制
              </Button>
              <Button
                variant="outline" size="sm" className="h-7 border-primary text-primary hover:bg-secondary"
                disabled={execBusy}
                onClick={() => void executeDdl(true)}
                title="复制 SQL 并执行"
              >
                复制并执行
              </Button>
              <Button
                size="sm" className="h-7"
                disabled={execBusy}
                onClick={() => void executeDdl(false)}
                title="执行 SQL，变更到数据库"
              >
                {execBusy ? '执行中…' : '执行'}
              </Button>
              <Button
                variant="outline" size="sm" className="h-7"
                disabled={execBusy}
                onClick={() => setConfirmOpen(false)}
              >
                取消
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function OptionMenu({ rect, options, onPick, onClose, emptyLabel }: {
  rect: { left: number; top: number; width: number };
  options: string[];
  onPick: (v: string) => void;
  onClose: () => void;
  /** 空串选项的展示文案（默认值列：''（无默认）） */
  emptyLabel?: string;
}) {
  useEffect(() => {
    const h = () => onClose();
    window.addEventListener('mousedown', h);
    return () => window.removeEventListener('mousedown', h);
  }, [onClose]);
  return createPortal(
    <div
      className="fixed z-[60] max-h-64 min-w-[160px] overflow-auto rounded-md border border-border bg-muted py-1 font-mono text-[13px] text-foreground shadow-lg"
      style={{ left: rect.left, top: rect.top, width: rect.width }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {options.map((t, i) => (
        <div
          key={`${t}-${i}`}
          onMouseDown={(e) => { e.preventDefault(); onPick(t); }}
          className="cursor-pointer px-2.5 py-1 hover:bg-secondary hover:text-primary"
        >
          {t === '' ? emptyLabel ?? "''" : t}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/** 内联组合编辑（双击单元格出现）：输入框 + ▾ 全量预设下拉（portal）；输入或点选后提交，Esc 取消，失焦提交 */
export function InlineCombo({ initial, options, onCommit, onCancel, emptyLabel }: {
  initial: string;
  options: string[];
  onCommit: (v: string) => void;
  onCancel: () => void;
  emptyLabel?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const list = initial && !options.includes(initial) ? [initial, ...options] : options;

  const syncRect = () => {
    const r = ref.current?.closest('div')?.getBoundingClientRect();
    if (r) setRect({ left: r.left, top: r.bottom + 2, width: Math.max(r.width, 160) });
  };
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const commitValue = (v: string) => onCommit(v.trim());
  return (
    <>
      {/* 绝对定位铺满单元格（td 需 relative）：不参与行高计算，编辑态不会把行撑开 */}
      <div className="absolute inset-0 flex items-center gap-0.5 bg-background outline-none">
        <input
          ref={ref}
          defaultValue={initial}
          /* size=2 压掉 input 固有宽度，避免编辑态把单元格撑宽 */
          size={2}
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent px-1 text-left font-mono text-foreground outline-none"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && !open) {
              e.preventDefault();
              syncRect();
              setOpen(true);
            } else if (e.key === 'Enter') {
              commitValue((e.target as HTMLInputElement).value);
            } else if (e.key === 'Escape') {
              onCancel();
            }
          }}
          onBlur={(e) => commitValue(e.target.value)}
          title="输入或从下拉选择（↓ 打开预设 / Enter 提交 / Esc 取消）"
        />
        <button
          tabIndex={-1}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); syncRect(); setOpen((o) => !o); }}
          className="grid h-4 w-4 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
          title="预设列表"
        >
          <Icon name="chevronDown" className="h-3 w-3" strokeWidth={2.2} />
        </button>
      </div>
      {open && rect && (
        <OptionMenu
          rect={rect}
          options={list}
          emptyLabel={emptyLabel}
          onPick={(v) => { setOpen(false); commitValue(v); }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** 草稿行组合输入：受控输入 + ▾ 预设下拉（点选经 onPick 写回草稿，不直接提交） */
export function DraftCombo({ value, onChange, onPick, options, emptyLabel }: {
  value: string;
  onChange: (v: string) => void;
  onPick: (v: string) => void;
  options: string[];
  emptyLabel?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const sync = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (r) setRect({ left: r.left, top: r.bottom + 2, width: Math.max(r.width, 150) });
  };
  return (
    <>
      <div ref={wrapRef} className="flex min-w-0 items-center gap-0.5">
        <input
          value={value}
          size={2}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 flex-1 bg-transparent px-0.5 py-0.5 text-left font-mono text-primary outline-none"
        />
        <button
          tabIndex={-1}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); sync(); setOpen((o) => !o); }}
          className="grid h-4 w-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
          title="常用值"
        >
          <Icon name="chevronDown" className="h-3 w-3" strokeWidth={2.2} />
        </button>
      </div>
      {open && rect && (
        <OptionMenu
          rect={rect}
          options={options}
          emptyLabel={emptyLabel}
          onPick={(v) => { setOpen(false); onPick(v); }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** 由内省元数据合成 CREATE TABLE DDL（方言感知：PG/Oracle 双引号、MySQL 反引号；含表/列注释） */
