/**
 * Tauri 打包：准备 sidecar 运行时（Node 运行时 + 业务 bundle + 精简依赖）。
 *
 * 为什么需要：sidecar 是纯 Node 进程，打包后的机器没有 Node。
 * 必须把 Node 运行时随包分发，否则 Tauri 壳拉起 sidecar 时直接报
 * "node: command not found"，打出来的包全是坏的。
 *
 * 产物（写入 src-tauri/runtime/，不入库，由 .gitignore 排除）：
 *   runtime/node-<platform>      Node 可执行文件（按平台命名）
 *   runtime/sidecar.cjs          esbuild 打包的业务入口
 *   runtime/node_modules/        生产依赖闭包（~12MB，剔除 .node 原生扩展）
 *
 * 用法：
 *   node scripts/prepare-tauri-runtime.mjs <target> [--local-node]
 *   target ∈ darwin-arm64 | darwin-x64 | win32-x64 | linux-x64
 *
 * CI 优化（2026-12-22）：
 * - CI 环境（CI=true）直接复用 setup-node 已安装的 Node（process.execPath），
 *   跳过 nodejs.org 下载与 zip 解压，彻底规避 Windows 上 Expand-Archive /
 *   CDN 下载不稳定的问题，同时每个 stage 打印检查点日志便于定位。
 * - 依赖复制改为手写递归（跳过 symlink、兼容只读属性），规避 Windows
 *   fs.cpSync 在 node_modules 上的 EPERM / 长路径问题。
 *
 * 设计取舍：
 * - 本地验证仍走 Node 官方 dist 下载，版本固定（NODE_VERSION），避免漂移。
 * - build:sidecar 用 packages:external 策略，运行时从 runtime/node_modules 解析。
 * - oracledb 走 thin mode（纯 JS），故剔除 *.node 原生扩展不影响功能。
 *
 * @since 3.0.0
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  cpSync,
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
// 允许本地验证时把产物写到临时目录，避免覆盖本机 PoC 的 runtime
const RUNTIME = process.env.DATAROOST_RUNTIME_DIR
  ? resolve(process.env.DATAROOST_RUNTIME_DIR)
  : resolve(ROOT, 'src-tauri', 'runtime');
const NODE_VERSION = 'v20.18.1';

/** target -> { nodeDist 包名, 归档类型, 二进制相对路径, 输出文件名 } */
const TARGETS = {
  'darwin-arm64': { pkg: `node-${NODE_VERSION}-darwin-arm64`, ext: 'tar.gz', bin: 'bin/node', out: 'node-darwin-arm64' },
  'darwin-x64': { pkg: `node-${NODE_VERSION}-darwin-x64`, ext: 'tar.gz', bin: 'bin/node', out: 'node-darwin-x64' },
  'win32-x64': { pkg: `node-${NODE_VERSION}-win-x64`, ext: 'zip', bin: 'node.exe', out: 'node-win32-x64.exe' },
  'linux-x64': { pkg: `node-${NODE_VERSION}-linux-x64`, ext: 'tar.xz', bin: 'bin/node', out: 'node-linux-x64' },
};

/** 随包的生产依赖（与 build-sidecar.mjs 的 external 列表对齐） */
const RUNTIME_DEPS = ['oracledb', 'ssh2', 'mysql2', 'pg', 'ioredis', 'openai', 'electron-updater'];

const target = process.argv[2];
if (!target || !TARGETS[target]) {
  console.error(`用法: node prepare-tauri-runtime.mjs <target>`);
  console.error(`target ∈ ${Object.keys(TARGETS).join(' | ')}`);
  process.exit(1);
}

const USE_CI_NODE = process.env.CI === 'true' || process.argv.includes('--local-node');
const spec = TARGETS[target];
const url = `https://nodejs.org/dist/${NODE_VERSION}/${spec.pkg}.${spec.ext}`;
const tmpRoot = resolve(ROOT, '.runtime-tmp');
const archive = join(tmpRoot, `${spec.pkg}.${spec.ext}`);

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT });
  if (r.error) throw new Error(`${cmd} 执行失败: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败 (exit ${r.status})`);
}

async function download() {
  const MAGIC = { 'tar.gz': [0x1f, 0x8b], 'tar.xz': [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], 'zip': [0x50, 0x4b] };
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`[prepare] 下载 Node 运行时 (${attempt}/3): ${url}`);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      mkdirSync(dirname(archive), { recursive: true });
      await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
      const size = statSync(archive).size;
      console.log(`[prepare] 下载完成: ${(size / 1024 / 1024).toFixed(1)} MB`);
      // 校验文件头，防止 CDN 偶发返回 HTML 错误页却被当成正常包（解压时报莫名的 gzip/tar 错误）
      const fd = openSyncRead(archive);
      const head = Buffer.alloc(8);
      try {
        readSyncFd(fd, head);
      } finally {
        closeSyncFd(fd);
      }
      const expect = MAGIC[spec.ext];
      if (!expect?.every((b, i) => head[i] === b)) {
        throw new Error(`下载内容不是有效的 ${spec.ext}（文件头异常，疑似 CDN 返回错误页）: ${archive}`);
      }
      return;
    } catch (err) {
      lastErr = err;
      console.warn(`[prepare] 下载失败: ${err.message}`);
      rmSync(archive, { force: true });
    }
  }
  throw new Error(`Node 运行时下载 3 次均失败: ${lastErr?.message}`);
}

