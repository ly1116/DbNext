import { Icon } from '@renderer/components/common/icons';

/** 工具栏按钮统一样式（Nacos 配置页顶部操作区） */
const TB = 'flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-2xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground';

/**
 * Nacos 配置页顶部工具栏：地址栏 + 登录用户 + 功能按钮组。
 * 纯展示组件，所有操作通过回调传入，不持有任何状态。
 */
export function NacosToolbar({
  address,
  username,
  checkedCount,
  leftCollapsed,
  onOpenConsole,
  onToggleLeft,
  onFullTextSearch,
  onGlobalReplace,
  onBatchExport,
  onBatchImport,
  onSync,
  onBatchDelete,
}: {
  address: string;
  username?: string;
  checkedCount: number;
  leftCollapsed: boolean;
  onOpenConsole: () => void;
  onToggleLeft: () => void;
  onFullTextSearch: () => void;
  onGlobalReplace: () => void;
  onBatchExport: () => void;
  onBatchImport: () => void;
  onSync: () => void;
  onBatchDelete: () => void;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
      <Icon name="cloud" className="h-4 w-4 shrink-0 text-primary" />
      <span className="shrink-0 font-mono text-xs text-foreground" title="Nacos 服务地址">
        {address || '—'}
      </span>
      <div className="h-4 w-px shrink-0 bg-border" />
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title="登录用户">
        <Icon name="user" className="h-3.5 w-3.5" />
        {username || '—'}
      </span>

      <div className="ml-auto flex items-center gap-1.5">
        <button className={TB} title="在系统默认浏览器中打开 Nacos 控制台" onClick={onOpenConsole}>
          <Icon name="externalLink" className="h-3.5 w-3.5" />
          打开控制台
        </button>
        <button className={TB} title="展开 / 收起左侧配置列表" onClick={onToggleLeft}>
          <Icon name="moveH" className="h-3.5 w-3.5" />
          {leftCollapsed ? '展开工作台' : '收起工作台'}
        </button>
        <button className={TB} title="在当前命名空间所有配置的正文中搜索关键词" onClick={onFullTextSearch}>
          <Icon name="search-2" className="h-3.5 w-3.5" />
          全文搜索
        </button>
        <button className={TB} title="在当前命名空间所有配置的正文中批量替换文本" onClick={onGlobalReplace}>
          <Icon name="redirect" className="h-3.5 w-3.5" />
          全局替换
        </button>
        <button className={TB} title="导出勾选的配置（未勾选则导出当前页全部）" onClick={onBatchExport}>
          <Icon name="arrowDown" className="h-3.5 w-3.5" />
          批量导出
        </button>
        <button className={TB} title="从本地 JSON 清单文件批量导入配置" onClick={onBatchImport}>
          <Icon name="arrowUp" className="h-3.5 w-3.5" />
          批量导入
        </button>
        <button className={TB} title="同步配置到其他集群 / 命名空间（单向复制，按冲突策略处理目标）" onClick={onSync}>
          <Icon name="sync" className="h-3.5 w-3.5" />
          配置同步
        </button>
        {checkedCount > 0 && (
          <button
            className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-destructive/50 bg-background px-2.5 text-2xs text-destructive transition-colors hover:border-destructive hover:bg-destructive/10"
            title="删除勾选的配置"
            onClick={onBatchDelete}
          >
            <Icon name="trash" className="h-3.5 w-3.5" />
            删除配置
          </button>
        )}
      </div>
    </div>
  );
}
