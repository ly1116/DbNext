import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import { WebglAddon } from 'xterm-addon-webgl';
import 'xterm/css/xterm.css';
import { api } from '@renderer/api';
import { usePrefs } from '@renderer/store/prefsStore';
import { useConnections } from '@renderer/store/connectionStore';
import { itemsFromLocalPaths, runUploadWithConflict } from '@renderer/components/workbench/pasteUpload';
import { terminalTheme } from '@renderer/theme/terminal-themes';
import { Empty } from '@renderer/components/common/States';
import { Icon } from '@renderer/components/common/icons';

/**
 * 终端不向远端 shell 注入任何初始化脚本（提示符/别名/OSC 7 注入均已移除）：
 * 连接建立后原样呈现远端 shell，零回显、零副作用。
 * OSC 7 解析保留：远端若自带该序列则跟随 cwd，没有也不影响。
 *
 * 「@ai 提问」为纯本地拦截：回车时读取 xterm 缓冲里的当前输入行，若含 @ai 记号则
 * 不把该行发给远端 shell，改为调 AI（带本连接上下文，模型可用 run_ssh_command 在
 * 真实主机核实），回答以流式写入终端，结束后整段按 Markdown 渲染为 ANSI 富文本
 * （标题/粗体/表格/代码块着色）。远端 shell 本身零感知。
 */

import { parseOsc7, stripAnsi, normAbs, homeOf, pathBase, parseCdArg, resolveCdTarget, parseTitleCwd, parsePromptInfo, extractAiInstruction, mdToAnsi, aiTypedStart, readInputLine, highlightPlainText } from './terminalParse';
/** 终端写入（\n → \r\n；实例已销毁时静默忽略） */
function termWrite(term: Terminal, text: string): void {
  try {
    term.write(text.replace(/\r?\n/g, '\r\n'));
  } catch {
    /* 终端已 dispose */
  }
}

/**
 * 终端输出合流写入器。
 *
 * 背景：远端一次性吐出超长文本（如截图里的 classpath / 大段日志）时，主进程每个
 * `data` 事件都会经 IPC 推一块过来，原实现逐块 `term.write()`。xterm.js 对「已经软
 * 换行的超长行」追加内容要整行重排，逐块写入会把这个重排重复几十次，主线程被占满。
 * 结果就是：远端其实已经处理完 Ctrl+C 并回了提示符，界面却还在慢慢渲染旧输出，
 * 表现为「按了 Ctrl+C 不能立马跳出日志，要卡一会」。
 *
 * 方案：同一帧内到达的块先拼接，一次性写入（把 N 次整行重排压成 1 次）；
 * 超过 HARD_LIMIT 立即冲刷，避免无界堆积。按 Ctrl+C 时调用 interrupt() 直接**丢弃**
 * 积压的旧日志（用户此刻只想让命令停下），并进入短暂紧迫期让 `^C` 回显与提示符
 * 直达终端、不排队，不再滞留在写入队列里。
 */
function createOutputSink(term: Terminal, highlight: (data: string) => string) {
  const HARD_LIMIT = 256 * 1024;
  let pending = '';
  let raf = 0;
  /** 中断紧迫期截止时间戳：此期间数据直达终端，不进合流队列，保证 ^C / 提示符立即显示 */
  let urgentUntil = 0;

  const flush = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (!pending) return;
    const data = pending;
    pending = '';
    try {
      term.write(highlight(data));
    } catch {
      /* 终端已 dispose */
    }
  };

  return {
    push(data: string) {
      if (!data) return;
      // 紧迫期（用户刚按 Ctrl+C）：跳过合流直接写，避免 ^C 回显/提示符排在积压日志队尾
      if (Date.now() < urgentUntil) {
        try {
          term.write(highlight(data));
        } catch {
          /* 终端已 dispose */
        }
        return;
      }
      pending += data;
      if (pending.length >= HARD_LIMIT) flush();
      else if (!raf) raf = requestAnimationFrame(flush);
    },
    /**
     * 收到 Ctrl+C：丢弃仍在刷屏的积压输出（用户此刻只想让命令停下），
     * 并进入短暂紧迫期，使随后的 ^C 回显与 shell 提示符不被旧日志淹没。
     */
    interrupt() {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      pending = '';
      urgentUntil = Date.now() + 2000;
    },
    flush,
    dispose() {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      pending = '';
      urgentUntil = 0;
    },
  };
}

/** 终端实例序号：每次 effect 运行（含 StrictMode 双跑/重连/HMR 重挂载）分配唯一 sessionKey，
 *  使主进程按实例精确建/销会话，杜绝「旧实例 shell 泄漏在远端主机」导致的重复连接 */
let paneSeq = 0;

/**
 * 终端右键上下文菜单的状态形状（相对视口的坐标，用 fixed 定位）。
 */
