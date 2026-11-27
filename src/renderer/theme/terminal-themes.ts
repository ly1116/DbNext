import type { ThemeName } from '@shared/types';
import type { ITheme } from 'xterm';

/**
 * 终端配色方案（设置 → 系统 → 外观 → 配色方案）。
 *
 * 仅两套：深色（Darcula，与应用整体风格一致）+ 浅色（白，VS Code Light 风格），
 * 与 UI 配色方案共用同一个 prefs.theme，切换即整体换肤。
 *
 * @since 0.1.0
 */
export function terminalTheme(name: ThemeName): ITheme {
  return THEMES[name] ?? THEMES.darcula;
}

const DARCULA_TERM: ITheme = {
  background: '#1e1e1e',
  foreground: '#d4d4d4',
  cursor: '#aeafad',
  cursorAccent: '#1e1e1e',
  selection: '#214283',
  black: '#000000',
  red: '#ff6b68',
  // 绿/黄/蓝较原 Darcula 提亮一档：截图里 UOS 的欢迎信息与系统状态色更鲜明，
  // 配合 minimumContrastRatio=1.0 保留原始 ANSI 色层次（灰提示 / 绿标题 / 黄数值可辨）。
  green: '#5fdb73',
  yellow: '#e5c558',
  blue: '#61afef',
  magenta: '#c678dd',
  cyan: '#56b6c2',
  white: '#d4d4d4',
  brightBlack: '#6b6b6b',
  brightRed: '#ff8785',
  brightGreen: '#8ce99a',
  brightYellow: '#f2d77e',
  brightBlue: '#8cc8ff',
  brightMagenta: '#d9a6ea',
  brightCyan: '#85dfe8',
  brightWhite: '#ffffff',
};

/**
 * 浅色终端配色：白底上要让 ANSI 色真正「出彩」。
 * 关键点：
 * - 普通色用高饱和、中等明度（绿/黄在白底上够醒目）；
 * - bright 变体比普通色更深更浓 —— 大量程序用 ESC[1;3Xm（粗体亮色）输出重点信息
 *   （如 UOS motd 的绿色栏目标题 / 黄色数值），若 bright 比普通色更浅就会糊在白底上看不见。
 */
const LIGHT_TERM: ITheme = {
  background: '#ffffff',
  foreground: '#24292f',
  cursor: '#24292f',
  cursorAccent: '#ffffff',
  selection: '#b6d7ff',
  black: '#1a1a1a',
  red: '#d1242f',
  green: '#1a7f37',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#57606a',
  // bright 系列比普通色更深/更饱和，保证 ESC[1;3Xm 的粗体亮色在白底上醒目
  brightBlack: '#6e7781',
  brightRed: '#cf222e',
  brightGreen: '#116329',
  brightYellow: '#7d4e00',
  brightBlue: '#0550ae',
  brightMagenta: '#6639ba',
  brightCyan: '#0f666d',
  brightWhite: '#24292f',
};

const THEMES: Record<ThemeName, ITheme> = {
  darcula: DARCULA_TERM,
  light: LIGHT_TERM,
  /** 玻璃态沿用 Darcula 深色终端：玻璃面板本身透明，终端保持深色底以保证可读 */
  glass: { ...DARCULA_TERM },
};
