import { useEffect, useState } from 'react';
import { api } from '@renderer/api';
import type { ConnectionSummary, ConnectionKind } from '@shared/types';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@renderer/components/ui/hover-card';

/**
 * 连接节点悬停信息卡片。
 *
 * 静态字段（名称 / URL / 主机 / 端口 / 用户 / 类型）直接来自 ConnectionSummary；
 * 服务端版本与可见数据库数在首次悬停时异步拉取，失败则省略该行，不打断展示。
 *
 * @since 0.2.3
 */

/** 连接类型展示名（kind=postgres 涵盖 PG / openGauss / Vastbase） */
const KIND_LABEL: Record<ConnectionKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  oracle: 'Oracle',
  redis: 'Redis',
  ssh: 'SSH 主机',
  bastion: '堡垒机',
  nacos: 'Nacos',
};

/** URL scheme（对齐常见数据库客户端展示习惯） */
const KIND_SCHEME: Record<ConnectionKind, string> = {
  postgres: 'postgresql',
  mysql: 'mysql',
  oracle: 'oracle',
  redis: 'redis',
  ssh: 'ssh',
  bastion: 'ssh',
  nacos: 'http',
};

/** 版本查询 SQL（按方言） */
const VERSION_SQL: Partial<Record<ConnectionKind, string>> = {
  postgres: 'SELECT version() AS v',
  mysql: 'SELECT VERSION() AS v',
  oracle: 'SELECT banner AS v FROM v$version WHERE ROWNUM = 1',
};

/** 信息行 */
function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start gap-2 text-[11px] leading-relaxed">
      <span className="w-16 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-all text-foreground">{value}</span>
    </div>
  );
}

export function ConnectionInfoCard({
  conn,
  children,
}: {
  conn: ConnectionSummary;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [dbCount, setDbCount] = useState<{ shown: number; total: number } | null>(null);
  const [loaded, setLoaded] = useState(false);

  /** 首次悬停时异步拉取版本与可见库数；仅已连接的数据库类连接可用 */
  useEffect(() => {
    if (!open || loaded) return;
    setLoaded(true);
    const isDb = conn.kind === 'postgres' || conn.kind === 'mysql' || conn.kind === 'oracle';
    if (!isDb || conn.status !== 'connected') return;
    const sql = VERSION_SQL[conn.kind];
    if (sql) {
      void api.runSql(conn.id, sql, conn.database).then((r) => {
        const v = r.rows[0]?.v;
        if (v != null) setVersion(String(v).split(' on ')[0].trim());
      }).catch(() => undefined);
    }
    void api.listDatabases(conn.id).then((dbs) => {
      setDbCount({ shown: Math.min(dbs.length, 6), total: dbs.length });
    }).catch(() => undefined);
  }, [open, loaded, conn]);

  const scheme = KIND_SCHEME[conn.kind] ?? conn.kind;
  const url = `${scheme}://${conn.username ? `${conn.username}@` : ''}${conn.host}:${conn.port}${conn.database ? `/${conn.database}` : ''}`;

  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={400} closeDelay={100}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side="right" align="start">
        <div className="flex flex-col gap-1">
          <InfoRow label="名称" value={conn.name} />
          <InfoRow label="URL" value={url} />
          <InfoRow label="主机" value={conn.host} />
          <InfoRow label="Port" value={String(conn.port)} />
          <InfoRow label="用户名" value={conn.username || '—'} />
          <InfoRow label="类型" value={KIND_LABEL[conn.kind] ?? conn.kind} />
          {version && <InfoRow label="服务端版本" value={version} />}
          {dbCount && (
            <div className="flex items-start gap-2 text-[11px] leading-relaxed">
              <span className="w-16 shrink-0 text-muted-foreground">可见数据库</span>
              <span className="flex flex-wrap items-center gap-1">
                {dbCount.total === 0
                  ? '无'
                  : `${dbCount.shown}/${dbCount.total}`}
              </span>
            </div>
          )}
          {conn.remark && <InfoRow label="备注" value={conn.remark} />}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