interface CtxMenu {
  x: number;
  y: number;
}

/**
 * SSH 终端面板（真实实现）。
 *
 * 用 xterm 渲染真实远端 shell：键盘输入经 `api.terminalWrite` 发往主进程的 ssh2 shell，
 * 远端输出经 `api.onTerminalData` 回流并显示。无任何 mock 回显。
 * 需要一条已连接的 SSH / 堡垒机连接 id；未提供时提示先连主机。
 *
 * 复制 / 粘贴（XTerminal 风格）：
 * - Ctrl+C：有选区时复制选区到系统剪贴板；无选区时放行给 shell（即 SIGINT 中断）。
 * - Ctrl+V / Shift+Insert：从系统剪贴板粘贴到终端。
 * - Ctrl+Shift+C：复制（即使无选区也能复制当前选中，等价于 Ctrl+C 有选区时）。
 * - 右键：弹出「复制 / 粘贴 / 全选 / 清除选中」菜单。
 *
 * 字体大小与配色方案来自「设置」通用偏好，修改即时生效（无需重开会话）。
 *
 * @since 0.1.0
 */
export function TerminalPane({ connectionId, active, sessionKey: externalSessionKey }: { connectionId: string | null; hostLabel?: string; active?: boolean; sessionKey?: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const fontSize = usePrefs((s) => s.prefs.fontSize);
  const themeName = usePrefs((s) => s.prefs.theme);
  const scrollback = usePrefs((s) => s.prefs.terminalScrollback);
  const cursorStyle = usePrefs((s) => s.prefs.cursorStyle);
  const cursorBlink = usePrefs((s) => s.prefs.cursorBlink);
  const rightClickPaste = usePrefs((s) => s.prefs.rightClickPaste);
  const autoReconnect = usePrefs((s) => s.prefs.autoReconnect);
  // 连接状态（来自全局推送）：断线自动重连用
  const connStatus = useConnections((s) => s.connections.find((c) => c.id === connectionId)?.status);
  // 当前远端工作目录（由数据流中的 OSC 7 / 提示符 / cd 预测跟踪），拖拽上传的目标目录
  const cwd = useConnections((s) => (connectionId ? s.cwdByConn[connectionId] : undefined));
  /** 拖拽悬停高亮（仅本机文件/文件夹拖入时） */
  const [dragOver, setDragOver] = useState(false);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  // 连接就绪前显示加载遮罩（同时兜住初始化期间的任何回显泄漏）
  const [ready, setReady] = useState(false);
  /** 远端 shell 已退出（未开启自动重连时）展示的提示遮罩，点击「重新连接」恢复 */
  const [shellExited, setShellExited] = useState(false);
  /** 当前 effect 实例的会话键（resize 等旁路 effect 用它把请求路由到本实例会话） */
  const sessionKeyRef = useRef('0');
  // @ai 回答进行中标记：同一终端同一时刻只跑一轮 AI，避免两次提问的输出交错
  const aiBusyRef = useRef(false);
  // 当前 @ai 提问的流式订阅退订函数（卸载时兜底清理）
  const aiChunkOffRef = useRef<(() => void) | null>(null);
  // 终端背景色跟随所选配色方案，避免容器与 xterm 画布出现色差
  const termBg = useMemo(() => terminalTheme(themeName).background ?? '#1e1e1e', [themeName]);
  // 跟踪激活态：仅在激活标签上自动聚焦终端，避免抢走其他 UI 焦点
  const activeRef = useRef(active);
  activeRef.current = active;
  /**
   * 自动聚焦终端（仅当本标签处于激活态且终端实例仍在）。
   * 断线重连 / 重连重挂载后，xterm 的 textarea 不会自动获焦，键盘事件落不到终端，
   * 表现为「连上了却无法输入」。这里在就绪后主动聚焦，使其立即可输入。
   */
  const focusTerm = () => {
    if (!activeRef.current) return;
    const t = termRef.current;
    if (t) {
      try {
        t.focus();
      } catch {
        /* 隐藏/尚未布局时忽略 */
      }
    }
  };

  /**
   * 以全新 sessionKey 重开远端 shell（清掉陈旧画面 → 显示加载遮罩 → 建新会话 → 聚焦）。
   * 由两种场景调用：① 远端 shell 通道关闭（TMOUT 超时 / 主动 exit / 服务端踢人）；
   * ② SSH 连接由断开恢复为已连接。两者可能先后触发，故加 1.5s 去重，避免重复建会话泄漏。
   */
  const lastReopenRef = useRef(0);
  const reopenShell = useCallback(() => {
    const term = termRef.current;
    if (!connectionId || !term) return;
    const now = Date.now();
    if (now - lastReopenRef.current < 1500) return; // 去重：短时间内多次触发只建一次
    lastReopenRef.current = now;
    const sk = `r${++paneSeq}`;
    sessionKeyRef.current = sk;
    setReady(false);
    api
      .terminalCreate(connectionId, { cols: term.cols, rows: term.rows }, sk)
      .then(() => {
        setReady(true);
        focusTerm();
      })
      .catch((e) => {
        setReady(true);
        focusTerm();
        term.write(`\r\n\x1b[31m重连失败：${(e as Error).message}\x1b[0m`);
      });
  }, [connectionId, externalSessionKey]);

  useEffect(() => {
    if (!connectionId || !containerRef.current) return;
    setReady(false);
    const { theme, terminalScrollback: sb, cursorStyle: cs, cursorBlink: cb } = usePrefs.getState().prefs;
    // 字号统一跟随全局偏好
    const fs = usePrefs.getState().prefs.fontSize;
    const term = new Terminal({
      // 与全局 --font-mono 一致：JetBrains Mono 已由 @fontsource 离线打包，
      // 字形饱满、字重清晰；旧值 Cascadia Mono 在 macOS 多未安装，回退到 Courier New 显得干巴。
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize: fs,
      // 行高 1.3：xterm 默认 1.0 行距过紧，舒展后长时间阅读更舒适
      lineHeight: 1.3,
      theme: terminalTheme(theme),
      cursorBlink: cb,
      cursorStyle: cs,
      scrollback: sb,
      convertEol: true,
      // 保留远端 ANSI 色层次：过高的下限（4.5）会把暗色/灰提示强行提亮，抹平颜色对比。
      // 配色表本身已保证可读，这里放宽到 1.0 = 不干预。
      minimumContrastRatio: 1.0,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    try { fit.fit(); } catch { /* 容器未布局时忽略 */ }

    // JetBrains Mono 由 @fontsource 异步加载：xterm 用 canvas/WebGL 渲染，若字体未就绪就绘制，
    // 会用后备字体且不会自动重绘。字体加载完成后强制重新测量并全量刷新一次。
    let fontDisposed = false;
    void document.fonts.ready.then(() => {
      if (fontDisposed) return;
      try { fit.fit(); term.refresh(0, term.rows - 1); } catch { /* 终端已销毁 */ }
    });

    // WebGL 渲染器：tail -f 大量日志刷屏时帧率 22→59、CPU 75%→18%，是 DOM 渲染卡顿的治本方案。
    // 三层兜底保证任何 WebGL 异常都能无缝退回内置 DOM 渲染器，不影响终端功能：
    //   1) 构造/挂载抛错（无 GPU、软件渲染环境）→ 吞掉，继续用 DOM；
    //   2) 运行时 WebGL context lost（系统休眠/OOM）→ dispose addon 自动回退 DOM；
    //   3) 终端销毁时统一 dispose（见下方 cleanup）。
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        // context 丢失后 xterm 会自动降级到 DOM 渲染器；显式 dispose 释放 GPU 资源
        try { webgl.dispose(); } catch { /* 已销毁 */ }
      });
      term.loadAddon(webgl);
    } catch {
      // WebGL 不可用：保持 xterm 默认 DOM 渲染器，功能不受影响
    }

    termRef.current = term;
    fitRef.current = fit;

    const cols = term.cols;
    const rows = term.rows;
    // 本实例专属会话键：write/resize/exit/数据过滤都按它精确路由
    const sessionKey = externalSessionKey ?? `p${++paneSeq}`;
    sessionKeyRef.current = sessionKey;
    /**
     * 智能高亮：实时读 prefs（开关/主题），不捕获闭包旧值 —— 用户在设置里切换开关
     * 无需重连终端即可生效。含 ESC 的行由 highlightPlainText 原样保留。
     */
    const highlight = (data: string): string => {
      const p = usePrefs.getState().prefs;
      if (!p.terminalSmartHighlight || !data) return data;
      return highlightPlainText(data, p.theme !== 'light');
    };
    /** 远端输出合流：同帧数据块合并写入，Ctrl+C 时立即冲刷（见 createOutputSink 注释） */
    const sink = createOutputSink(term, highlight);

    // 先订阅、后建会话：主进程在 TERMINAL_CREATE 处理期间就可能开始推送 shell 数据
    // （本地主机 shell 秒开，早于 invoke 响应回达渲染端），此时若尚未订阅会丢失
    // 首屏横幅/提示符（表现为「连上后终端一片空白」）。订阅动作同步先于 invoke 发出，
    // 且按 sessionKey（经 ref 读取，断线重连换键后同一订阅继续有效）过滤，
    // 旧实例/他标签的数据不会串扰。
    // 累计尾部缓冲：bash 默认提示符可能被数据块切开，跨块拼接后再解析行尾提示符
    let tail = '';
    /** cd 输入跟踪：用户敲下 cd 后预测的目标绝对路径（基名提示符无法还原嵌套路径，靠它补全） */
    let pendingCd: string | null = null;
    /** 最近一次提示符里的用户名（推断家目录用，'cd' 裸命令落到 ~ 时需要） */
    let lastPromptUser: string | null = null;
    /** cwd 解析节流时间戳：tail -f 高频输出时提示符解析每秒最多几次，避免每块都跑 stripAnsi/正则吃满主线程 */
    let lastCwdParseAt = 0;
    const off = api.onTerminalData((cid, key, data) => {
      if (cid === connectionId && key === sessionKeyRef.current) {
        // 大块纯文本输出（classpath / 日志）不含 ESC，跳过两次 OSC 正则全块扫描；
        // 同时避免把整块拼进 tail 产生无谓的大字符串
        tail = data.length >= 256 ? data.slice(-256) : (tail + data).slice(-256);
        const hasEsc = data.includes('\x1b');
        const now = Date.now();
        // OSC 7 是实时性信号（每次 cd 都会发），始终处理；行尾提示符解析做 150ms 节流。
        // tail -f 下这种解析原本每块都跑，是除 DOM 渲染外的第二大 CPU 消耗点。
        const osc7 = hasEsc ? parseOsc7(data) : null;
        if (osc7) {
          useConnections.getState().setCwd(connectionId, normAbs(osc7));
        } else if (now - lastCwdParseAt >= 150) {
          lastCwdParseAt = now;
          const info = (hasEsc ? parseTitleCwd(data) : null) ?? parsePromptInfo(stripAnsi(tail));
          if (info) {
            lastPromptUser = info.user;
            const home = homeOf(info.user);
            let target: string | null = null;
            if (info.raw.startsWith('/')) target = normAbs(info.raw);
            else if (info.raw === '~') target = home;
            else if (info.raw.startsWith('~/')) target = normAbs(home + info.raw.slice(1));
            else if (pendingCd && pathBase(pendingCd) === info.raw) target = pendingCd;
            pendingCd = null; // 每个新提示符只消费一次预测，防陈旧
            if (target) useConnections.getState().setCwd(connectionId, target);
          }
        }
        sink.push(data);
      }
    });

    // 选中即复制（偏好关闭时不动作；每次松开选区实时读偏好，改设置即时生效）
    const offSel = term.onSelectionChange(() => {
      if (usePrefs.getState().prefs.copyOnSelect && term.hasSelection()) {
        void api.clipboardWrite(term.getSelection());
      }
    });

    api
      .terminalCreate(connectionId, { cols, rows }, sessionKey)
      .then(() => {
        setReady(true);
        focusTerm();
        termWrite(
          term,
          '\x1b[90m提示：输入 @ai ＋ 问题，直接向 AI 提问（AI 可在本机执行命令核实）\x1b[0m\r\n',
        );
      })
      .catch((e) => {
        setReady(true);
        focusTerm();
        term.write(`\r\n\x1b[31m连接失败：${(e as Error).message}\x1b[0m`);
      });

    // —— 复制 / 粘贴辅助 ——
    const doCopy = (): boolean => {
      const sel = term.getSelection();
      if (sel) {
        void api.clipboardWrite(sel);
        return true;
      }
      return false;
    };
    const doPaste = () => {
      void api.clipboardRead().then((text) => {
        if (text) api.terminalWrite(connectionId, text.replace(/\r\n/g, '\n'), sessionKeyRef.current);
      });
    };

    // 拦截 Ctrl+C / Ctrl+V 等，实现选区感知复制 + 剪贴板粘贴
    term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      // Ctrl+C：有选区→复制并吞掉（不触发 SIGINT）；
      // 无选区→立即冲刷积压输出并直发 SIGINT，避免 ^C 回显与后续提示符滞留在 xterm 写入队列里
      if (e.ctrlKey && !e.shiftKey && (e.key === 'c' || e.key === 'C')) {
        if (term.getSelection()) {
          e.preventDefault();
          doCopy();
          return false;
        }
        e.preventDefault();
        // 丢弃积压日志并进入紧迫期：让 ^C 回显与提示符立即显示，不再排在刷屏日志队尾
        sink.interrupt();
        // 自己发 \x03 并吞掉按键：不再交给 onData，避免 xterm 再发一次造成双重 SIGINT
        api.terminalWrite(connectionId, '\x03', sessionKeyRef.current);
        return false;
      }
      // Ctrl+Shift+C：强制复制（无论是否有选区）
      if (e.ctrlKey && e.shiftKey && (e.key === 'c' || e.key === 'C')) {
        e.preventDefault();
        doCopy();
        return false;
      }
      // Ctrl+V：粘贴；Shift+Insert：粘贴
      if ((e.ctrlKey && (e.key === 'v' || e.key === 'V')) || (e.shiftKey && e.key === 'Insert')) {
        e.preventDefault();
        doPaste();
        return false;
      }
      return true;
    });

    // —— @ai 提问：把指令交给 AI（带 SSH 连接上下文，模型可在当前主机执行命令核实）——
    // 流式回答直接写回终端（订阅 AI_CHUNK 增量逐块输出，边生成边显示）。
    //
    // 关于「用户输入行」：回车被拦截后，shell 的 readline 缓冲里仍留着「@ai ...」整行，
    // 若之后补发 \r 会被远端当命令执行并报 `-bash: @ai: command not found`。
    // 故先发 Ctrl+U（\x15）清缓冲 —— 但这会连带抹掉屏幕上的输入，
    // 所以随后用灰色把用户输入原文重写一遍（保留「我输入了什么」的可见性），再输出 AI 回答。
    const clearShellLine = () => {
      api.terminalWrite(connectionId, '\x15', sessionKeyRef.current);
    };

    const runTerminalAi = async (instruction: string, typedLine: string) => {
      aiBusyRef.current = true;
      const st = useConnections.getState();
      const conn = st.connections.find((x) => x.id === connectionId);
      const cwd = st.cwdByConn[connectionId];
      const context: string[] = [];
      if (cwd) context.push(`当前 shell 工作目录：${cwd}`);

      // 清掉 shell 侧残留行（不执行），等远端回显到达
      clearShellLine();
      await new Promise((r) => setTimeout(r, 120));
      // 灰色重显用户输入原文（保留「我输入了什么」的可见性），再开始 AI 输出
      if (typedLine) termWrite(term, `\x1b[90m${typedLine}\x1b[0m\r\n`);
      termWrite(term, '\x1b[36m● AI\x1b[0m ');

      // 流式：逐块原样输出（先看到字，定稿见下方回写）
      let streamed = '';
      const offChunk = api.onAiChunk((d: string) => {
        if (!d) return;
        streamed += d;
        termWrite(term, d);
      });
      // 组件卸载 / 换连接时兜底退订，避免回调打到已销毁的终端
      aiChunkOffRef.current = offChunk;

      /** 擦掉已流式输出的内容，回到该回答的起始位置（用于定稿回写） */
      const rewindStream = () => {
        const lines = streamed.split('\n').length - 1;
        if (lines <= 0) return;
        termWrite(term, `\r\x1b[${lines}A\x1b[J`);
      };

      try {
        const answer = await api.aiAsk(
          [{ id: `term-${Date.now().toString(36)}`, role: 'user', content: instruction, ts: Date.now() }],
          context.length ? context : undefined,
          undefined,
          { id: connectionId, label: conn ? `${conn.host} (${conn.username})` : connectionId, kind: conn?.kind },
        );
        // 定稿：擦掉流式原文，整段做 Markdown→ANSI 转换后重打。
        // 注意必须无条件重写：流式阶段展示的是未转换的原始 markdown，
        // 若 answer === streamed 就跳过重写，裸表格/加粗/反引号会一直留在屏上。
        if (answer) {
          if (streamed) rewindStream();
          termWrite(term, mdToAnsi(answer));
        } else if (!streamed) {
          termWrite(term, '\x1b[90m（无输出）\x1b[0m');
        }
        termWrite(term, '\r\n');
      } catch (e) {
        offChunk();
        termWrite(term, `\r\n\x1b[31mAI 调用失败：${(e as Error).message}\x1b[0m\r\n`);
      } finally {
        offChunk();
        aiChunkOffRef.current = null;
        aiBusyRef.current = false;
      }
    };

    const onData = term.onData((d) => {
      // 回车：当前输入行含 @ai 提问记号 → 拦截交给 AI，不发给远端 shell（从终端缓冲读行，
      // 对历史召回 / Tab 补全 / 软换行都成立）
      if (d === '\r') {
        const line = readInputLine(term);
        const instruction = extractAiInstruction(line);
        if (instruction !== null) {
          const s = aiTypedStart(line);
          const typedLine = s >= 0 ? line.slice(s).trim() : '';
          if (aiBusyRef.current) {
            // 同样要清掉残留行，否则这行 @ai 文本会留在 shell 里等下次回车被执行
            clearShellLine();
            if (typedLine) termWrite(term, `\x1b[90m${typedLine}\x1b[0m\r\n`);
            termWrite(term, '\x1b[90m（AI 正在回答中，请稍候…）\x1b[0m\r\n');
          } else {
            void runTerminalAi(instruction, typedLine);
          }
          return;
        }
        // SFTP 跟随：检测 cd 命令并预测目标绝对路径（下个提示符出现时结合基名消费）
        const cdArg = parseCdArg(line);
        if (cdArg === null) pendingCd = null;
        else if (cdArg !== undefined) {
          const st = useConnections.getState();
          const home = lastPromptUser ? homeOf(lastPromptUser) : null;
          pendingCd = resolveCdTarget(st.cwdByConn[connectionId], cdArg, home);
        } else {
          pendingCd = null; // 非 cd 命令：清除陈旧预测
        }
      }
      // 必须经 ref 取当前键：断线重连会换新 sessionKey（r<序号>），
      // 用挂载时的闭包旧键（p<序号>）会被主进程按未知会话静默丢弃 → 表现为「重连后无法输入」
      api.terminalWrite(connectionId, d, sessionKeyRef.current);
    });
    // 外部「清屏」工具条按钮：监听自定义事件，仅清本连接终端
    const onClear = (e: Event) => {
      if ((e as CustomEvent<string>).detail === connectionId) term.clear();
    };
    window.addEventListener('dataroost:term-clear', onClear);

    /**
     * 尺寸自愈式适配：把 xterm 画布对齐到宿主容器实际大小。
     * 只在 cols/rows 真正变化时才通知远端 resize（避免无谓的 SIGWINCH）。
     * 容器尺寸为 0（隐藏中 / 尚未布局）时跳过，等待下一次触发。
     */
    const refit = () => {
      const el = containerRef.current;
      if (!el || !el.isConnected) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      const prevCols = term.cols;
      const prevRows = term.rows;
      try {
        fit.fit();
      } catch {
        return;
      }
      if (term.cols !== prevCols || term.rows !== prevRows) {
        api.terminalResize(connectionId, { cols: term.cols, rows: term.rows }, sessionKeyRef.current);
      }
    };

    // 观察宿主容器与其父级：任一尺寸变化（窗口缩放、面板拖动、底部快捷栏出现）都重新适配
    const ro = new ResizeObserver(() => refit());
    ro.observe(containerRef.current);
    if (containerRef.current.parentElement) ro.observe(containerRef.current.parentElement);
    const onWinResize = () => refit();
    window.addEventListener('resize', onWinResize);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refit();
    };
    document.addEventListener('visibilitychange', onVisible);
    // 首屏布局稳定后再适配一次（字体加载 / 工具栏与快捷栏就位都会改变可用高度）
    const raf1 = requestAnimationFrame(() => refit());
    const settleTimer = window.setTimeout(refit, 200);

    return () => {
      fontDisposed = true;
      ro.disconnect();
      cancelAnimationFrame(raf1);
      window.clearTimeout(settleTimer);
      window.removeEventListener('resize', onWinResize);
      document.removeEventListener('visibilitychange', onVisible);
      onData.dispose();
      offSel.dispose();
      aiBusyRef.current = false;
      aiChunkOffRef.current?.();
      aiChunkOffRef.current = null;
      window.removeEventListener('dataroost:term-clear', onClear);
      off?.();
      // exit 也必须用 ref 当前键：重连后真实存活的会话是 r<序号>，
      // 若 exit 闭包旧键 p<序号>（早已死亡），新会话会在主进程/远端主机泄漏
      api.terminalExit(connectionId, sessionKeyRef.current);
      sink.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [connectionId]);

  // 远端 shell 通道关闭（TMOUT 空闲超时 / 主动 exit / 服务端踢人）：
  // 不再依赖 SSH 连接状态去推断（SSH 往往仍「已连接」），而是由主进程精确推送本事件。
  // - 开启自动重连：清掉冻屏上的陈旧内容（如「等待输入超时：自动注销」），自动重开新 shell。
  // - 未开启：不再冻屏，改为明确提示并提供「重新连接」按钮。
  useEffect(() => {
    // 防御：若主进程 preload 尚未随重启更新（旧 preload 无此 API），
    // 直接跳过而非抛错——否则渲染层经 HMR 热更后调用不存在的函数会导致整树崩溃（黑屏）。
    // 功能会在「干净重启加载新 preload」后自动生效。
    if (typeof api.onTerminalClosed !== 'function') return;
    const off = api.onTerminalClosed((cid, key) => {
      if (cid !== connectionId || key !== sessionKeyRef.current) return;
      const term = termRef.current;
      if (!term) return;
      // 清掉屏幕上残留的死 shell 内容，避免新会话与旧内容混在一起
      try {
        term.reset();
      } catch {
        /* ignore */
      }
      if (autoReconnect) {
        reopenShell();
      } else {
        setReady(true);
        setShellExited(true);
      }
    });
    return off;
  }, [connectionId, autoReconnect, reopenShell]);

  // 设置修改即时生效：字号/配色/回滚行数/光标变化直接应用到现有终端实例并重新适配
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    // 字号始终跟随全局偏好
    term.options.fontSize = fontSize;
    term.options.theme = terminalTheme(themeName);
    term.options.scrollback = scrollback;
    term.options.cursorStyle = cursorStyle;
    term.options.cursorBlink = cursorBlink;
    // 字号变化会改变行数：必须把新 rows 通知远端，否则远端按旧行数折行、本地显示错位
    const prevCols = term.cols;
    const prevRows = term.rows;
    try {
      fitRef.current?.fit();
      if (connectionId && (term.cols !== prevCols || term.rows !== prevRows)) {
        api.terminalResize(connectionId, { cols: term.cols, rows: term.rows }, sessionKeyRef.current);
      }
    } catch { /* ignore */ }
  }, [fontSize, themeName, scrollback, cursorStyle, cursorBlink]);

  // 断线自动重连：连接由断开/错误恢复为已连接时，自动重开 shell（换新 sessionKey，复用既有订阅与终端实例）
  const prevStatusRef = useRef(connStatus);
  const deadRef = useRef(false);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = connStatus;
    if (!connectionId) return;
    if (connStatus === 'disconnected' || connStatus === 'error') {
      deadRef.current = true;
      return;
    }
    if (connStatus === 'connected' && deadRef.current && prev && prev !== connStatus) {
      const term = termRef.current;
      if (!term) return;
      if (!autoReconnect) return;
      deadRef.current = false;
      setShellExited(false);
      reopenShell();
    }
  }, [connStatus, autoReconnect, connectionId, reopenShell]);

  // 标签变为激活时重新适配（隐藏（display:none）期间容器尺寸为 0，需手动 fit；
  // 面板显示后布局还需一帧才稳定，故 rAF + 短延时各适配一次）。同时主动聚焦终端，
  // 保证「首次打开 / 重连重挂载 / 切回该标签」后键盘输入立即可用。
  useEffect(() => {
    if (!active) return;
    const term = termRef.current;
    if (!term) return;
    const doFit = () => {
      const prevCols = term.cols;
      const prevRows = term.rows;
      try {
        fitRef.current?.fit();
        if (connectionId && (term.cols !== prevCols || term.rows !== prevRows)) {
          api.terminalResize(connectionId, { cols: term.cols, rows: term.rows }, sessionKeyRef.current);
        }
      } catch { /* ignore */ }
      focusTerm();
    };
    const raf = requestAnimationFrame(doFit);
    const t = window.setTimeout(doFit, 120);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t);
    };
  }, [active, connectionId]);

  if (!connectionId) {
    return <Empty text="请在左侧连接树选中并连上一台 SSH / 堡垒机主机，将在此打开真实终端。" />;
  }

  // 右键菜单动作
  const onCopy = () => { doCopyFromRef(); setMenu(null); };
  const onPaste = () => { doPasteFromRef(); setMenu(null); };
  const onSelectAll = () => { termRef.current?.selectAll(); setMenu(null); };
  const onClearSelection = () => { termRef.current?.clearSelection(); setMenu(null); };
  // 未开启自动重连时，远端 shell 退出后由本按钮手动恢复
  const reconnectFromOverlay = () => {
    setShellExited(false);
    reopenShell();
  };

  // 复用与键盘处理相同的逻辑（从 ref 取实例）
  const doCopyFromRef = () => {
    const sel = termRef.current?.getSelection();
    if (sel) void api.clipboardWrite(sel);
  };
  const doPasteFromRef = () => {
    void api.clipboardRead().then((text) => {
      if (text && connectionId) api.terminalWrite(connectionId, text.replace(/\r\n/g, '\n'), sessionKeyRef.current);
    });
  };

  /**
   * 把拖入的本机文件/文件夹上传到「当前终端所在远端目录」。
   * 目标目录取自连接 store 的 cwdByConn（OSC 7 / 提示符 / cd 预测三路跟踪）：
   * - 已跟踪到目录（如 /usr/local/java/pdpi2/pdpi2）→ 直接上传；
   * - 尚未跟踪到（远端未发 OSC 7 且提示符不可解析）→ 回退到家目录并在终端提示，
   *   避免误传到根目录 '/'。
   * 复用 SFTP 侧栏的同名冲突流程（覆盖/跳过/重命名），进度走统一的传输面板。
   */
  const handleDropUpload = async (files: File[]) => {
    if (!connectionId || !files.length) return;
    const paths = files.map((f) => api.pathForFile(f)).filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (!paths.length) {
      const t = termRef.current;
      if (t) termWrite(t, '\r\n\x1b[33m无法获取拖入文件的本地路径：请从访达（Finder）拖入，不要从照片 App / 云盘拖入。\x1b[0m');
      return;
    }
    const st = useConnections.getState();
    const tracked = st.cwdByConn[connectionId];
    const target = tracked?.startsWith('/') ? tracked : undefined; // 必须是绝对路径才安全
    // 用户名推断家目录（与终端内 homeOf 一致）作为兜底；root → /root，其余 → /home/<user>
    const user = st.connections.find((c) => c.id === connectionId)?.username ?? '';
    const fallback = user ? (user === 'root' ? '/root' : `/home/${user}`) : undefined;
    const dest = target ?? fallback ?? '/';
    if (!target) {
      const t = termRef.current;
      if (t) termWrite(t, `\r\n\x1b[33m未识别当前目录，已上传到 ${dest}（如需指定目录，请在远端 cd 后重试）\x1b[0m`);
    }
    const items = await itemsFromLocalPaths(paths, (name, reason) => {
      const t = termRef.current;
      if (t) termWrite(t, `\r\n\x1b[31m${name}：${reason}\x1b[0m`);
    });
    if (!items.length) return;
    await runUploadWithConflict(items, dest, {
      connectionId,
      getExistingNames: (d) => api.listDir(connectionId, d).then((l) => l.filter((n) => n.name !== '.' && n.name !== '..').map((n) => n.name)),
      onToast: (msg) => {
        const term = termRef.current;
        if (term) termWrite(term, `\r\n\x1b[36m${msg}\x1b[0m`);
      },
      onError: (msg) => {
        const term = termRef.current;
        if (term) termWrite(term, `\r\n\x1b[31m${msg}\x1b[0m`);
      },
      onDone: () => undefined,
    });
  };

  return (
    <>
      <div className="relative h-full w-full">
        <div
          ref={containerRef}
          // 绝对定位铺满根容器：宿主尺寸只由外层决定，不会被 xterm 画布反向撑小，
          // 也不受 cols/rows 变化影响，从根上避免「终端只占上半部分、下半部分留黑」
          className="absolute inset-0 p-2"
          style={{ background: termBg }}
          onContextMenu={(e) => {
            e.preventDefault();
            // 偏好开启：右键直接粘贴（终端常用习惯）；否则弹复制/粘贴菜单
            if (rightClickPaste) {
              doPasteFromRef();
            } else {
              setMenu({ x: e.clientX, y: e.clientY });
            }
          }}
          // 本机文件/文件夹拖入终端：默认上传到当前 cd 所在的远端目录
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
          }}
          onDrop={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            setDragOver(false);
            void handleDropUpload(Array.from(e.dataTransfer.files));
          }}
        />
        {/* 拖拽上传提示：高亮终端为放置目标，并显示将要落地的远端目录 */}
        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-md border-2 border-dashed border-primary bg-primary/10">
            <div className="rounded-md border border-primary/40 bg-muted px-3 py-2 text-center shadow-lg">
              <div className="flex items-center justify-center gap-1.5 text-[12px] font-medium text-primary">
                <Icon name="upload" className="h-3.5 w-3.5" strokeWidth={1.8} />
                松开以上传到当前目录
              </div>
              <div className="mt-1 text-[10px] text-muted-foreground">{cwd || '（当前目录未识别，将回退到登录目录）'}</div>
            </div>
          </div>
        )}
        {/* 连接加载遮罩：远端 shell 就绪前盖住终端 */}
        {!ready && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3" style={{ background: termBg }}>
            <Icon name="info-2" className="h-7 w-7 animate-spin text-primary"  />
            <span className="text-[12px] text-muted-foreground">正在连接主机并初始化 shell…</span>
          </div>
        )}
        {/* 远端 shell 已退出（未开启自动重连）：明确提示并提供重连入口，避免冻屏无响应 */}
        {shellExited && ready && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3" style={{ background: termBg }}>
            <Icon name="info" className="h-7 w-7 text-warning" />
            <span className="text-[12px] text-muted-foreground">远端 shell 已退出（空闲超时或已关闭）</span>
            <button
              onClick={reconnectFromOverlay}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-3 py-1.5 text-[12px] text-foreground transition-colors hover:bg-sel"
            >
              <Icon name="refresh-4" className="h-3.5 w-3.5" />
              重新连接
            </button>
          </div>
        )}
      </div>
      {menu && (
        <>
          {/* 点击遮罩关闭菜单 */}
          <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div
            className="fixed z-50 min-w-[136px] overflow-hidden rounded-md border border-border bg-muted py-1 text-sm text-foreground shadow-lg"
            style={{ left: menu.x, top: menu.y }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              className="block w-full px-3 py-1.5 text-left hover:bg-sel disabled:cursor-not-allowed disabled:opacity-40"
              onClick={onCopy}
            >
              复制
            </button>
            <button className="block w-full px-3 py-1.5 text-left hover:bg-sel" onClick={onPaste}>
              粘贴
            </button>
            <div className="my-1 h-px bg-line2" />
            <button className="block w-full px-3 py-1.5 text-left hover:bg-sel" onClick={onSelectAll}>
              全选
            </button>
            <button className="block w-full px-3 py-1.5 text-left hover:bg-sel" onClick={onClearSelection}>
              清除选中
            </button>
          </div>
        </>
      )}
    </>
  );
}
