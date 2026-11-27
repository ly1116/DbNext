import { useEffect, useState } from 'react';
import { api } from '@renderer/api';
import type { DbCreateOptions, DbCreateSpec } from '@shared/types';
import { Icon } from '@renderer/components/common/icons';

/** 库节点图标（与 DbTree 主文件同款，避免跨文件耦合） */
function DbIcon() {
  return <Icon name="database-2" className="h-3.5 w-3.5 shrink-0 text-primary" strokeWidth={1.7} />;
}

/**
 * 数据库树专用对话框（从 DbTree 抽出）：新建数据库 / 新建序列。
 * 均为方言感知（MySQL / PostgreSQL / Oracle），提交走真实 IPC。
 *
 * @since 0.2.2
 */

/**
 * 方言化「新建数据库」对话框（Navicat 风格）：
 * - MySQL：字符集 + 排序规则；
 * - PostgreSQL：属主 / 编码 / LC_COLLATE / LC_CTYPE / 模板 / 表空间 / 连接数上限；
 * - Oracle / Redis 暂不支持（菜单中不会触发本对话框）。
 */
export function DbCreateDialog({
  connId,
  kind,
  onClose,
  onCreated,
}: {
  connId: string;
  kind: 'mysql' | 'postgres' | 'oracle';
  onClose: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const [opts, setOpts] = useState<DbCreateOptions | null>(null);
  const [loadingOpts, setLoadingOpts] = useState(true);
  // —— 公共 ——
  const [charset, setCharset] = useState('utf8mb4');
  const [collation, setCollation] = useState('');
  const [owner, setOwner] = useState('');
  const [encoding, setEncoding] = useState('UTF8');
  const [lcCollate, setLcCollate] = useState('');
  const [lcCtype, setLcCtype] = useState('');
  const [template, setTemplate] = useState('template1');
  const [tablespace, setTablespace] = useState('');
  const [connLimit, setConnLimit] = useState(-1);
  const [err, setErr] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoadingOpts(true);
    api
      .dbCreateOptions(connId)
      .then((o) => {
        if (!alive) return;
        setOpts(o);
        if (o.kind === 'mysql') {
          const cs = o.charsets?.includes('utf8mb4') ? 'utf8mb4' : (o.charsets?.[0] ?? '');
          setCharset(cs);
        }
        setLoadingOpts(false);
      })
      .catch(() => alive && setLoadingOpts(false));
    return () => {
      alive = false;
    };
  }, [connId]);

  const nameOk = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name.trim());
  const collationsForCharset = kind === 'mysql' ? (opts?.collations ?? []).filter((c) => c.charset === charset) : [];

  const submit = async () => {
    if (!nameOk || !name.trim()) {
      setErr('请填写合法的数据库名（字母/数字/下划线，以字母或下划线开头）');
      return;
    }
    setSubmitting(true);
    setErr(null);
    const spec: DbCreateSpec = { name: name.trim() };
    if (kind === 'mysql') {
      if (charset) spec.charset = charset;
      if (collation) spec.collation = collation;
    } else if (isOra) {
      if (tablespace) spec.tablespace = tablespace;
    } else {
      if (owner) spec.owner = owner;
      if (encoding) spec.encoding = encoding;
      if (lcCollate) spec.lcCollate = lcCollate;
      if (lcCtype) spec.lcCtype = lcCtype;
      if (template) spec.template = template;
      if (tablespace) spec.tablespace = tablespace;
      if (connLimit != null && Number.isFinite(connLimit)) spec.connectionLimit = connLimit;
    }
    try {
      await api.createDatabase(connId, spec);
      onCreated();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const isPg = kind === 'postgres';
  const isOra = kind === 'oracle';
  const fieldCls = 'w-full rounded-sm border border-border bg-background px-1.5 py-1 text-[length:calc(var(--pref-fs)*0.786)] text-foreground outline-none focus:border-primary';
  const labelCls = 'text-[length:calc(var(--pref-fs)*0.786)] text-muted-foreground';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onClose}>
      <div className="w-[420px] rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center gap-2 text-[length:calc(var(--pref-fs)*0.857)] font-semibold text-foreground">
          <DbIcon />
          新建数据库
          <span className="ml-1 rounded bg-secondary px-1.5 py-0.5 text-[length:calc(var(--pref-fs)*0.714)] font-normal text-muted-foreground">{isPg ? 'PostgreSQL' : isOra ? 'Oracle' : 'MySQL'}</span>
        </div>

        {loadingOpts && <div className="mb-3 text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">加载服务器选项…</div>}

        <div className="grid grid-cols-[88px_1fr] items-center gap-x-2 gap-y-2.5">
          <span className={labelCls}>数据库名</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void submit()}
            placeholder="db_name"
            className={fieldCls}
          />

          {isPg ? (
            <>
              <span className={labelCls}>属主</span>
              <select value={owner} onChange={(e) => setOwner(e.target.value)} className={fieldCls}>
                <option value="">（默认当前角色）</option>
                {(opts?.owners ?? []).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>编码</span>
              <select value={encoding} onChange={(e) => setEncoding(e.target.value)} className={fieldCls}>
                {(opts?.encodings ?? ['UTF8']).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>排序规则 (C)</span>
              <select value={lcCollate} onChange={(e) => setLcCollate(e.target.value)} className={fieldCls}>
                <option value="">（服务器默认）</option>
                {(opts?.pgCollations ?? []).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>字符类型 (C)</span>
              <select value={lcCtype} onChange={(e) => setLcCtype(e.target.value)} className={fieldCls}>
                <option value="">（服务器默认）</option>
                {(opts?.pgCollations ?? []).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>模板</span>
              <select value={template} onChange={(e) => setTemplate(e.target.value)} className={fieldCls}>
                {(opts?.templates ?? ['template1']).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>表空间</span>
              <select value={tablespace} onChange={(e) => setTablespace(e.target.value)} className={fieldCls}>
                <option value="">（默认 pg_default）</option>
                {(opts?.tablespaces ?? []).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>

              <span className={labelCls}>连接数上限</span>
              <input
                type="number"
                value={connLimit}
                min={-1}
                onChange={(e) => setConnLimit(Number(e.target.value))}
                className={fieldCls}
                title="-1 表示不限"
              />
            </>
          ) : isOra ? (
            <>
              <span className={labelCls}>表空间</span>
              <select value={tablespace} onChange={(e) => setTablespace(e.target.value)} className={fieldCls}>
                <option value="">（默认 USERS）</option>
                {(opts?.tablespaces ?? []).map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </>
          ) : (
            <>
              <span className={labelCls}>字符集</span>
              <select
                value={charset}
                onChange={(e) => {
                  setCharset(e.target.value);
                  setCollation('');
                }}
                className={fieldCls}
              >
                {(opts?.charsets ?? ['utf8mb4']).map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>

              <span className={labelCls}>排序规则</span>
              <select value={collation} onChange={(e) => setCollation(e.target.value)} className={fieldCls}>
                <option value="">（默认跟随字符集）</option>
                {collationsForCharset.map((c) => (
                  <option key={c.name} value={c.name}>{c.name}</option>
                ))}
              </select>
            </>
          )}
        </div>

        {!nameOk && name.trim() !== '' && (
          <div className="mt-2 text-[length:calc(var(--pref-fs)*0.714)] text-destructive">数据库名仅允许字母、数字、下划线，且以字母或下划线开头</div>
        )}
        {err && <div className="mt-2 text-[length:calc(var(--pref-fs)*0.714)] text-destructive">创建失败：{err}</div>}

        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onClose} className="h-7 rounded border border-border px-3 text-[length:calc(var(--pref-fs)*0.786)] text-muted-foreground">
            取消
          </button>
          <button
            disabled={!nameOk || submitting}
            onClick={() => void submit()}
            className="h-7 rounded bg-primary px-3 text-[length:calc(var(--pref-fs)*0.786)] text-white hover:opacity-90 disabled:opacity-40"
          >
            {submitting ? '创建中…' : '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 「新建序列」对话框（PG/Oracle）：名称 + 初始值/步长/最小/最大/缓存/循环 → CREATE SEQUENCE */
export function CreateSequenceDialog({
  connId,
  db,
  schema,
  dialect,
  onClose,
  onCreated,
}: {
  connId: string;
  db: string | undefined;
  schema: string;
  dialect: 'postgres' | 'oracle';
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [start, setStart] = useState('1');
  const [inc, setInc] = useState('1');
  const [minv, setMinv] = useState('1');
  const [maxv, setMaxv] = useState('9223372036854775807');
  const [cache, setCache] = useState('1');
  const [cycle, setCycle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nameOk = /^[a-zA-Z_][\w$]*$/.test(name.trim());
  const numOk = (v: string) => /^\d+$/.test(v.trim());
  const canSubmit = nameOk && [start, inc, minv, maxv, cache].every(numOk);

  const submit = async () => {
    if (!canSubmit || busy) return;
    setBusy(true);
    setErr(null);
    const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';
    const fq = q(schema) + '.' + q(name.trim());
    const sql =
      'CREATE SEQUENCE ' + fq + '\n' +
      '  START WITH ' + start.trim() + '\n' +
      '  INCREMENT BY ' + inc.trim() + '\n' +
      '  MINVALUE ' + minv.trim() + '\n' +
      '  MAXVALUE ' + maxv.trim() + '\n' +
      '  CACHE ' + cache.trim() + '\n' +
      '  ' + (cycle ? 'CYCLE' : 'NO CYCLE');
    try {
      await api.runSql(connId, sql, dialect === 'postgres' ? db : undefined);
      onCreated(name.trim());
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const inp =
    'h-7 w-full rounded border border-border bg-background px-2 text-[length:calc(var(--pref-fs)*0.786)] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60';
  const field = (label: string, value: string, setter: (v: string) => void) => (
    <>
      <span className="text-muted-foreground">{label}</span>
      <input value={value} onChange={(e) => setter(e.target.value)} className={inp} />
    </>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onClose}>
      <div className="w-[420px] rounded-lg border border-border bg-muted p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2">
          <span className="text-[length:calc(var(--pref-fs)*0.857)] font-semibold text-foreground">新建序列</span>
          <span className="text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">{dialect === 'postgres' ? schema + ' @ ' + (db ?? '') : schema}</span>
        </div>
        <div className="mb-3 text-[length:calc(var(--pref-fs)*0.714)] text-muted-foreground">生成 CREATE SEQUENCE 并在当前库执行</div>
        <div className="grid grid-cols-[110px_1fr] items-center gap-x-2 gap-y-2 text-[length:calc(var(--pref-fs)*0.786)]">
          <span className="text-muted-foreground">序列名</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && canSubmit && void submit()}
            placeholder="sequence_name"
            className={inp}
          />
          {field('初始值 START', start, setStart)}
          {field('步长 INCREMENT', inc, setInc)}
          {field('最小值 MIN', minv, setMinv)}
          {field('最大值 MAX', maxv, setMaxv)}
          {field('缓存 CACHE', cache, setCache)}
          <span className="text-muted-foreground">循环</span>
          <label className="flex items-center gap-1.5 text-foreground">
            <input type="checkbox" checked={cycle} onChange={(e) => setCycle(e.target.checked)} />
            达到 MAXVALUE 后回到初始值（CYCLE）
          </label>
        </div>
        {err && <div className="mt-2 break-all text-[length:calc(var(--pref-fs)*0.714)] text-destructive">{err}</div>}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onClose} className="rounded border border-border px-3 py-1 text-[length:calc(var(--pref-fs)*0.786)] text-muted-foreground">
            取消
          </button>
          <button
            onClick={() => void submit()}
            disabled={!canSubmit || busy}
            className="rounded bg-primary px-3 py-1 text-[length:calc(var(--pref-fs)*0.786)] text-white disabled:opacity-40 hover:bg-primary"
          >
            {busy ? '创建中…' : '创建'}
          </button>
        </div>
      </div>
    </div>
  );
}

