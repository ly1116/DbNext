# DataRoost 用 Rust 重写 · 评估方案

> 评估日期：2026-12-17
> 评估对象：DbNext / DataRoost v0.2.1（Electron + React + TypeScript 桌面数据库客户端）
> 结论先行：**不建议推倒重写**。推荐「方案 B：Tauri 2 + Rust 核心 + 保留 React UI」的渐进路径；纯 Rust GUI 重写投入产出比最低。

---

## 1. 现状基线

| 维度 | 现状 | 数据 |
|---|---|---|
| 代码规模 | TS/TSX 共 206 个文件 | 约 54,139 行 |
| ├─ 主进程 | `src/main`，28 个 service 模块 | 13,143 行 |
| ├─ 渲染层 | `src/renderer`，16 个 screen | 38,558 行 |
| └─ 共享层 | `src/shared` 类型定义 | 2,438 行 |
| 宿主 | Electron 31 + electron-builder + electron-updater | 安装包 80–200 MB，空闲内存 150–400 MB |
| UI 栈 | React 18 + Tailwind + radix-ui + shadcn 风格 + Zustand | — |
| 关键组件 | Monaco 编辑器、`@tanstack/react-virtual` 虚拟表格、xterm 终端 | 均为 Web 生态深度依赖 |
| 数据库驱动 | `pg` / `mysql2` / `oracledb` / `ioredis` | 四方言 + Vastbase/openGauss 兼容层 |
| 网络/运维 | `ssh2`（SSH/SFTP/TOTP/终端）、Nacos Open API、AI(openai SDK) | — |

**关键判断**：3.9 万行渲染层是这个产品最难复刻的资产（虚拟表格、内联编辑、复制粘贴、Monaco、二次确认、精致主题令牌）。任何「连 UI 一起重写」的方案都要先偿还这笔债。

---

## 2. 三条路径对比

| 方案 | 做法 | UI 代价 | 周期（估） | 风险 | 收益 |
|---|---|---|---|---|---|
| **A 纯 Rust GUI** | GPUI/egui/iced 全栈重写 | 3.9 万行全部重写 | 12–18 月 | 🔴 极高 | 包体最小、性能最强，但功能长期倒退 |
| **B Tauri 2 渐进（推荐）** | 保留 React UI，主进程逻辑迁 Rust，WebView 宿主换 Tauri | 前端基本不动 | 6–9 月（可分阶段） | 🟡 可控 | 包体 ~10 MB、内存降约 60%、安全模型提升 |
| **C 不重写** | 保持 Electron，做局部优化 | 无 | 0 | 🟢 无 | 收益受框架天花板限制 |

### 为什么不是 A
- GUI 框架成熟度：egui/iced/GPUI 在 2026 年仍偏「内部工具/编辑器」，`GPUI 仍 pre-1.0`、`iced 0.14`、`Blitz/Dioxus Native 标实验`。要做 DBeaver/Navicat 级 polished UI 且可访问性/IME 完善，WebView 路线明显更稳。
- Monaco、虚拟表格、xterm 无等价 Rust 组件，等于自研或倒退。
- 团队是 Java 背景引入 Rust，同时重写 UI = 双重学习曲线。

### 为什么是 B
- Tauri 2.12.x 已是稳定线（3.0 仍在 alpha，不采用），生产可用；前端几乎零改动即可复用。
- 收益可量化：安装包 10 MB 级 vs 80–200 MB；空闲内存 30–100 MB vs 150–400 MB；冷启动约为 Electron 的 1/4。
- 可分阶段、可回滚：先把性能/安全敏感的后端服务逐个迁 Rust，UI 全程可用。

### 为什么保留 C 作为对照
- 如果重写的真实动机只是「体积大/内存高」，方案 C + 换 Tauri 壳（仅此一步）就能拿到大部分收益，不必动 1.3 万行主进程。这其实是方案 B 的最小子集。

