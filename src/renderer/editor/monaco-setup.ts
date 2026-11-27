import * as monaco from 'monaco-editor';
import { loader } from '@monaco-editor/react';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import type { ThemeName } from '@shared/types';
import { UI_THEMES } from '@renderer/theme/ui-themes';

/**
 * Monaco Editor（VSCode 同款编辑器）初始化。
 *
 * - `monaco-editor` 是 VSCode 编辑器的独立发行版，这里用 Vite `?worker` 显式挂 worker，
 *   否则 JSON/HTML/CSS/TS 的语言服务会在 Electron 里找不到 worker 而降级/报错。
 * - `@monaco-editor/react` 默认走 CDN 加载，桌面离线场景必须 `loader.config({ monaco })`
 *   改为使用本地打包实例。
 * - 主题以 VSCode `vs-dark` / `vs` 为底（继承 Dark+ / Light+ 的 token 配色），
 *   再覆盖编辑器底色与 YAML 等 token 为应用调色板，保证「VSCode 手感 + 主题一致」。
 * - Monaco 自带 YAML 基础语言；若当前版本没有，则注册一个轻量 Monarch 兜底。
 */

let initialized = false;

/** 去掉颜色前的 #，Monaco 主题只认 6 位十六进制 */
const hex = (c: string) => c.replace(/^#/, '');

export function setupMonaco(): typeof monaco {
  if (initialized) return monaco;
  initialized = true;

  // 1) worker：Electron 本地加载，绝不能走 CDN
  (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string): Worker {
      // 只挂编辑器与 JSON 两个 worker：Nacos 配置是 YAML/JSON/XML/Properties/TOML，
      // 不需要 TS/CSS/HTML 语言服务；少打 3 个十 MB 级 worker 避免构建期 esbuild 进程被挤爆。
      if (label === 'json') return new jsonWorker();
      return new editorWorker();
    },
  };

  // 2) 关掉 @monaco-editor/react 的 CDN loader
  loader.config({ monaco });

  // 3) 语言兜底 + 主题
  registerYamlFallback(monaco);
  defineThemes(monaco);

  return monaco;
}

/** Nacos 配置类型 → Monaco language id（type 为空时按 dataId 后缀兜底推断） */
export function monacoLanguageOf(type: string, dataId: string): string {
  let t = (type || '').toLowerCase();
  if (!t) {
    const lower = dataId.toLowerCase();
    if (lower.endsWith('.json') || lower.endsWith('.js')) t = 'json';
    else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) t = 'yaml';
    else if (lower.endsWith('.xml')) t = 'xml';
    else if (lower.endsWith('.html') || lower.endsWith('.htm')) t = 'html';
    else if (/\.(properties|conf|cfg|ini|toml)$/.test(lower)) t = 'properties';
  }
  if (t === 'yaml' || t === 'yml') return 'yaml';
  if (t === 'json' || t === 'js') return 'json';
  if (t === 'xml') return 'xml';
  if (t === 'html' || t === 'htm') return 'html';
  if (t === 'properties' || t === 'conf' || t === 'cfg' || t === 'ini' || t === 'toml') return 'ini';
  return 'plaintext';
}

/** 应用主题 → Monaco 主题 id */
export function monacoThemeOf(theme: ThemeName): string {
  return theme === 'light' ? 'dataroost-light' : 'dataroost-dark';
}

