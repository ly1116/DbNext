mod sidecar;
mod commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // 应用启动时拉起 Node sidecar，并从 sidecar 的 stdout 泵事件到前端
            let handle = app.handle().clone();
            sidecar::start(handle)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::call,
            commands::window_control,
            commands::get_platform,
            commands::renderer_ready,
            commands::open_dialog,
        ])
        .on_window_event(|window, event| {
            // 主窗口关闭时结束 sidecar，避免孤儿进程
            if let tauri::WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    sidecar::stop();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running DataRoost (Tauri)");
}
