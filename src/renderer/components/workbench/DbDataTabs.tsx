import type { ReactNode } from 'react';
import { useAppStore, type DbTab } from '@renderer/store/appStore';
import { TableTab } from './dbdata/tableTab';
import { ObjListTab } from './dbdata/objListTab';
import { QueryTab } from './dbdata/queryTab';
import { DefTab, SequenceTab } from './dbdata/defTab';
import { UsersTab } from './dbdata/usersTab';

/**
 * 数据视图路由：按当前激活标签的 type 分发到对应标签页组件。
 * 各标签页的实现已拆分到 ./dbdata/ 下，本文件只做编排，保持单一职责。
 *
 * Redis / Nacos 三类页面属于 screens 层，为避免 components 反向依赖 screens 形成层间闭环，
 * 由 WorkbenchScreen 通过 render* 回调注入（控制反转）。
 *
 * 【常驻挂载】库表/查询/对象列表/Nacos 等标签全部挂载、切换仅改可见性 —— 否则切换 tab 会卸载组件，
 * 丢失筛选条件/排序/搜索/分页等本地状态（用户反馈「切换 tab 后条件丢失」「Nacos 搜索清空重加载」）。
 * Redis 例外：挂载会建立真实订阅/连接，常驻会泄漏，仍按需渲染。
 * Nacos 已核实无持续订阅（仅 window 监听 + debounce 定时器，均有 cleanup），可安全常驻。
 */
export function DbDataTabs({
  renderRedis,
  renderNacos,
  renderNacosAccess,
}: {
  renderRedis: (props: { connId: string; dbIndex: number | undefined; reloadKey: string }) => ReactNode;
  renderNacos: (props: { connId: string; namespace: string | undefined; reloadKey: string }) => ReactNode;
  renderNacosAccess: (props: { connId: string; reloadKey: string }) => ReactNode;
}) {
  const activeDbTab = useAppStore((s) => s.activeDbTab);
  const dbTabs = useAppStore((s) => s.dbTabs);
  const dbTabTick = useAppStore((s) => s.dbTabTick);

  /** 常驻 tab 的内容渲染（不含 Redis） */
  const renderPersistent = (t: DbTab): ReactNode => {
    // key 绑定右键刷新计数：自增时强制重挂载重新加载数据
    const reloadKey = `${t.id}:${dbTabTick[t.id] ?? 0}`;
    switch (t.type) {
      case 'table': return <TableTab key={reloadKey} connId={t.connId} db={t.db} pgDb={t.pgDb} table={t.table} objectKind={t.objectKind} />;
      case 'objlist': return <ObjListTab key={reloadKey} tab={t} />;
      case 'def': return <DefTab key={reloadKey} connId={t.connId} kind={t.kind} pgDb={t.pgDb} schema={t.schema} name={t.name} />;
      case 'sequence': return <SequenceTab key={reloadKey} connId={t.connId} pgDb={t.pgDb} schema={t.schema} name={t.name} />;
      case 'users': return <UsersTab key={reloadKey} connId={t.connId} />;
      case 'query': return <QueryTab key={t.id} connId={t.connId} tabId={t.id} initialSql={t.sql} initialDb={t.pgDb ?? t.db} />;
      case 'nacos': return t.access
        ? renderNacosAccess({ connId: t.connId, reloadKey: `${t.id}-${reloadKey}` })
        : renderNacos({ connId: t.connId, namespace: t.namespace, reloadKey: `${t.id}-${reloadKey}` });
      default: return null;
    }
  };

  const persistentTabs = dbTabs.filter((t) => t.type !== 'redis');
  const active = dbTabs.find((t) => t.id === activeDbTab) ?? null;
  const activeReloadKey = active ? `${active.id}:${dbTabTick[active.id] ?? 0}` : 'none';

  return (
    <>
      {/* 常驻挂载：所有库表/查询 tab 始终在 DOM 中，仅隐藏非激活项 */}
      {persistentTabs.map((t) => (
        <div key={t.id} className={t.id === activeDbTab ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          {renderPersistent(t)}
        </div>
      ))}
      {/* Redis：按需渲染（挂载有真实连接/订阅副作用，常驻会泄漏） */}
      {active?.type === 'redis' && renderRedis({ connId: active.connId, dbIndex: active.dbIndex, reloadKey: activeReloadKey })}
    </>
  );
}