/** Monaco 自带 yaml 基础语言时跳过；否则注册 Monarch tokenizer 兜底 */
function registerYamlFallback(m: typeof monaco) {
  if (m.languages.getLanguages().some((l: { id: string }) => l.id === 'yaml')) return;

  m.languages.register({ id: 'yaml', extensions: ['.yaml', '.yml'], aliases: ['YAML', 'yaml'] });
  m.languages.setLanguageConfiguration('yaml', {
    comments: { lineComment: '#' },
    brackets: [
      ['{', '}'],
      ['[', ']'],
    ],
    autoClosingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
    ],
    surroundingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
    ],
  });

  m.languages.setMonarchTokensProvider('yaml', {
    defaultToken: '',
    tokenPostfix: '.yaml',
    ignoreCase: false,
    tokenizer: {
      root: [
        [/#.*$/, 'comment'],
        [/^\s*---\s*$|^\s*\.\.\.\s*$/, 'keyword'],
        [/^([ \t]*)([\w.\-\/]+)(?=[ \t]*:)/, ['white', 'type']],
        [/\b(true|false|null|yes|no|on|off)\b/i, 'keyword'],
        [/-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, 'number'],
        [/"(?:[^"\\]|\\.)*"/, 'string'],
        [/'[^']*'/, 'string'],
        [/&[\w-]+|\*[\w-]+|![\w-]+/, 'type.identifier'],
        [/[|>][+-]?\d*/, 'string'],
        [/[ \t]+/, 'white'],
        [/[:\-{}\[\],]/, 'delimiter'],
        [/[^\s:#{}\[\],]+/, ''],
      ],
    },
  });
}

/** 定义深色 / 浅色两套 Monaco 主题（VSCode 底色 + 应用调色板） */
function defineThemes(m: typeof monaco) {
  const dark = UI_THEMES.darcula;
  const light = UI_THEMES.light;

  m.editor.defineTheme('dataroost-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: hex(dark.dim2), fontStyle: 'italic' },
      { token: 'type', foreground: hex(dark.blue) },
      { token: 'keyword', foreground: hex(dark.blue) },
      { token: 'string', foreground: hex(dark.str) },
      { token: 'number', foreground: hex(dark.num) },
      { token: 'type.identifier', foreground: hex(dark.purple) },
      { token: 'delimiter', foreground: hex(dark.fg) },
    ],
    colors: {
      'editor.background': dark.panel,
      'editor.foreground': dark.fg,
      'editorLineNumber.foreground': dark.dim2,
      'editorLineNumber.activeForeground': dark.fg2,
      'editor.lineHighlightBackground': `#${hex(dark.fg)}0d`,
      'editor.lineHighlightBorder': '#00000000',
      'editorCursor.foreground': dark.accent2,
      'editor.selectionBackground': dark.sel,
      'editor.inactiveSelectionBackground': `#${hex(dark.sel)}80`,
      'editorIndentGuide.background1': dark.line2,
      'editorIndentGuide.activeBackground1': dark.accent2,
      'editorWhitespace.foreground': dark.line2,
      'editorGutter.background': dark.panel,
      'editorWidget.background': dark.panel2,
      'editorWidget.border': dark.line2,
      'editorSuggestWidget.background': dark.panel2,
      'editorSuggestWidget.selectedBackground': dark.sel,
      'input.background': dark.panel2,
      'input.foreground': dark.fg,
      'scrollbarSlider.background': `#${hex(dark.dim2)}55`,
      'scrollbarSlider.hoverBackground': `#${hex(dark.dim2)}88`,
      'scrollbarSlider.activeBackground': `#${hex(dark.accent2)}99`,
      'minimap.background': dark.panel,
    },
  });

  m.editor.defineTheme('dataroost-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: hex(light.dim2), fontStyle: 'italic' },
      { token: 'type', foreground: hex(light.blue) },
      { token: 'keyword', foreground: hex(light.blue) },
      { token: 'string', foreground: hex(light.str) },
      { token: 'number', foreground: hex(light.num) },
      { token: 'type.identifier', foreground: hex(light.purple) },
      { token: 'delimiter', foreground: hex(light.fg) },
    ],
    colors: {
      'editor.background': light.panel,
      'editor.foreground': light.fg,
      'editorLineNumber.foreground': light.dim2,
      'editorLineNumber.activeForeground': light.fg2,
      'editor.lineHighlightBackground': `#${hex(light.accent)}12`,
      'editor.lineHighlightBorder': '#00000000',
      'editorCursor.foreground': light.accent2,
      'editor.selectionBackground': light.sel,
      'editor.inactiveSelectionBackground': `#${hex(light.sel)}80`,
      'editorIndentGuide.background1': light.line2,
      'editorIndentGuide.activeBackground1': light.accent2,
      'editorWhitespace.foreground': light.line2,
      'editorGutter.background': light.panel,
      'editorWidget.background': light.panel2,
      'editorWidget.border': light.line2,
      'editorSuggestWidget.background': light.panel2,
      'editorSuggestWidget.selectedBackground': light.sel,
      'input.background': light.panel2,
      'input.foreground': light.fg,
      'scrollbarSlider.background': `#${hex(light.dim2)}55`,
      'scrollbarSlider.hoverBackground': `#${hex(light.dim2)}88`,
      'scrollbarSlider.activeBackground': `#${hex(light.accent2)}99`,
      'minimap.background': light.panel,
    },
  });
}
