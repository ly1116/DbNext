/**
 * Sidecar 打包脚本（esbuild）。
 *
 * 把 src/main/sidecar.ts 连同全部主进程 service / IPC handler 打成单文件 CJS，
 * 供 Tauri 以 Node 子进程方式启动（stdin/stdout JSON 行协议）。
 *
 * 与 build-main.mjs 相同的外部化策略：electron / node:* / 第三方原生依赖不打包，
 * 运行时由 Node 从 node_modules 解析（ssh2/mysql2/pg/oracledb 等带动态 require）。
 *
 * 用法：node scripts/build-sidecar.mjs
 *
 * @since 0.2.0
 */
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const external = ['electron', 'node:*'];
const alias = {
  '@': resolve(root, 'src'),
  '@shared': resolve(root, 'src/shared'),
  '@main': resolve(root, 'src/main'),
  '@renderer': resolve(root, 'src/renderer'),
};

await build({
  entryPoints: [resolve(root, 'src/main/sidecar.ts')],
  outfile: resolve(root, 'dist-sidecar/sidecar.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external,
  packages: 'external',
  alias,
  sourcemap: true,
  logLevel: 'info',
});

console.log('[build-sidecar] sidecar 已打包至 dist-sidecar/sidecar.cjs');
