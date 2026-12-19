//! Tauri 命令（前端唯一入口）。
//!
//! `call` 是核心：前端 api.ts 把所有方法打包成 {channel, args} 发来，
//! 这里原样转给 Node sidecar，再把结果同步返回。Rust 侧不需要知道任何业务语义。

use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::sidecar;

/// 通用调用：转发到 sidecar。
/// 返回 {ok, data, error} 由前端 tauri-bridge 解析。
#[tauri::command]
pub async fn call(channel: String, args: Vec<Value>) -> Value {
    match sidecar::call(&channel, args) {
        Ok(data) => serde_json::json!({ "ok": true, "data": data }),
        Err(error) => serde_json::json!({ "ok": false, "error": error }),
    }
}

/// 窗口控制：minimize / maximize / close（对应 Electron 的 window:control）
#[tauri::command]
pub async fn window_control(window: WebviewWindow, action: String) {
    match action.as_str() {
        "minimize" => { let _ = window.minimize(); }
        "maximize" => {
            let _ = if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            };
        }
        "close" => { let _ = window.close(); }
        _ => {}
    }
}

/// 平台（对应 Electron 的 app:platform）
///
/// 必须与 Electron 的 `process.platform` 取值保持一致，否则前端按 `darwin`
/// 判断 macOS 的分支会失效，误走 Windows 窗口按钮逻辑。
/// Rust 的 `std::env::consts::OS` 在 macOS 上是 `macos`、Windows 上是 `windows`，
/// 这里统一映射成 Electron 的取值。
#[tauri::command]
pub fn get_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// 渲染首屏就绪后显示窗口（对应 Electron 的 notifyRendererReady）
#[tauri::command]
pub async fn renderer_ready(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// 文件选择对话框（对应 Electron 的 dialog:open）。
/// opts.kind: file | folder | save；返回选中路径或 null。
/// 注意：DialogExt 的 builder 方法在不同 Tauri 2 小版本签名略有差异，
/// 若编译报错请按本机 tauri-plugin-dialog 版本微调（见 README 说明）。
#[tauri::command]
pub async fn open_dialog(app: AppHandle, opts: Value) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let kind = opts.get("kind").and_then(|v| v.as_str()).unwrap_or("file");
    // tauri-plugin-dialog 2.9 起 pick_file/pick_folder/save_file 改为回调式，
    // 在 async command 中用配套的 blocking_* 版本（运行在 tauri 的异步线程池，不阻塞主线程）。
    let result = match kind {
        "save" => app.dialog().file().blocking_save_file(),
        "folder" => app.dialog().file().blocking_pick_folder(),
        _ => app.dialog().file().blocking_pick_file(),
    };
    // opts.title / defaultPath 的透传留作后续细化（PoC 阶段验证对话框能弹出即可）
    result.map(|p| p.to_string())
}
