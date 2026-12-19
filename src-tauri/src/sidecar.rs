//! Node sidecar 进程管理。
//!
//! - 启动时 spawn `node-sidecar`（Tauri externalBin，随包分发）。
//! - 后台线程读 sidecar stdout 的 JSON 行：
//!   - 响应帧 `{id, ok, data?, error?}` → 按 id 找回等待中的 oneshot 发送方；
//!   - 事件帧 `{__evt, payload}` → 通过 Tauri emit 推给所有前端窗口；
//!   - 就绪帧 `{__ready}` → 记录日志。
//! - `call()` 分配自增 id，注册 oneshot，向 stdin 写请求，await 响应。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

/// 全局 sidecar 状态
struct Sidecar {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    /// id -> 响应发送方（oneshot 用 mpsc 单元素通道模拟）
    pending: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    next_id: AtomicU64,
    app: Mutex<Option<AppHandle>>,
}

static SIDECAR: OnceLock<Sidecar> = OnceLock::new();

fn state() -> &'static Sidecar {
    SIDECAR.get_or_init(|| Sidecar {
        child: Mutex::new(None),
        stdin: Mutex::new(None),
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
        app: Mutex::new(None),
    })
}

/// 定位 sidecar 可执行文件（返回：node 程序路径 + 传给它的参数）。
///
/// 两种模式：
/// - 开发期：项目根 `scripts/sidecar-runner.cjs` 存在 → 用系统 `node` + runner（runner 负责
///   设 DATAROOST_TRANSPORT 并加载 dist-sidecar/sidecar.cjs）。
/// - 打包后：runner 不存在 → 从 `resource_dir()/runtime/` 找随包的 Node 二进制 + sidecar.cjs。
///   Node 二进制按平台命名（node-darwin-arm64 / node-win32-x64.exe / ...），由
///   scripts/prepare-tauri-runtime.mjs 在 CI 打包前下载好并随包分发。
fn resolve_sidecar(app: &AppHandle) -> (std::path::PathBuf, Vec<String>) {
    // 开发期：编译期烤入的 manifest 路径，检查 runner 是否存在
    let manifest = option_env!("CARGO_MANIFEST_DIR").unwrap_or("");
    let dev_runner = std::path::PathBuf::from(manifest)
        .join("..")
        .join("scripts")
        .join("sidecar-runner.cjs");
    if dev_runner.exists() {
        return (
            std::path::PathBuf::from("node"),
            vec![dev_runner.to_string_lossy().into_owned()],
        );
    }

    // 打包后：resource_dir/runtime/ 下的 Node + sidecar.cjs
    let runtime = app
        .path()
        .resource_dir()
        .map(|p| p.join("runtime"))
        .unwrap_or_default();
    let node_name = if cfg!(target_os = "windows") {
        "node-win32-x64.exe"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "node-darwin-arm64"
        } else {
            "node-darwin-x64"
        }
    } else {
        "node-linux-x64"
    };
    let node = runtime.join(node_name);
    let sidecar_js = runtime.join("sidecar.cjs");
    // 直接把 sidecar.cjs 作为 Node 的入口脚本；DATAROOST_TRANSPORT 由下方 env() 设置，
    // 无需 runner（runner 仅在开发期用来设置环境变量，打包期 env 已显式传）。
    (
        node,
        vec![sidecar_js.to_string_lossy().into_owned()],
    )
}

/// 启动 sidecar + 事件泵线程
pub fn start(app: AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    *state().app.lock().unwrap() = Some(app.clone());
    let (program, args) = resolve_sidecar(&app);
    // 把 Tauri 侧的应用版本注入 sidecar：electron-shim 的 getVersion() 读
    // DATAROOST_VERSION，否则打包后 app:version 会返回占位的 "0.0.0"。
    let app_version = app.package_info().version.to_string();
    let mut child = Command::new(&program)
        .args(&args)
        .env("DATAROOST_TRANSPORT", "sidecar")
        .env("DATAROOST_VERSION", app_version)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;

    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    *state().stdin.lock().unwrap() = Some(stdin);
    *state().child.lock().unwrap() = Some(child);

    // 事件泵：读 stdout 每一行
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break,
            };
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue, // 忽略非 JSON 行（日志兜底）
            };
            if msg.get("__ready").is_some() {
                continue;
            }
            if let Some(channel) = msg.get("__evt").and_then(|v| v.as_str()) {
                // 事件：emit 给前端
                if let Some(app) = state().app.lock().unwrap().as_ref() {
                    let payload = msg.get("payload").cloned().unwrap_or(json!(null));
                    let _ = app.emit(channel, payload);
                }
                continue;
            }
            if let Some(id) = msg.get("id").and_then(|v| v.as_u64()) {
                // 响应：路由给等待者
                if let Some(tx) = state().pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(msg);
                }
            }
        }
        // stdout 关闭：清理所有等待者
        state().pending.lock().unwrap().clear();
    });

    Ok(())
}

/// 向 sidecar 发一个 call 请求并等待响应
pub fn call(channel: &str, args: Vec<Value>) -> Result<Value, String> {
    let id = state().next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<Value>();
    state().pending.lock().unwrap().insert(id, tx);

    let frame = json!({ "id": id, "method": channel, "args": args }).to_string() + "\n";
    {
        let mut guard = state().stdin.lock().unwrap();
        let stdin = guard.as_mut().ok_or("sidecar 未启动")?;
        stdin.write_all(frame.as_bytes()).map_err(|e| e.to_string())?;
        stdin.flush().map_err(|e| e.to_string())?;
    }

    // 等待响应（sidecar 异常退出时 rx 会断开）
    let resp = rx.recv_timeout(Duration::from_secs(120)).map_err(|_| {
        state().pending.lock().unwrap().remove(&id);
        "sidecar 响应超时或已退出".to_string()
    })?;

    let ok = resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if ok {
        Ok(resp.get("data").cloned().unwrap_or(json!(null)))
    } else {
        let error = resp.get("error").and_then(|v| v.as_str()).unwrap_or("unknown error").to_string();
        Err(error)
    }
}

/// 结束 sidecar
pub fn stop() {
    if let Some(mut child) = state().child.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}