---

## 3. Rust 技术栈映射

| 现有模块 | 现状依赖 | Rust 对应 | 成熟度（2026） | 风险 |
|---|---|---|---|---|
| 宿主/打包/更新 | Electron, electron-builder, updater | Tauri 2.12 + tauri-updater | 稳定 | 🟡 三平台 WebView 差异（Linux WebKitGTK 需单独测） |
| PostgreSQL / Vastbase / openGauss | `pg` | `sqlx` 0.9（纯 Rust）或 `tokio-postgres` 0.7 | 成熟 | 🟡 Vastbase 需实测 wire 协议兼容；现有降级 SQL 逻辑可平移 |
| MySQL | `mysql2` | `sqlx` MySQL driver / `mysql_async` | 成熟 | 🟢 低 |
| Oracle | `oracledb` 6 | `oracledb`（Oracle 官方纯 Rust thin driver） | 🔴 **26.0.0-beta，pre-release** | 🔴 API beta 间会变；缺 wallet/NNE/取消执行/批错误等能力 |
| Redis | `ioredis` | `fred` / `redis-rs` | 成熟 | 🟢 低 |
| SSH / SFTP / 终端 / 分片上传 | `ssh2` | `russh` 0.66 | 活跃但 🔴 **pre-1.0，历史有 CVE** | 🟡 需 pin 版本、跟 CVE；SFTP offset 写需实测 |
| AI | `openai` SDK | `async-openai` / `reqwest` + serde | 成熟 | 🟢 低 |
| 代码编辑器 | Monaco | 保留（Tauri WebView 内可直接用） | — | 🟡 资源打包路径需调整 |
| 虚拟表格/内联编辑 | `@tanstack/react-table` + virtual | 保留 | — | 🟢 前端不动即无风险 |
| 剪贴板/原生菜单/托盘 | Electron API | Tauri 插件（clipboard/tray/menu/shell） | 可用 | 🟡 部分能力需自己写 command |
| Nacos / 数据传输 / 对比 / dump / monitor / audit | 纯 TS 业务逻辑 | 按上面驱动 + `tokio`/`serde` 重写 | — | 🟡 约 1.3 万行逻辑平移 |

**最硬的两个约束**：
1. **Oracle 驱动尚未稳定**——官方 rust-oracledb 仍是 beta，部分企业特性缺失。若 Oracle 是主战场之一，建议长期保留 Node/原生实现或延后该方言迁移。
2. **russh 处于快节奏 pre-1.0**（约两周一个版本，历史版本有 CVE 记录），SFTP 分片并发上传需自建验证。

---

## 4. 关键收益（B 方案实测参考，非本项目基准）

| 维度 | Electron | Tauri 2 | 说明 |
|---|---|---|---|
| 安装包 | 80–200 MB | 3–10 MB | 不打包 Chromium |
| 空闲内存 | 150–400 MB | 30–100 MB | 用系统 WebView |
| 冷启动 | 基准 | 约 1/4 | WebView 常驻 |
| 安全模型 | 需手动配置 | deny-by-default capability | 前端默认无系统权限 |
| 更新包体 | 大 | 小 | 只更新应用代码 |
| 移动端 | 不支持 | iOS/Android 构建目标 | 未来可扩展 |

> 注：以上为公开独立测试的常见区间，具体数值需以本项目 PoC 实测为准。

---

## 5. 工作量估算（B 方案，单人全职）

