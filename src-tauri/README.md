# DataRoost Tauri 换壳 PoC（深度①：Tauri 2 + Node sidecar）

> 目标：验证「保留 React 前端 + Node 后端逻辑，只换外壳」能否把包体从 ~100MB 降到 ~35–45MB。
> 完整方案见 `docs/tauri-shell-migration-plan.md`。本目录是**可编译骨架**，代码已就位，等待本机 Rust 环境验证。

## 已完成的改造（纯 TypeScript，已通过 typecheck + build）

| 层 | 文件 | 状态 |
|---|---|---|
| 传输层抽象 | `src/main/ipc/transport.ts` | ✅ electron/sidecar 双模式，业务 handler 不改 |
| 分发器 | `src/main/ipc/_shared.ts` | ✅ 走 transport |
| 事件推送统一 | ai/terminal/transfer/data-transfer/misc + sync/ssh-input/auto-update | ✅ 11 处推送改 `pushToRenderer` |
| Electron API 垫片 | `src/main/electron-shim.ts` | ✅ app.getPath/shell/safeStorage 纯 Node 等价物 |
| 存储 service 迁移 | connection-store/snippet/history/audit/script/sync | ✅ import 改从 shim |
| Sidecar 入口 | `src/main/sidecar.ts` + `scripts/build-sidecar.mjs` + `scripts/sidecar-runner.cjs` | ✅ stdin/stdout JSON 行协议，**实测注册 169 handler、4 个真实请求全成功** |
| 前端桥接层 | `src/renderer/tauri-bridge.ts` + `bridge-map.ts` | ✅ Proxy 动态生成 185 方法，三环境自适应 |
| Tauri 骨架 | `src-tauri/`（本目录） | ✅ Rust 侧 `call` 命令 + sidecar spawn + 事件泵 |
| 构建脚本 | `package.json` 新增 tauri/sidecar 脚本 | ✅ |

**实测结论**（2026-12-19， Node 20 / Rust 1.100.1）：
- sidecar 独立启动后注册 169 个 handler，`app:version`/`app:platform`/`connection:list`（真实读到 16 个连接）/`prefs:get` 全部成功；stdout 为纯 JSON 协议帧，日志走 stderr。
- **Tauri 窗口已成功拉起**：`cargo check` 干净通过，`tauri dev` 首次全量编译（365 crate）后主进程 + sidecar 均存活，日志见 `/tmp/dataroost-tauri.log`。

**跑通时修复的 4 个问题**（首次编译/运行暴露）：
1. `tauri.conf.json` 去掉 `devUrl`（指向不存在的 1420 端口会白屏），改为加载静态 `../dist`。
2. 去掉 `externalBin: binaries/node-sidecar`（文件不存在，`tauri-build` 强校验失败）；PoC 用 `node + sidecar-runner.cjs` 方案。
3. `sidecar.rs` 用 `option_env!("CARGO_MANIFEST_DIR")` 替代运行时 `std::env::var`（后者运行时拿不到，找不到 runner）。
4. `commands.rs` 的 `open_dialog` 改用 `blocking_pick_file/pick_folder/save_file`（tauri-plugin-dialog 2.9 把回调式替代了 await 式）。
5. 新增 `capabilities/default.json`（授权 core/dialog/shell，否则前端 invoke 全被拒）；`app.withGlobalTauri=true`（注入 `window.__TAURI__`，bridge 依赖它）。
6. **黑屏根因**：`api.ts` 的 `withDangerousGuard()` 用 `{ ...base }` 展开 host，而 Tauri host 是 Proxy（方法由 get 陷阱动态生成、无 ownKeys），展开后变空对象 → `api.getVersion is not a function` 抛错中断 React 挂载。改为 `new Proxy(base, {get})` 只覆盖 runSql/runScript、其余透传。`main.tsx` 的 `notifyReady()` 也从 `window.dataroost` 改用统一 `api`。
7. **macOS 界面像 Windows**：`commands.rs::get_platform()` 返回 Rust 的 `std::env::consts::OS`（macOS 上是 `macos`），而前端 `TitleBar` 按 Electron 的 `darwin` 判断 → 误走 Windows 分支画出方形最小化/最大化/关闭按钮 + Logo + 双击最大化。改为映射成 Electron 取值（`macos→darwin`、`windows→win32`）。同时新增 `tauri.macos.conf.json` 平台专属配置：`decorations:true` + `titleBarStyle:Overlay` + `hiddenTitle:true` + `trafficLightPosition:{x:13,y:20}`，等价 Electron 的 `hiddenInset`，让 macOS 用原生红黄绿交通灯 + 圆角阴影；Windows/Linux 仍走主配置的 `decorations:false` 自绘按钮。字体栈本就是 `-apple-system/PingFang SC` 优先，无需改。
8. **连接状态卡在"连接中"**：后端 `pushToRenderer(CONNECTION_STATUS, {id,status})` 推的是单对象，Electron preload 会解包成 `cb(p.id, p.status)` 两个参数；但 Tauri bridge 只在 payload 带 `__args` 时展开（后端从不写 `__args`，是死代码），走 `cb(p)` 单参数 → `setStatus(对象, undefined)` 失效。在 `tauri-bridge.ts` 加 `EVENT_UNPACK` 映射，按方法名复刻 preload 的 4 个多参数事件（`onTerminalData`/`onTerminalClosed`/`onAiChunk`/`onConnectionStatus`），其余保持 `cb(p)`。
9. **direct 启动白屏（纯白无 CSS）**：Tauri build 把 frontendDist **静态烤进二进制**（`target/debug/build/dataroost/*/out/tauri-codegen-assets/`）。在反复 build/kill 期间编译的二进制烤入了残缺 dist 快照，之后只 `npm run build` 重建 dist、没重编二进制 → direct 启动加载的是坏快照 → 白屏。**铁律：改了任何前端代码后，必须 `cargo build` 重新编译，光 build 前端不够**。`tauri dev` 会自动重编所以正常，direct 启动二进制必须手动重编。验证方法：`strings target/debug/dataroost | grep index-` 应含 dist/index.html 的当前 hash。

