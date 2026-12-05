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
  registerNginxFallback(monaco);
  registerPlsql(monaco);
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

/**
 * 文件路径 → Monaco language id（SSH 远端文件编辑器用）。
 *
 * 覆盖常见运维/开发文件；无扩展名的特殊文件（Dockerfile/Makefile/.bashrc 等）单独识别。
 * Monaco 自带 html/css/typescript/json/yaml/xml/sql/markdown 等语言；nginx/shell/properties
 * 等用内置 Monarch 或 plaintext 兜底，保证任何 SSH 能打开的文件都能获得尽量好的高亮。
 */
export function monacoLanguageOfPath(filePath: string): string {
  const name = filePath.split('/').filter(Boolean).pop() ?? filePath;
  const lower = name.toLowerCase();
  // 特殊文件名（无扩展名或约定名）
  if (/^dockerfile(\.|$)/.test(lower)) return 'dockerfile';
  if (/^(makefile|gnu makefile|cmakelists\.txt)$/.test(lower)) return 'makefile';
  if (/^\.?(bash_?profile|bashrc|zshrc|profile|bash_logout)$/.test(lower)) return 'shell';
  if (lower === 'hosts' || lower === 'fstab') return 'plaintext';
  const ext = lower.includes('.') ? lower.split('.').pop() ?? '' : '';
  switch (ext) {
    case 'conf':
    case 'cfg':
    case 'ini':
      // nginx.conf / *.conf：nginx 专属高亮；其余按 ini
      return lower.includes('nginx') ? 'nginx' : 'ini';
    case 'properties': return 'ini';
    case 'sh':
    case 'bash':
    case 'zsh': return 'shell';
    case 'json':
    case 'jsonc': return 'json';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs': return 'javascript';
    case 'ts':
    case 'tsx': return 'typescript';
    case 'html':
    case 'htm':
    case 'vue': return 'html';
    case 'css':
    case 'scss':
    case 'less': return 'css';
    case 'xml':
    case 'svg':
    case 'pom': return 'xml';
    case 'yml':
    case 'yaml': return 'yaml';
    case 'sql': return 'sql';
    case 'md':
    case 'markdown': return 'markdown';
    case 'py': return 'python';
    case 'java': return 'java';
    case 'go': return 'go';
    case 'rs': return 'rust';
    case 'c':
    case 'h': return 'c';
    case 'cpp':
    case 'cc':
    case 'hpp': return 'cpp';
    case 'php': return 'php';
    case 'rb': return 'ruby';
    case 'toml': return 'ini';
    case 'log':
    case 'txt': return 'plaintext';
    default: return 'plaintext';
  }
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

/** Monaco 默认不带 nginx/shell/dockerfile/makefile 语言：注册轻量 Monarch 兜底 */
function registerNginxFallback(m: typeof monaco) {
  const langs = m.languages.getLanguages().map((l: { id: string }) => l.id);
  // nginx 配置：截图里 nginx.conf 是高亮重点，自注册精简 tokenizer
  if (!langs.includes('nginx')) {
    m.languages.register({ id: 'nginx', extensions: ['.conf'], aliases: ['Nginx', 'nginx'] });
    m.languages.setLanguageConfiguration('nginx', {
      comments: { lineComment: '#' },
      brackets: [['{', '}'], ['[', ']']],
      autoClosingPairs: [
        { open: '{', close: '}' }, { open: '[', close: ']' },
        { open: '"', close: '"' }, { open: "'", close: "'" },
      ],
    });
    m.languages.setMonarchTokensProvider('nginx', {
      defaultToken: '',
      tokenPostfix: '.nginx',
      ignoreCase: true,
      tokenizer: {
        root: [
          [/#.*$/, 'comment'],
          [/^\s*(server|location|events|http|upstream|map|if|limit_except)\b/, 'keyword'],
          [/^\s*([a-zA-Z_][\w-]*)(?=\s)/, 'type'],
          [/\b(on|off|auto|default|none|all|any)\b/, 'constant'],
          [/\$\{?[\w]+\}?/, 'variable'],
          [/\b\d+(?:[kKmMgG])?\b/, 'number'],
          [/"(?:[^"\\]|\\.)*"/, 'string'],
          [/'[^']*'/, 'string'],
          [/[{};]/, 'delimiter'],
        ],
      },
    });
  }
  // shell：Monaco 不自带，轻量兜底
  if (!langs.includes('shell')) {
    m.languages.register({ id: 'shell', extensions: ['.sh', '.bash'], aliases: ['Shell', 'bash'] });
    m.languages.setLanguageConfiguration('shell', {
      comments: { lineComment: '#' },
      brackets: [['{', '}'], ['[', ']'], ['(', ')']],
      autoClosingPairs: [
        { open: '{', close: '}' }, { open: '[', close: ']' },
        { open: '(', close: ')' }, { open: '"', close: '"' }, { open: "'", close: "'" },
      ],
    });
    m.languages.setMonarchTokensProvider('shell', {
      defaultToken: '',
      tokenizer: {
        root: [
          [/#.*$/, 'comment'],
          [/^\s*(if|then|else|elif|fi|for|while|do|done|case|esac|function|export|local|return)\b/, 'keyword'],
          [/\$\{?[\w]+\}?|\$[0-9@*#?]/, 'variable'],
          [/--?[a-zA-Z][\w-]*/, 'attribute.name'],
          [/"(?:[^"\\]|\\.)*"/, 'string'],
          [/'[^']*'/, 'string'],
          [/\b\d+\b/, 'number'],
          [/[{}();|&]/, 'delimiter'],
        ],
      },
    });
  }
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

/** PL/SQL 关键字 / 类型（Oracle 存储过程编辑器专用；Monaco 不自带该语言） */
const PLSQL_KW = `BEGIN END IF THEN ELSE ELSIF END IF LOOP END LOOP WHILE FOR FORALL RETURN EXIT CONTINUE GOTO CASE WHEN DECLARE EXCEPTION RAISE SQLCODE SQLERRM IS NULL TRUE FALSE NOT AND OR IN LIKE BETWEEN EXISTS ALL ANY SOME SELECT FROM WHERE INSERT UPDATE DELETE MERGE INTO VALUES SET TABLE CREATE ALTER DROP PROCEDURE FUNCTION PACKAGE BODY TRIGGER TYPE VIEW REPLACE OUT INOUT EXECUTE IMMEDIATE RETURNING BULK COLLECT PIPE ROW PUSH NOAUTH EDITIONABLE NONEDITIONABLE AUTHID DETERMINISTIC PIPELINED RESULT_CACHE PARALLEL_ENABLE EXCEPTION_INIT AGGREGATE UNNEST CAST TREAT REF INDEX SEQUENCE COMMIT ROLLBACK SAVEPOINT OPEN CLOSE FETCH CURSOR PRAGMA CURRENT_USER SESSION_USER SYS_CONTEXT DUAL CONNECT STARTUP MINUS UNION GROUP ORDER HAVING DISTINCT ROWNUM LEVEL`.split(/\s+/).filter(Boolean);
const PLSQL_TYPES = `NUMBER VARCHAR2 NVARCHAR2 CHAR NCHAR VARCHAR CLOB NCLOB LONG RAW BLOB BFILE DATE TIMESTAMP INTERVAL PLS_INTEGER NATURAL NATURALN POSITIVE POSITIVEN SIGNTYPE SIMPLE_INTEGER BINARY_FLOAT BINARY_DOUBLE BOOLEAN ROWID UROWID XMLTYPE SYS_REFCURSOR VARRAY RECORD OBJECT`.split(/\s+/).filter(Boolean);

/** 注册 PL/SQL Monarch tokenizer（关键字/类型/字符串/绑定变量 :name/数字/注释） */
function registerPlsql(m: typeof monaco) {
  if (m.languages.getLanguages().some((l: { id: string }) => l.id === 'plsql')) return;
  m.languages.register({ id: 'plsql', extensions: ['.pls', '.pks'], aliases: ['PL/SQL', 'PLSQL', 'plsql'] });
  m.languages.setLanguageConfiguration('plsql', {
    comments: { lineComment: '--', blockComment: ['/*', '*/'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: "'", close: "'" }, { open: '"', close: '"' },
    ],
    surroundingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: "'", close: "'" }, { open: '"', close: '"' },
    ],
  });
  m.languages.setMonarchTokensProvider('plsql', {
    defaultToken: '',
    ignoreCase: true,
    keywords: PLSQL_KW,
    types: PLSQL_TYPES,
    tokenizer: {
      root: [
        [/--.*$/, 'comment'],
        [/\/\*/, 'comment', '@comment'],
        [/'(?:[^']|'')*'/, 'string'],
        [/q'\[[\s\S]*?\]'/, 'string'],
        [/"(?:[^"]|"")*"/, 'identifier.quote'],
        [/:[a-zA-Z_][\w$#]*/, 'variable'],
        [/[a-zA-Z_#][\w$#]*/, { cases: { '@keywords': 'keyword', '@types': 'type', '@default': 'identifier' } }],
        [/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number'],
        [/[;,.]/, 'delimiter'],
        [/[()[\]{}]/, '@brackets'],
        [/[+\-*/<>=!|&%^~:]/, 'operator'],
      ],
      comment: [
        [/[^/*]+/, 'comment'],
        [/\*\//, 'comment', '@pop'],
        [/[/*]/, 'comment'],
      ],
    },
  });
}

/**
 * P2 编辑器体验增强：各编辑器在 monaco.editor.create 的配置里 `...EDITOR_EXTRAS` 展开即可。
 *
 * - 多光标：Alt+Click 加光标、Ctrl/Cmd+D 选中下一个匹配（VSCode 同款，Monaco 原生支持）
 * - 括号配对高亮 / 自动闭合：代码、SQL、配置都受用
 * - 选中相同词高亮 + 缩进参考线：长文本可读性
 * - 平滑滚动 + 光标平滑：观感
 */
export const EDITOR_EXTRAS = {
  autoClosingBrackets: 'languageDefined' as const,
  autoClosingQuotes: 'languageDefined' as const,
  matchBrackets: 'always' as const,
  bracketPairColorization: { enabled: true },
  guides: { indentation: true, bracketPairs: false },
  occurrencesHighlight: 'singleFile' as const,
  selectionHighlight: true,
  cursorSmoothCaretAnimation: 'on' as const,
  roundedSelection: true,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
};