| 阶段 | 内容 | 估算 | 说明 |
|---|---|---|---|
| P0 可行性 PoC | Tauri 壳 + 四方言连通 + SFTP 分片上传 + Monaco/虚拟表格加载 | 3–4 周 | 先验证硬约束，再决定 Go/No-Go |
| P1 宿主替换 | Electron → Tauri，IPC 桥接（保留 TS 主进程） | 4–6 周 | 先把壳换掉，UI 与逻辑不动 |
| P2 后端分方言迁移 | PG/Vastbase → MySQL → Redis → Oracle（按风险递增，Oracle 可留最后） | 12–16 周 | 28 个 service 分批迁 |
| P3 网络/运维迁移 | SSH/SFTP/终端/分片上传/Nacos/AI | 8–10 周 | russh 需充分测试 |
| P4 收尾 | 更新/签名/打包/回归/文档 | 4–6 周 | 三平台 CI |
| **合计** | — | **约 6–9 个月** | 可分阶段交付，每阶段可独立上线 |

方案 A 纯 Rust GUI：在上述基础上再加 8–12 个月的 UI 重写，合计约 12–18 个月，且功能长期落后于现状。

---

## 6. 分阶段路线图（Mermaid）

```mermaid
flowchart LR
  P0[P0 可行性 PoC<br/>3-4 周] --> G{Go / No-Go<br/>硬约束验证}
  G -- 通过 --> P1[P1 宿主替换<br/>Electron→Tauri<br/>4-6 周]
  G -- 不通过 --> C[维持方案 C<br/>局部优化]
  P1 --> P2[P2 后端迁移<br/>PG→MySQL→Redis→Oracle<br/>12-16 周]
  P2 --> P3[P3 网络运维迁移<br/>SSH/SFTP/Nacos/AI<br/>8-10 周]
  P3 --> P4[P4 收尾<br/>更新/签名/CI<br/>4-6 周]
  P4 --> DONE[双栈并行 → 下线 Electron]
```

**Go/No-Go 门槛（P0 结束必须回答）**：
1. Vastbase/openGauss 能否用 sqlx 走 PostgreSQL wire 协议稳定连接并通过现有兼容 SQL？
2. Oracle 官方 beta 驱动能否覆盖实际使用的连接/查询/LOB/批量能力（尤其 wallet/NNE 若在用的话）？
3. russh 能否稳定实现现有 SFTP 分片并发上传（offset 写 + rename + stat 校验）？
4. Monaco 与虚拟表格在 Tauri WebView（含 Linux WebKitGTK）中能否正常加载与运行？

任一不通过 → 该方言/能力保留 Node 实现或退回方案 C，避免「半吊子重写」。

---

## 7. 决策建议

**推荐：方案 B，但按「先壳后核、方言分级、可回退」执行。**

1. **第一步只做 PoC**（3–4 周），不写任何生产代码，只回答第 6 节四个问题。这一步决定整个方案是否成立。
2. **宿主先换、逻辑后迁**：先把 Electron 换成 Tauri（P1），UI 与主进程 TS 逻辑原样保留，先拿到体积/内存/安全收益并让用户验证稳定性。
3. **方言按风险递增迁移**：PG/Vastbase → MySQL → Redis → 最后 Oracle。Oracle 因官方驱动仍是 beta，可长期保留 Node 侧实现，或不迁。
4. **保留双栈回退能力**：每个 service 迁移后用同一套集成测试对比新旧输出，确认无误再删旧实现。
5. **团队成本要正视**：Java 背景团队引入 Rust 需 3–6 个月学习曲线，P0/P1 阶段应安排专项学习与方法 Pair。

**什么时候选 A（纯 Rust GUI）**：只有当产品明确要求极致性能/极小体积、且愿意接受 UI 功能长期落后一年以上时才成立。当前阶段不成立。

**什么时候选 C（不重写）**：如果真实动机只是「安装包太大/内存太高」，先只做 Tauri 宿主替换（P1 单步）即可，不必迁 1.3 万行主进程——这是成本最低、收益最直接的路径。

---

## 8. 下一步

如果你想推进，我可以直接从 **P0 PoC** 开始：搭一个最小 Tauri 2 工程，验证四方言连接、SFTP 分片上传、Monaco 与虚拟表格加载，用实测结果替换本文档中的估算区间。告诉我是否开工即可。
