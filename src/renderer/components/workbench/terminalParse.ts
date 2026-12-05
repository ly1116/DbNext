import type { Terminal } from 'xterm';

/**
 * 终端纯解析工具（从 TerminalPane 抽出）。
 * 全部为无副作用函数：ANSI/OSC 解析、路径规范化、提示符/cwd 推断、Markdown→ANSI 渲染、@ai 指令提取。
 *
 * @since 0.2.2
 */

/** 从远端数据流中解析 OSC 7 序列（file://host/path），返回 path；无则返回 null */
export function parseOsc7(data: string): string | null {
  const re = /\x1b\]7;file:\/\/[^/]*(\/[^\x07\x1b\\]*)/g;
  let m: RegExpExecArray | null;
  let last: string | null = null;
  while ((m = re.exec(data)) !== null) last = m[1];
  return last;
}

/** 剥离 ANSI 转义序列（OSC + CSI），得到纯文本供提示符解析：
 *  bash 每次打印提示符前会先发 \x1b[?2004h（bracketed paste），不剥离会破坏「行首」锚点 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** 绝对路径规范化：处理 . / .. / 重复斜杠；'..' 超出根时停在根 */
export function normAbs(p: string): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/** 按用户名推断家目录（root → /root，其余 → /home/<user>） */
export function homeOf(user: string): string {
  return user === 'root' ? '/root' : `/home/${user}`;
}

/** 取路径最后一段（基名）；根路径返回空串 */
export function pathBase(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? '';
}

/** 从 OSC 0/2 窗口标题解析 cwd（部分发行版 PS1 会写 \x1b]0;user@host: \w\x07，含完整路径） */
export function parseTitleCwd(data: string): { user: string; raw: string } | null {
  const re = /\x1b\][02];([A-Za-z_][\w.-]*)@[^\x07\x1b\\]*?:\s*([^\x07\x1b\\]*?)[ \t]*(?:\x07|\x1b\\)/g;
  let m: RegExpExecArray | null;
  let last: { user: string; raw: string } | null = null;
  while ((m = re.exec(data)) !== null) last = { user: m[1], raw: m[2] };
  return last;
}

/**
 * 从提示符行尾解析 cwd 线索（OSC 7 / 标题之外的纯本地兜底，不向远端注入任何命令）：
 * - CentOS/RHEL 风格：[root@host ~]# / [root@host opt]#（PS1=\W 时是「基名」）
 * - Ubuntu/Debian 风格：root@host:~# / user@host:~/dir$
 * 返回原始片段 raw（'~' / '~/x' / '/abs' / 'basename'），由调用方结合 cd 跟踪还原完整路径。
 * 只认缓冲区末尾的「裸提示符行」：命令回显行（提示符后跟命令文本）不会命中。
 */
