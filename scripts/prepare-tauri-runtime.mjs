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
 *   node scripts/prepare-tauri-runtime.mjs <target>
 *   target ∈ darwin-arm64 | darwin-x64 | win32-x64 | linux-x64
 *
 * 设计取舍：
 * - 用 Node 官方 dist 下载，版本固定（NODE_VERSION），避免漂移。
 * - build:sidecar 用 packages:external 策略，运行时从 runtime/node_modules 解析。
 * - oracledb 走 thin mode（纯 JS），故剔除 *.node 原生扩展不影响功能。
 *
 * @since 3.0.0
 */
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, cpSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const RUNTIME = resolve(ROOT, 'src-tauri', 'runtime');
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

const spec = TARGETS[target];
const url = `https://nodejs.org/dist/${NODE_VERSION}/${spec.pkg}.${spec.ext}`;
const tmpRoot = resolve(ROOT, '.runtime-tmp');
const archive = join(tmpRoot, `${spec.pkg}.${spec.ext}`);

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败 (exit ${r.status})`);
}

async function download() {
  console.log(`[prepare] 下载 Node 运行时: ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败: HTTP ${res.status}`);
  mkdirSync(dirname(archive), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
  console.log(`[prepare] 下载完成: ${(statSync(archive).size / 1024 / 1024).toFixed(1)} MB`);
}

function extractNode() {
  console.log(`[prepare] 解压 Node 二进制...`);
  rmSync(join(tmpRoot, 'extract'), { recursive: true, force: true });
  mkdirSync(join(tmpRoot, 'extract'), { recursive: true });
  if (spec.ext === 'zip') {
    run('unzip', ['-q', archive, '-d', join(tmpRoot, 'extract')]);
  } else {
    run('tar', ['-xzf', archive, '-C', join(tmpRoot, 'extract')]);
  }
  const src = join(tmpRoot, 'extract', spec.pkg, spec.bin);
  if (!existsSync(src)) throw new Error(`解压后找不到 Node 二进制: ${src}`);
  mkdirSync(RUNTIME, { recursive: true });
  const dst = join(RUNTIME, spec.out);
  cpSync(src, dst);
  if (target !== 'win32-x64') run('chmod', ['+x', dst]);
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

function copyDeps() {
  console.log(`[prepare] 复制生产依赖闭包...`);
  const dstModules = join(RUNTIME, 'node_modules');
  rmSync(dstModules, { recursive: true, force: true });
  mkdirSync(dstModules, { recursive: true });
  const deps = collectDeps();
  for (const name of deps) {
    const src = join(ROOT, 'node_modules', name);
    const dst = join(dstModules, name);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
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
  rmSync(RUNTIME, { recursive: true, force: true });
  await download();
  extractNode();
  copyDeps();
  copySidecar();
  rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`[prepare] 运行时准备完成: ${RUNTIME}`);
}

main().catch((e) => {
  console.error(`[prepare] 失败:`, e);
  process.exit(1);
});
