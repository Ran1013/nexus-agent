use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::Manager;

pub mod daemon;
pub mod path_env;
pub mod tray;

use daemon::{DaemonManager, DaemonStatus};

/// 应用级共享状态。
pub struct AppState {
    /// 本地引擎管理器（守护进程复用 / 拉起 / 停机）。
    pub daemon: Arc<Mutex<DaemonManager>>,
    /// 是否处于「真正退出」流程（关闭窗口时不再隐藏到托盘）。
    pub quitting: Arc<AtomicBool>,
}

/// 启动状态（供启动过渡页轮询）。
#[derive(Serialize, Clone)]
pub struct BootstrapStatus {
    /// `starting` | `ready` | `error`
    pub status: String,
    /// 面向用户的中文说明。
    pub message: String,
    /// 就绪后的本地引擎地址（含令牌）。
    pub url: Option<String>,
}

/// 把内部状态转换成对外视图。
fn bootstrap_status(manager: &DaemonManager) -> BootstrapStatus {
    match manager.status() {
        DaemonStatus::Starting => BootstrapStatus {
            status: "starting".to_string(),
            message: "正在启动本地引擎…".to_string(),
            url: None,
        },
        DaemonStatus::Ready => BootstrapStatus {
            status: "ready".to_string(),
            message: "本地引擎已就绪".to_string(),
            url: manager.daemon_url(),
        },
        DaemonStatus::Error(message) => BootstrapStatus {
            status: "error".to_string(),
            message,
            url: None,
        },
    }
}

/// 主窗口跳转到本地引擎地址。
fn navigate(handle: &tauri::AppHandle, url: &str) {
    if let Some(window) = handle.get_webview_window("main") {
        let parsed = match tauri::Url::parse(url) {
            Ok(parsed) => parsed,
            Err(err) => {
                eprintln!("[nexus-desktop] 本地引擎地址无效：{err}");
                return;
            }
        };
        if let Err(err) = window.navigate(parsed) {
            eprintln!("[nexus-desktop] 跳转本地引擎失败：{err}");
            return;
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 后台启动本地引擎并跳转主窗口。
fn bootstrap(handle: tauri::AppHandle, daemon: Arc<Mutex<DaemonManager>>) {
    let result = {
        let mut manager = match daemon.lock() {
            Ok(manager) => manager,
            Err(poisoned) => poisoned.into_inner(),
        };
        manager.ensure_started()
    };
    match result {
        Ok(url) => navigate(&handle, &url),
        Err(message) => eprintln!("[nexus-desktop] {message}"),
    }
}

/// 读取启动状态（启动过渡页轮询）。
#[tauri::command]
fn get_bootstrap_status(state: tauri::State<'_, AppState>) -> BootstrapStatus {
    let manager = match state.daemon.lock() {
        Ok(manager) => manager,
        Err(poisoned) => poisoned.into_inner(),
    };
    bootstrap_status(&manager)
}

/// 重新尝试启动本地引擎。
#[tauri::command]
fn retry_start_daemon(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> BootstrapStatus {
    let daemon = state.daemon.clone();
    let handle = app.clone();
    std::thread::spawn(move || bootstrap(handle, daemon));
    let manager = match state.daemon.lock() {
        Ok(manager) => manager,
        Err(poisoned) => poisoned.into_inner(),
    };
    bootstrap_status(&manager)
}

/// 本地引擎地址（未就绪时为 None）。
#[tauri::command]
fn get_daemon_url(state: tauri::State<'_, AppState>) -> Option<String> {
    let manager = match state.daemon.lock() {
        Ok(manager) => manager,
        Err(poisoned) => poisoned.into_inner(),
    };
    manager.daemon_url()
}

/// 应用入口。
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_status,
            retry_start_daemon,
            get_daemon_url
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let resource_dir = app.path().resource_dir().ok();
            let static_dir = daemon::resolve_static_dir(resource_dir);
            let state_root = DaemonManager::resolve_state_root();

            let daemon = Arc::new(Mutex::new(DaemonManager::new(state_root, static_dir)));
            let quitting = Arc::new(AtomicBool::new(false));
            app.manage(AppState {
                daemon: daemon.clone(),
                quitting: quitting.clone(),
            });

            // 关闭主窗口时默认最小化到托盘，保证 Cron 定时任务与飞书通道持续在线。
            if let Some(window) = app.get_webview_window("main") {
                let quitting = quitting.clone();
                let handle = handle.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        if quitting.load(Ordering::SeqCst) {
                            return;
                        }
                        api.prevent_close();
                        if let Some(main) = handle.get_webview_window("main") {
                            let _ = main.hide();
                        }
                    }
                });
            }

            tray::init(&handle)?;

            // 本地引擎在后台线程启动，避免阻塞窗口显示（启动页秒开）。
            let bg_handle = handle.clone();
            std::thread::spawn(move || bootstrap(bg_handle, daemon));

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Nexus Agent 桌面客户端构建失败")
        .run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = handle.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
                let mut manager = match state.daemon.lock() {
                    Ok(manager) => manager,
                    Err(poisoned) => poisoned.into_inner(),
                };
                manager.shutdown();
            }
        });
}