export function parsePromptInfo(tail: string): { user: string; raw: string } | null {
  let m = /(?:^|\r?\n)\[([A-Za-z_][\w.-]*)@[^\]\s]+\s+([^\]]+)\]\s*[#$][ \t]*$/.exec(tail);
  if (!m) m = /(?:^|\r?\n)([A-Za-z_][\w.-]*)@[^\s:]+:([^\s#$]+)\s*[#$][ \t]*$/.exec(tail);
  if (!m) return null;
  const raw = (m[2] || '').trim();
  if (!raw) return null;
  return { user: m[1], raw };
}

/** 从输入行剥离常见提示符前缀（[user@host path]# 与 user@host:path#），取纯命令部分 */
export function stripPromptPrefix(line: string): string {
  return line
    .replace(/^\[[^\]]*\][#$]\s*/, '')
    .replace(/^[A-Za-z_][\w.-]*@[^\s:]+:[^\s]*[#$]\s*/, '');
}

/**
 * 解析输入行是否为 cd 命令：返回参数字符串（'cd' 裸命令 → ''）；
 * 非 cd 命令返回 undefined；cd 但参数无法安全解析（多余参数等）返回 null。
 */
export function parseCdArg(line: string): string | null | undefined {
  const cmd = stripPromptPrefix(line).trim();
  const m = /^cd(?:\s+(.*))?$/.exec(cmd);
  if (!m) return undefined;
  const rest = (m[1] ?? '').trim();
  if (!rest) return '';
  const q = rest[0];
  if (q === '"' || q === "'") {
    const end = rest.indexOf(q, 1);
    if (end > 0) {
      const after = rest.slice(end + 1).trim();
      return !after || /^[;&|]/.test(after) ? rest.slice(1, end) : null;
    }
    return null;
  }
  const toks = rest.split(/\s+/);
  if (toks.length > 1 && !/^[;&|]/.test(toks[1])) return null; // 多参数 cd 会报错，不预测
  return toks[0];
}

/** 由当前 cwd + cd 参数推目标绝对路径（推断不了返回 null；home 未知时 '~' 形态不预测） */
export function resolveCdTarget(cwd: string | undefined, arg: string, home: string | null): string | null {
  if (arg === '-') return null; // OLDPWD 不可靠
  if (arg === '' || arg === '~') return home;
  if (arg.startsWith('~/')) return home ? normAbs(home + arg.slice(1)) : null;
  if (arg.startsWith('~')) return null; // ~user 形态不猜
  if (arg.startsWith('/')) return normAbs(arg);
  if (!cwd) return null;
  return normAbs(`${cwd}/${arg}`);
}

/** 从 xterm 缓冲读取当前输入行（向上合并软换行行；含提示符文本，@ai 提取时按记号定位无影响） */
export function readInputLine(term: Terminal): string {
  try {
    const buf = term.buffer.active;
    let y = buf.cursorY;
    const cur = buf.getLine(y);
    if (!cur) return '';
    let text = cur.translateToString(true);
    while (y > 0) {
      const prev = buf.getLine(y - 1);
      if (!prev || !prev.isWrapped) break;
      text = prev.translateToString(true) + text;
      y--;
    }
    return text;
  } catch {
    return '';
  }
}

/** 提取行内最后一个 @ai 记号之后的指令文本；无 @ai 或其后为空返回 null（不拦截）。
 *  记号边界要求后面是空白或行尾（`@ai(?![\w-])`），避免误匹配主机名/路径里的 `@ai-xxx` */
export function extractAiInstruction(line: string): string | null {
  const re = /@ai(?![\w-])/gi;
  let last: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) last = m;
  if (!last) return null;
  const after = line.slice(last.index + last[0].length).trim();
  return after || null;
}

/**
 * Markdown → 终端纯文本（整段转换，只在回答结束后调用一次）。
 *
 * 刻意不做「逐块流式转换」：跨块拆开的标记（`**` 被切成 `*`+`*`）用逐块正则/状态机
 * 都无法可靠还原（实测逐字符/随机切块都会漏标记甚至吞字）。
 * 因此流式阶段原样输出增量（可能短暂看到 ** / ` 等符号），结束后整段转换定稿。
 */
/**
 * Markdown → 终端富文本渲染（ANSI）。
 *
 * 终端虽是纯文本环境，但可用 ANSI 转义序列还原 Markdown 的视觉层次（类似 glow / mdcat）：
 * - 标题：加粗 + 青色（# 越多越亮）
 * - **粗体** / *斜体* / ~~删除线~~
 * - `行内代码`：灰底前景
 * - 代码块：整块保留原文，围栏用暗色横线替代
 * - 表格：保留对齐竖线，表头加粗
 * - 有序/无序列表、项目符号着色
 * - 引用块、暗色
 *
 * 整段转换，只在回答结束后调用一次（流式阶段原样输出，避免跨块标记错乱）。
 */
export function mdToAnsi(s: string): string {
  const lines = s.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;

  const inline = (t: string): string =>
    t
      // 行内代码（先处理，避免其内部的 * 被当作强调）
      .replace(/`([^`\n]+)`/g, (_m, c: string) => `\x1b[90m\x1b[107m ${c} \x1b[0m`)
      // 链接：显示文字 + 暗色 URL
      .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, a: string, b: string) => `\x1b[36m${a}\x1b[0m \x1b[90m${b}\x1b[0m`)
      // 粗斜体 / 粗体 / 斜体 / 删除线
      .replace(/\*\*\*([^*]+)\*\*\*/g, (_m, c: string) => `\x1b[1m\x1b[3m${c}\x1b[0m`)
      .replace(/\*\*([^*]+)\*\*/g, (_m, c: string) => `\x1b[1m${c}\x1b[0m`)
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,，。：:；;]|$)/g, (_m, p: string, c: string) => `${p}\x1b[3m${c}\x1b[0m`)
      .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,，。：:；;]|$)/g, (_m, p: string, c: string) => `${p}\x1b[3m${c}\x1b[0m`)
      .replace(/~~([^~]+)~~/g, (_m, c: string) => `\x1b[2m${c}\x1b[0m`);

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];

    // —— 代码块围栏 ——
    const fence = /^[ \t]*```([^\n]*)$/.exec(raw);
    if (fence) {
      // 开围栏：先空一行分隔；关围栏：留一个空行
      if (!inFence) {
        if (out.length && out[out.length - 1] !== '') out.push('');
        inFence = true;
      } else {
        inFence = false;
        out.push('');
      }
      continue;
    }
    if (inFence) {
      out.push(`\x1b[93m${raw}\x1b[0m`); // 命令原文用黄色，醒目可复制
      continue;
    }

    // —— 表格 ——
    if (raw.includes('|') && /^[ \t]*\|?[^\n]*\|/.test(raw)) {
      // 对齐分隔行不渲染
      if (/^[ \t]*\|[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/.test(raw)) continue;
      const isHeader = idx + 1 < lines.length && /^[ \t]*\|[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/.test(lines[idx + 1]);
      // split 出的首尾元素通常是空串（行首/行尾的竖线），过滤掉再算列数
      const cells = raw.split('|').map((c) => c.trim()).filter((c, i, arr) => !(c === '' && (i === 0 || i === arr.length - 1)));
      if (isHeader) {
        out.push(`\x1b[1m\x1b[36m${cells.join(' | ')}\x1b[0m`);
        // 分隔线按「列数」画，而不是单元格数
        out.push(`\x1b[90m${cells.map(() => '──────').join('─┼─')}\x1b[0m`);
      } else {
        out.push(cells.join(' \x1b[90m|\x1b[0m '));
      }
      continue;
    }

    // —— 标题 ——
    const h = /^[ \t]*(#{1,6})[ \t]+(.*)$/.exec(raw);
    if (h) {
      const level = h[1].length;
      // # → 亮青加粗，## → 青，###+ → 亮青但弱化
      const color = level <= 2 ? '\x1b[1m\x1b[96m' : level === 3 ? '\x1b[1m\x1b[36m' : '\x1b[1m\x1b[96m';
      out.push(`${color}${inline(h[2])}\x1b[0m`);
      continue;
    }

    // —— 水平分割线 ——
    if (/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/.test(raw)) {
      out.push('\x1b[90m' + '─'.repeat(48) + '\x1b[0m');
      continue;
    }

    // —— 引用块 ——
    const quote = /^[ \t]*>[ \t]?(.*)$/.exec(raw);
    if (quote) {
      out.push(`\x1b[2m\x1b[36m│ \x1b[0m\x1b[2m${inline(quote[1])}\x1b[0m`);
      continue;
    }

    // —— 列表 ——
    const ul = /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(raw);
    if (ul) {
      out.push(`${ul[1]}\x1b[36m${ul[2]}\x1b[0m ${inline(ul[3])}`);
      continue;
    }
    const ol = /^([ \t]*)(\d+\.)[ \t]+(.*)$/.exec(raw);
    if (ol) {
      out.push(`${ol[1]}\x1b[36m${ol[2]}\x1b[0m ${inline(ol[3])}`);
      continue;
    }

    if (raw.trim() === '') {
      out.push('');
      continue;
    }
    out.push(inline(raw));
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '').trim();
}

/** 提取行内 @ai 记号之前的用户输入起点（用于把输入文字留在屏幕上）；无 @ai 返回 -1 */
export function aiTypedStart(line: string): number {
  const m = /@ai(?![\w-])/i.exec(line);
  return m ? m.index : -1;
}


/**
 * 终端智能高亮（模拟堡垒机 Web 终端的自动着色）。
 *
 * 设计约束（很重要，改动前先读）：
 * 1. 只处理**不含任何 ANSI 转义序列**的行 —— 远端已经上色的内容（如 `ls --color` 的蓝色目录、
 *    motd 里的反显数值）必须原样保留，绝不覆盖。
 * 2. 一次正则扫描 + replace 回调完成四类着色，避免多轮替换时把上一步插入的色码里的数字
 *    （如 `\x1b[34m` 的 34）误当作数值再次着色。
 * 3. 纯函数、无副作用、作用于合流后的整块文本，性能可控。
 * 4. 只给「独立成词/行首」的片段上色，避免把主机名、版本号里的数字片段染得花哨。
 */

/** 两类主题下的高亮色（ANSI 16 色索引，交给 xterm 按当前主题映射成具体色值） */
const HL_LIGHT = { ip: '34', value: '33', label: '32', path: '36' } as const;
const HL_DARK = { ip: '94', value: '93', label: '92', path: '96' } as const;

/**
 * 组合正则：一次扫描识别四类目标。
 * 捕获组顺序：ip | value | label | path
 * - IP 放最前：`\b\d{1,3}(\.\d{1,3}){3}\b` 优先整块匹配，数值规则就不会拆它。
 * - 标签限定行首（`^` + m 标志）且以冒号收尾，匹配 "System load:" / "IP address:" 这类。
 * - 路径匹配以 / 或 ~/ 开头的片段。
 *
 * P2 精细化：正则只做「宽松候选」筛选，真正的噪声排除放在 replace 回调里按上下文判断
 * （比堆叠 lookbehind 更可读、可控）。见 highlightPlainText 内的 isValidIp / 上下文守卫。
 */
const SMART_RE = /(\b\d{1,3}(?:\.\d{1,3}){3}\b)|(\b\d+\.\d+%?(?!\w)|\b\d+%(?!\w))|(^\s*[A-Za-z][A-Za-z ]*:(?=\s|$))|((?:~\/|\/)[\w./~*+-]+)/gm;

/** 日志级别前缀：这类行首标签不该染绿（属于噪声），真正的系统状态标签才染 */
const LOG_LEVELS = /^(?:info|warn|warning|error|debug|trace|fatal|notice|verbose|critical|alert|emerg)[:\s]/i;

/** 四段点分数字是否为合法 IP（每段 0-255） */
function isValidIp(s: string): boolean {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => {
    const n = Number(p);
    return p.length > 0 && n >= 0 && n <= 255 && String(n) === p.replace(/^0+(?=\d)/, '');
  });
}

/**
 * 对纯文本做智能高亮，返回带 ANSI 色码的字符串。
 * 含 ESC 的行原样返回（不破坏远端颜色）。
 *
 * @param text 合流后的一块终端输出
 * @param bright 深色主题用 bright 色（92/93/94/96），浅色主题用普通色（32/33/34/36）
 */
export function highlightPlainText(text: string, bright: boolean): string {
  const c = bright ? HL_DARK : HL_LIGHT;
  // split 保留换行符：逐行处理，行的边界也是 ANSI 状态的边界
  const lines = text.split(/(?<=\n)/);
  return lines.map((line) => {
    if (line.includes('\x1b')) return line; // 远端已上色 / 控制序列行，原样
    const changed = line.replace(SMART_RE, (m, ip, value, label, path, offset: number) => {
      if (ip) {
        // 非法 IP（段 >255）或版本号（前面紧贴字母/v，如 v1.2.3.4）不染
        if (!isValidIp(ip)) return m;
        const prev = offset > 0 ? line[offset - 1] : '';
        if (/[A-Za-z0-9]/.test(prev)) return m;
        return `\x1b[${c.ip}m${m}\x1b[39m`;
      }
      if (label) {
        // 排除 INFO:/WARN: 等日志级别前缀，以及 "first part Status:" 这种过长贪婪匹配
        const bare = label.trim();
        if (LOG_LEVELS.test(bare) || bare.length > 20 || /\s/.test(bare)) return m;
        return `\x1b[${c.label}m${m}\x1b[39m`;
      }
      if (path) {
        // 排除 URL（//host）、斜杠日期（12/11/2026）：路径必须以单个 / 或 ~/ 开头且后不接 /
        const prev = offset > 0 ? line[offset - 1] : '';
        if (path.startsWith('//')) return m;
        if (/\d/.test(prev) && /^\/\d/.test(path)) return m;
        return `\x1b[${c.path}m${m}\x1b[39m`;
      }
      if (value) {
        // 时间戳毫秒（10:00:00.123 的 00.123）、版本号（v1.2.3 的 1.2）、日期（2026.11.27）不染
        const prev = offset > 0 ? line[offset - 1] : '';
        if (/[:.\w]/.test(prev)) return m;
        const nextIdx = offset + m.length;
        const next = nextIdx < line.length ? line[nextIdx] : '';
        if (next === '.') return m;
        return `\x1b[${c.value}m${m}\x1b[39m`;
      }
      return m;
    });
    return changed;
  }).join('');
}
