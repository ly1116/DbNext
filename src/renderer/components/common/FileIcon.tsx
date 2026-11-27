import React from 'react';
import { Icon, IconBox } from './icons';
import { fileIconKind, iconColorClass } from '@renderer/utils/file-icons';

/**
 * 共享文件 / 文件夹图标（按类型区分形态与配色，对标 VSCode 资源管理器 / WinSCP）。
 *
 * 之前各面板各自内联 emoji 或重复实现，风格不一；统一抽到此处，
 * 侧栏树 SftpTree 与全屏文件管理器 SftpFullscreenScreen 共用。
 *
 * 极简留白方向（E）：目录用统一的细描边蓝文件夹（outline folder / folderOpen），
 * 不再使用偏旧的黄色实心文件夹；其余类型沿用细描边彩色图标，克制而不喧宾夺主。
 *
 * @since 0.2.0
 */
export function FileIcon({
  name,
  isDir,
  open,
  className,
}: {
  /** 文件名（含扩展名），用于判定类型 */
  name: string;
  /** 是否为目录 */
  isDir: boolean;
  /** 目录展开态（决定文件夹开/合图标） */
  open?: boolean;
  /** 额外 class（如尺寸 h-4 w-4）；省略则取默认 h-3.5 w-3.5 + 类型配色 */
  className?: string;
}) {
  const kind = fileIconKind(name, isDir, open);
  const cls = `h-3.5 w-3.5 shrink-0 ${className ?? iconColorClass(kind)}`;
  const S = ({ children }: { children: React.ReactNode }) => (
    <IconBox className={cls} viewBox="0 0 24 24" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </IconBox>
  );
  switch (kind) {
    // 目录：闭合 = 细描边文件夹，展开 = 打开的文件夹（统一蓝色，现代风）
    case 'dir':
      return <Icon name="folder" className={cls} strokeWidth={1.7} />;
    case 'dir-open':
      return <Icon name="folderOpen" className={cls} strokeWidth={1.7} />;
    // 代码：尖括号
    case 'code':
      return (
        <S>
          <path d="m9 8-5 4 5 4M15 8l5 4-5 4" />
        </S>
      );
    // 脚本：终端符 + 光标
    case 'script':
      return (
        <S>
          <path d="m5 7 4 4-4 4M12 16h7" />
        </S>
      );
    // 配置：滑杆
    case 'config':
      return (
        <S>
          <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
          <circle cx="15" cy="7" r="2" />
          <circle cx="9" cy="17" r="2" />
        </S>
      );
    // 数据：表格
    case 'data':
      return (
        <S>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M3 10h18M9 10v9" />
        </S>
      );
    // 查询：数据库
    case 'query':
      return (
        <S>
          <ellipse cx="12" cy="6" rx="7" ry="3" />
          <path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
        </S>
      );
    // 标记：尖括号 + 斜杠
    case 'markup':
      return (
        <S>
          <path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4M13.5 5l-3 14" />
        </S>
      );
    // 压缩包：拉链
    case 'archive':
      return (
        <S>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M12 4v3M12 10v2M12 15v2" />
        </S>
      );
    // 日志：横线文本
    case 'log':
      return (
        <S>
          <path d="M5 6h14M5 10h14M5 14h9M5 18h6" />
        </S>
      );
    // 图片：山峦
    case 'image':
      return (
        <S>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <circle cx="9" cy="10" r="1.6" />
          <path d="m4 18 5-5 4 4 3-2 4 3" />
        </S>
      );
    // 证书：绶带
    case 'cert':
      return (
        <S>
          <circle cx="12" cy="10" r="5" />
          <path d="m8.5 14-1.5 7 5-2.5 5 2.5-1.5-7" />
        </S>
      );
    // 锁/密钥
    case 'lock':
      return (
        <S>
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </S>
      );
    // 二进制：方块
    case 'binary':
      return (
        <S>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M9 9h2v2H9zM13 9h2v2h-2zM9 13h2v2H9zM13 13h2v2h-2z" fill="currentColor" />
        </S>
      );
    default:
      // 普通文件：文档
      return (
        <S>
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
        </S>
      );
  }
}