// 仅读取文件头 8 字节，避免把整个 30MB 归档读进内存
function openSyncRead(p) { return openSync(p, 'r'); }
function readSyncFd(fd, buf) { readSync(fd, buf, 0, 8, 0); }
function closeSyncFd(fd) { closeSync(fd); }

/** Windows: 优先用系统自带 bsdtar（支持 zip），失败再回退 PowerShell Expand-Archive */
function extractZip(zipPath, outDir) {
  const tar = spawnSync('tar', ['-xf', zipPath, '-C', outDir], { stdio: 'inherit', cwd: ROOT });
  if (tar.status === 0) return;
  console.warn('[prepare] tar 解压 zip 失败，回退 PowerShell Expand-Archive...');
  const ps = [
    '-NoProfile', '-Command',
    `Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${outDir}" -Force`,
  ];
  const r = spawnSync('powershell.exe', ps, { stdio: 'inherit', cwd: ROOT });
  if (r.error) throw new Error(`Expand-Archive 执行失败: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`Expand-Archive 失败 (exit ${r.status})`);
}

function extractNode() {
  console.log(`[prepare] 解压 Node 二进制...`);
  rmSync(join(tmpRoot, 'extract'), { recursive: true, force: true });
  mkdirSync(join(tmpRoot, 'extract'), { recursive: true });
  if (spec.ext === 'zip') {
    extractZip(archive, join(tmpRoot, 'extract'));
  } else {
    // tar 的解压 flag 必须与下载文件的压缩格式一致：
    //   tar.gz -> -xzf (gzip)   tar.xz -> -xJf (xz)
    const flag = spec.ext === 'tar.xz' ? '-xJf' : '-xzf';
    run('tar', [flag, archive, '-C', join(tmpRoot, 'extract')]);
  }
  const src = join(tmpRoot, 'extract', spec.pkg, spec.bin);
  if (!existsSync(src)) throw new Error(`解压后找不到 Node 二进制: ${src}`);
  return src;
}

function installNodeBinary(src) {
  mkdirSync(RUNTIME, { recursive: true });
  const dst = join(RUNTIME, spec.out);
  rmSync(dst, { force: true });
  cpSync(src, dst);
  if (target !== 'win32-x64') chmodSync(dst, 0o755);
  console.log(`[prepare] Node 二进制就绪: ${dst}`);
}

/** 递归收集生产依赖闭包；剔除原生扩展（oracledb thin mode 不需要） */
function collectDeps() {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    const pj = join(ROOT, 'node_modules', name, 'package.json');
    if (!existsSync(pj)) return;
    seen.add(name);
    const pkg = JSON.parse(readFileSync(pj, 'utf8'));
    for (const d of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) walk(d);
  };
  RUNTIME_DEPS.forEach(walk);
  return seen;
}

/** 兼容 Windows 的递归复制：跳过 symlink，遇到只读文件先 chmod 再复制 */
function copyTree(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      if (name === '.bin') continue;
      copyTree(join(src, name), join(dst, name));
    }
    return;
  }
  if (!st.isFile()) return;
  mkdirSync(dirname(dst), { recursive: true });
  try {
    copyFileSync(src, dst);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      chmodSync(src, 0o644);
      copyFileSync(src, dst);
    } else {
      throw err;
    }
  }
}

function copyDeps() {
  console.log(`[prepare] 复制生产依赖闭包...`);
  const dstModules = join(RUNTIME, 'node_modules');
  rmSync(dstModules, { recursive: true, force: true });
  mkdirSync(dstModules, { recursive: true });
  const deps = collectDeps();
  for (const name of deps) {
    const src = join(ROOT, 'node_modules', name);
    if (!existsSync(src)) continue;
    copyTree(src, join(dstModules, name));
  }
  console.log(`[prepare] 依赖就绪: ${deps.size} 个包`);
}

function copySidecar() {
  const src = join(ROOT, 'dist-sidecar', 'sidecar.cjs');
  if (!existsSync(src)) throw new Error(`找不到 sidecar.cjs，请先 npm run build:sidecar`);
  cpSync(src, join(RUNTIME, 'sidecar.cjs'));
  console.log(`[prepare] sidecar.cjs 就绪`);
}

async function main() {
  console.log(`[prepare] 开始准备运行时: target=${target}, CI=${USE_CI_NODE ? '自带 Node' : '下载 Node'}`);
  rmSync(RUNTIME, { recursive: true, force: true });
  if (USE_CI_NODE) {
    const major = Number(process.versions.node.split('.')[0]);
    if (major !== 20) {
      console.warn(`[prepare] CI Node 主版本为 ${major}（期望 20），仍继续使用`);
    }
    console.log(`[prepare] 复用当前 Node: ${process.execPath} (${process.version})`);
    installNodeBinary(process.execPath);
  } else {
    await download();
    installNodeBinary(extractNode());
  }
  copyDeps();
  copySidecar();
  rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`[prepare] 运行时准备完成: ${RUNTIME}`);
}

main().catch((e) => {
  console.error(`[prepare] 失败:`, e);
  process.exit(1);
});
