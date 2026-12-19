#!/usr/bin/env node
/**
 * Sidecar 启动器（Tauri externalBin 入口）。
 *
 * 关键职责：在加载 sidecar bundle **之前**设置 DATAROOST_TRANSPORT=sidecar，
 * 保证 transport.ts / electron-shim.ts 在模块初始化时读到正确模式。
 * （ESM import 会提升，必须在 bundle 外用 CJS runner 先设环境变量。）
 *
 * 用法：
 *   开发：node scripts/sidecar-runner.cjs
 *   打包：由 Tauri externalBin 以 node-sidecar 名称启动
 */
process.env.DATAROOST_TRANSPORT = 'sidecar';

const path = require('node:path');
const bundle = path.resolve(__dirname, '..', 'dist-sidecar', 'sidecar.cjs');
require(bundle);