## 本机需要准备的（1 次性）

1. **安装 Rust 工具链**（推荐官方脚本 + 清华镜像，绕开 brew 首次 auto-update 卡 GitHub 的坑）：
   ```bash
   export RUSTUP_DIST_SERVER=https://mirrors.tuna.tsinghua.edu.cn/rustup
   export RUSTUP_UPDATE_ROOT=https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
   # 重开终端
   rustc --version && cargo --version
   ```
2. **Tauri CLI**：已加入 devDependencies（`@tauri-apps/cli@2`），`npm install` 后 `node_modules/.bin/tauri` 可用。

## 跑 PoC（装好 Rust 后）

```bash
# 1. 构建前端 + sidecar
npm run build && npm run build:sidecar

# 2. 单独验证 sidecar（可选，不依赖 Rust）
npm run sidecar:dev
# 另开终端发请求测试（见 docs 的验收脚本）

# 3. 启动 Tauri 窗口（加载现有 dist/，拉起 sidecar）
npm run tauri:dev
```

## PoC 验收标准（Go / No-Go）

| # | 验证项 | 通过标准 |
|---|---|---|
| P0-1 | 现有 `dist/` 在 Tauri 窗口加载 | React 界面完整、主题/布局与 Electron 一致 |
| P0-2 | 3 个代表方法 | `listConnections`（普通查询）、终端输出（流式）、`openDialog`（对话框）跑通 |
| P0-3 | sidecar 打包与跨端启动 | externalBin 随包分发，macOS/Windows 可启动，Oracle/SSH 驱动可用 |
| P0-4 | 高频推送性能 | 终端连续输出无卡顿/丢帧 |
| P0-5 | 包体 | 未压缩安装包 ≤ 50MB |

## 已知待补项（PoC 通过后再做）

1. **剪贴板文件读取**（`clipboard-files.ts`）：深度依赖 electron clipboard 二进制格式，sidecar 下目前返回空数组 → SFTP 粘贴上传文件需改用 Tauri 原生剪贴板 API 重写。
2. **凭据加密**（`vault.ts`）：sidecar 下暂降级为明文（告警），生产化需接 macOS `security` / libsecret / DPAPI。
3. **自动更新**：`electron-updater` 不可用，需换 `@tauri-apps/plugin-updater` + 签名清单。
4. **窗口类方法**：`openSshWindow`（新开终端窗口）、`setNativeBackgroundColor`、`setZoomFactor` 已部分处理，需在 Tauri 侧补齐完整语义。
5. ~~**Sidecar 打包分发**~~ ✅ **已完成（3.0.0）**：`scripts/prepare-tauri-runtime.mjs` 在 CI 打包前下载对应平台 Node 运行时（v20.18.1，按 `darwin-arm64/darwin-x64/win32-x64/linux-x64` 命名）+ 复制 12MB 生产依赖闭包 + sidecar.cjs 到 `src-tauri/runtime/`（gitignore）。`tauri.conf.json` 用 `resources: {runtime: runtime}` 整体打进 `$RESOURCE/runtime/`，`sidecar.rs::resolve_sidecar()` 打包后从 `resource_dir()/runtime/` 定位 Node + sidecar.cjs，并注入 `DATAROOST_VERSION` 保证 app:version 正确。实测打包启动命令 `runtime/node-<plat> runtime/sidecar.cjs` 注册 169 handler、app:version/connection:list 全通。
6. **Rust 命令签名**：`open_dialog` 的 DialogExt builder 方法在不同 tauri-plugin-dialog 小版本签名略有差异，若编译报错按本机版本微调。

## 打包与发布（3.0.0 起）

`.github/workflows/build.yml` 已从 electron-builder 全面切换到 **Tauri 2**：

- 三平台（macOS x64+arm64 / Windows x64 / Linux x64）各自 `prepare:runtime` → `tauri build`。
- **macOS“已损坏”修复**：build 后对 `.app` 做 `xattr -cr` + `codesign --force --deep --sign -`（ad-hoc），再用 hdiutil 重打包 DMG。消除 Gatekeeper 的“已损坏”提示；首次打开仍需右键→打开（未做 Developer ID 公证，如需双击直接打开需提供 Apple 证书 + 公证）。
- 产物发布到 GitHub Release（tag 走正式版，分支走 continuous 预发布）。
- 包体实测待 CI 首跑确认：预估 50–60MB（Node 运行时 ~40MB 压缩 + 依赖 12MB + Tauri 壳），比 Electron 100MB+ 小约一半。

**本地手动打包**（需 Rust + 对应平台 Node）：
```bash
npm ci && npm run build && npm run build:sidecar
npm run prepare:runtime -- darwin-arm64   # 按目标平台
npx tauri build --target aarch64-apple-darwin
```

## 目录结构

```
src-tauri/
├── Cargo.toml              # Rust 依赖（tauri 2 + dialog/shell 插件）
├── tauri.conf.json         # 前端指向 ../dist，resources=runtime（Node+sidecar.cjs+依赖）
├── build.rs                # tauri-build
├── icons/                  # 从 build/ 复制的图标
└── src/
    ├── main.rs             # 入口
    ├── lib.rs              # Builder 装配 + 命令注册
    ├── sidecar.rs          # sidecar 进程管理 + 事件泵（核心）
    └── commands.rs         # call / window_control / get_platform / open_dialog
```
