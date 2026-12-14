use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

use crate::daemon::{self, DaemonManager};
use crate::AppState;

/// 创建系统托盘图标与菜单。
///
/// 菜单项：
/// - 显示主窗口
/// - 在浏览器中打开
/// - 重启本地引擎
/// - 打开数据目录
/// - 退出 Nexus Agent（优雅停机后真正退出）
pub fn init(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let browser = MenuItem::with_id(app, "browser", "在浏览器中打开", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "重启本地引擎", true, None::<&str>)?;
    let data_dir = MenuItem::with_id(app, "data-dir", "打开数据目录", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Nexus Agent", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show, &browser, &restart, &data_dir, &separator, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("nexus-agent")
        .tooltip("Nexus Agent")
        .menu(&menu)
        .on_menu_event(handle_menu_event);

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

/// 托盘菜单事件分发。
fn handle_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id.as_ref() {
        "show" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        "browser" => {
            let url = {
                let state = app.state::<AppState>();
                let manager = lock_manager(&state.daemon);
                manager.daemon_url()
            };
            if let Some(url) = url {
                // 去掉令牌片段再交给浏览器，避免令牌出现在浏览器历史记录里。
                let clean = url.split('#').next().unwrap_or(&url).to_string();
                if let Err(err) = daemon::open_with_system(&clean) {
                    eprintln!("[nexus-desktop] 在浏览器中打开失败：{err}");
                }
            }
        }
        "restart" => {
            let state = app.state::<AppState>();
            let daemon = state.daemon.clone();
            // 线程需要 'static 生命周期，因此这里克隆一份 AppHandle。
            let handle = app.clone();
            std::thread::spawn(move || {
                let result = {
                    let mut manager = lock_manager(&daemon);
                    manager.restart()
                };
                if let Ok(url) = result {
                    if let (Some(window), Ok(parsed)) = (
                        handle.get_webview_window("main"),
                        tauri::Url::parse(&url),
                    ) {
                        let _ = window.navigate(parsed);
                        let _ = window.show();
                    }
                }
            });
        }
        "data-dir" => {
            let state = app.state::<AppState>();
            let root = lock_manager(&state.daemon).state_root().to_path_buf();
            if let Err(err) = daemon::open_with_system(&root.to_string_lossy()) {
                eprintln!("[nexus-desktop] 打开数据目录失败：{err}");
            }
        }
        "quit" => {
            let state = app.state::<AppState>();
            state.quitting.store(true, Ordering::SeqCst);
            {
                let mut manager = lock_manager(&state.daemon);
                manager.shutdown();
            }
            app.exit(0);
        }
        _ => {}
    }
}

/// 获取管理器锁（忽略中毒的锁，直接取回内部数据）。
fn lock_manager(daemon: &Arc<Mutex<DaemonManager>>) -> std::sync::MutexGuard<'_, DaemonManager> {
    match daemon.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}
