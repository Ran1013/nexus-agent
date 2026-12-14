use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::path_env;

/// 守护进程就绪轮询间隔。
pub const POLL_INTERVAL: Duration = Duration::from_millis(150);
/// 守护进程就绪等待上限。
pub const READY_TIMEOUT: Duration = Duration::from_secs(15);
/// 优雅停机等待上限（超时后强制回收子进程）。
pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

/// Windows：禁止创建控制台窗口（CREATE_NO_WINDOW）。
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `daemon.json`（与 Node 侧 `@nexus/protocol` 的 `DaemonInfo` 对齐）。
#[derive(Debug, Clone, Deserialize)]
pub struct DaemonInfo {
    pub pid: u32,
    pub port: u16,
    pub token: String,
}

/// 守护进程运行状态。
#[derive(Clone, Debug)]
pub enum DaemonStatus {
    Starting,
    Ready,
    Error(String),
}

/// 守护进程管理器。
///
/// 职责：
/// - 复用已经在运行的守护进程（CLI / launchd / systemd 拉起的），此时 `owned = false`；
/// - 否则由桌面端拉起 Sidecar，此时 `owned = true`，退出时负责优雅停机；
/// - 绝不误杀外部已有的守护进程。
pub struct DaemonManager {
    state_root: PathBuf,
    static_dir: PathBuf,
    child: Option<Child>,
    owned: bool,
    port: Option<u16>,
    token: Option<String>,
    status: DaemonStatus,
}

impl DaemonManager {
    /// 创建管理器。
    pub fn new(state_root: PathBuf, static_dir: PathBuf) -> Self {
        Self {
            state_root,
            static_dir,
            child: None,
            owned: false,
            port: None,
            token: None,
            status: DaemonStatus::Starting,
        }
    }

    /// 解析状态根目录：`NEXUS_HOME` 优先，否则 `~/.nexus-agent`。
    pub fn resolve_state_root() -> PathBuf {
        if let Ok(explicit) = std::env::var("NEXUS_HOME") {
            if !explicit.trim().is_empty() {
                return PathBuf::from(explicit.trim());
            }
        }
        let home = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join(".nexus-agent")
    }

    pub fn state_root(&self) -> &Path {
        &self.state_root
    }

    pub fn status(&self) -> DaemonStatus {
        self.status.clone()
    }

    /// 本地引擎地址（含访问令牌），未就绪时返回 None。
    pub fn daemon_url(&self) -> Option<String> {
        let port = self.port?;
        let token = self.token.as_ref()?;
        Some(format!("http://127.0.0.1:{port}/#token={token}"))
    }

    fn daemon_file(&self) -> PathBuf {
        self.state_root.join("daemon.json")
    }

    fn stop_file(&self) -> PathBuf {
        self.state_root.join("daemon.stop")
    }

    /// 读取 `daemon.json`。
    pub fn read_daemon_info(&self) -> Option<DaemonInfo> {
        let raw = fs::read_to_string(self.daemon_file()).ok()?;
        serde_json::from_str::<DaemonInfo>(&raw).ok()
    }

    /// 健康探针：向 `127.0.0.1:<port>` 发一个 `GET /api/health`。
    ///
    /// 只用标准库的 TCP，不引入任何 HTTP/TLS 依赖，编译更快、体积更小。
    pub fn probe_health(port: u16) -> bool {
        let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        let mut stream = match TcpStream::connect_timeout(&addr.into(), Duration::from_millis(500)) {
            Ok(stream) => stream,
            Err(_) => return false,
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let request = format!(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        if stream.write_all(request.as_bytes()).is_err() {
            return false;
        }
        let mut response = Vec::new();
        if stream.read_to_end(&mut response).is_err() && response.is_empty() {
            return false;
        }
        let text = String::from_utf8_lossy(&response);
        text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200")
    }

    /// 尝试复用已经运行的守护进程（CLI / launchd / systemd 拉起的）。
    ///
    /// 复用成功时 `owned = false`：桌面端退出时**不会**去停这个外部进程。
    pub fn try_reuse_existing(&mut self) -> bool {
        let Some(info) = self.read_daemon_info() else {
            return false;
        };
        if !Self::probe_health(info.port) {
            return false;
        }
        self.port = Some(info.port);
        self.token = Some(info.token);
        self.owned = false;
        self.status = DaemonStatus::Ready;
        true
    }

    /// 确保本地引擎就绪：优先复用，否则拉起 Sidecar。
    pub fn ensure_started(&mut self) -> Result<String, String> {
        if let Some(url) = self.daemon_url() {
            return Ok(url);
        }
        self.status = DaemonStatus::Starting;

        if self.try_reuse_existing() {
            if let Some(url) = self.daemon_url() {
                return Ok(url);
            }
        }

        let candidates = self.sidecar_candidates();
        let mut last_error = String::from("本地引擎启动失败");

        for (index, (program, args)) in candidates.iter().enumerate() {
            self.child = None;
            if let Err(err) = self.spawn_sidecar(program, args) {
                last_error = err;
                continue;
            }
            match self.wait_ready() {
                Ok(url) => {
                    self.status = DaemonStatus::Ready;
                    return Ok(url);
                }
                Err(message) => {
                    last_error = message;
                    // 首个候选（打包好的独立可执行文件）没能起来时，
                    // 必须先回收它已经拉起的子进程，否则会留下孤儿进程。
                    self.terminate_child();
                    self.owned = false;
                    if index + 1 == candidates.len() {
                        break;
                    }
                }
            }
        }

        self.status = DaemonStatus::Error(last_error.clone());
        Err(last_error)
    }

    /// 拉起 Sidecar 子进程。
    fn spawn_sidecar(&mut self, program: &Path, args: &[String]) -> Result<(), String> {
        fs::create_dir_all(&self.state_root)
            .map_err(|err| format!("创建状态目录失败：{err}"))?;

        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        command.env("NEXUS_HOME", &self.state_root);
        command.env("NEXUS_STATIC_DIR", &self.static_dir);
        command.env("NEXUS_DESKTOP_MODE", "1");
        // 端口交给操作系统分配，避免与用户已有的 3721 守护进程冲突。
        command.env("NEXUS_DAEMON_PORT", "0");

        let platform = if cfg!(windows) { "windows" } else { "macos" };
        let path = path_env::resolve_sidecar_path(
            platform,
            std::env::var("PATH").ok().as_deref(),
            std::env::var("SHELL").ok().as_deref(),
        );
        if !path.is_empty() {
            command.env("PATH", path);
        }

        // Windows：CREATE_NO_WINDOW，彻底避免弹出黑色控制台窗口。
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let child = command
            .spawn()
            .map_err(|err| format!("启动 Sidecar（{}）失败：{err}", program.display()))?;
        self.child = Some(child);
        self.owned = true;
        Ok(())
    }

    /// Sidecar 启动候选（按优先级排列）。
    ///
    /// 1. 打包进安装包的独立可执行文件（`binaries/nexus-daemon-<triple>`）；
    /// 2. 开发态回退：系统 `node` + 单文件 bundle（`dist/nexus-daemon.cjs`）。
    fn sidecar_candidates(&self) -> Vec<(PathBuf, Vec<String>)> {
        let mut candidates: Vec<(PathBuf, Vec<String>)> = Vec::new();

        let triple = current_target_triple();
        // Tauri 2.0 打包 externalBin 时会去掉 `-<target-triple>` 后缀，
        // 把二进制直接放在主程序同级目录（macOS: `nexus-daemon`，Windows: `nexus-daemon.exe`）；
        // 未打包的本地 target 运行则可能保留 triple 后缀，这里按优先级依次查找。
        let bundled_name = if cfg!(windows) {
            "nexus-daemon.exe".to_string()
        } else {
            "nexus-daemon".to_string()
        };
        let triple_name = if cfg!(windows) {
            format!("nexus-daemon-{triple}.exe")
        } else {
            format!("nexus-daemon-{triple}")
        };
        if let Ok(current) = std::env::current_exe() {
            if let Some(dir) = current.parent() {
                for name in [&bundled_name, &triple_name] {
                    let candidate = dir.join(name);
                    if candidate.exists() {
                        candidates.push((candidate, Vec::new()));
                    }
                }
            }
        }

        // 开发态回退：单文件 bundle（`dist/nexus-daemon.cjs`）。
        // 依次尝试「可执行文件同级目录」与「编译期清单目录」——
        // 前者覆盖「把 bundle 随应用一起分发」的场景，后者覆盖开发态。
        let mut bundle_paths: Vec<PathBuf> = Vec::new();
        if let Ok(current) = std::env::current_exe() {
            if let Some(dir) = current.parent() {
                bundle_paths.push(dir.join("nexus-daemon.cjs"));
                bundle_paths.push(dir.join("resources").join("nexus-daemon.cjs"));
            }
        }
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        bundle_paths.push(
            manifest_dir
                .parent()
                .map(|root| root.join("dist").join("nexus-daemon.cjs"))
                .unwrap_or_else(|| manifest_dir.join("dist").join("nexus-daemon.cjs")),
        );
        for bundle in bundle_paths {
            if bundle.exists() {
                candidates.push((
                    PathBuf::from("node"),
                    vec![bundle.to_string_lossy().to_string()],
                ));
                break;
            }
        }

        candidates
    }

    /// 等待守护进程就绪（轮询 `daemon.json` + `/api/health`）。
    fn wait_ready(&mut self) -> Result<String, String> {
        let deadline = Instant::now() + READY_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(info) = self.read_daemon_info() {
                if Self::probe_health(info.port) {
                    self.port = Some(info.port);
                    self.token = Some(info.token);
                    self.owned = true;
                    if let Some(url) = self.daemon_url() {
                        return Ok(url);
                    }
                }
            }
            if let Some(child) = self.child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    return Err(format!("本地引擎进程已退出（code={:?}）", status.code()));
                }
            }
            std::thread::sleep(POLL_INTERVAL);
        }
        Err("等待本地引擎就绪超时".to_string())
    }

    /// 强制回收子进程（保证不留下孤儿进程）。
    fn terminate_child(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// 优雅停机。
    ///
    /// - `owned = false`（外部守护进程）：**什么都不做**，绝不误杀用户自己的进程；
    /// - `owned = true`：先写 `daemon.stop` 文件（Node 侧会自行清理并退出），
    ///   最多等 3 秒；仍未退出则强制回收子进程，确保零孤儿进程。
    pub fn shutdown(&mut self) {
        if !self.owned {
            return;
        }
        if let Err(err) = fs::write(self.stop_file(), format!("{}\n", unix_millis())) {
            eprintln!("[nexus-desktop] 写入停止请求失败：{err}");
        }

        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(child) = self.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        self.child = None;
                        break;
                    }
                    Ok(None) => {}
                    Err(_) => break,
                }
            } else {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        self.terminate_child();
        self.owned = false;
        self.port = None;
        self.token = None;
        self.status = DaemonStatus::Error("已停止".to_string());
    }

    /// 重启本地引擎（托盘菜单用）。
    pub fn restart(&mut self) -> Result<String, String> {
        self.shutdown();
        self.child = None;
        self.port = None;
        self.token = None;
        self.status = DaemonStatus::Starting;
        self.ensure_started()
    }
}

/// 当前平台的 Rust target triple（与 `sidecar-config.ts` 保持一致）。
pub fn current_target_triple() -> &'static str {
    if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-apple-darwin"
        }
    } else if cfg!(target_os = "windows") {
        "x86_64-pc-windows-msvc"
    } else {
        "x86_64-unknown-linux-gnu"
    }
}

/// 解析 Web 静态资源目录。
///
/// 依次尝试：安装包资源目录 → 开发态资源目录 → 仓库内 `apps/web/dist`。
pub fn resolve_static_dir(resource_dir: Option<PathBuf>) -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("web-dist"));
        candidates.push(dir.join("resources").join("web-dist"));
    }
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest_dir.join("resources").join("web-dist"));
    if let Some(root) = manifest_dir.parent().and_then(|p| p.parent()) {
        candidates.push(root.join("apps").join("web").join("dist"));
    }
    for candidate in candidates {
        if candidate.join("index.html").exists() {
            return candidate;
        }
    }
    manifest_dir.join("resources").join("web-dist")
}

/// 打开 URL / 目录（使用系统默认程序）。
///
/// - macOS：`open`；
/// - Windows：`cmd /c start`（空字符串参数避免被当成文件路径）；
/// - 其他：`xdg-open`。
pub fn open_with_system(target: &str) -> Result<(), String> {
    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd");
        command.args(["/C", "start", "", target]);
        command
    } else if cfg!(target_os = "macos") {
        let mut command = Command::new("open");
        command.arg(target);
        command
    } else {
        let mut command = Command::new("xdg-open");
        command.arg(target);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("打开 {target} 失败：{err}"))
}

/// 毫秒时间戳（跨平台安全，不依赖 chrono）。
fn unix_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_triple_matches_platform() {
        let triple = current_target_triple();
        if cfg!(target_os = "macos") {
            assert!(triple.ends_with("-apple-darwin"));
        } else if cfg!(target_os = "windows") {
            assert_eq!(triple, "x86_64-pc-windows-msvc");
        }
    }

    #[test]
    fn probe_health_on_closed_port_returns_false() {
        // 绑定一个端口后立刻释放，用它探测必然失败。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        assert!(!DaemonManager::probe_health(port));
    }

    #[test]
    fn daemon_info_parses_from_json() {
        let info: DaemonInfo =
            serde_json::from_str(r#"{"pid":123,"port":3721,"token":"abc"}"#).expect("parse");
        assert_eq!(info.pid, 123);
        assert_eq!(info.port, 3721);
        assert_eq!(info.token, "abc");
    }

    #[test]
    fn daemon_url_contains_token() {
        let mut manager = DaemonManager::new(PathBuf::from("/tmp/state"), PathBuf::from("/tmp/web"));
        manager.port = Some(3721);
        manager.token = Some("tok".to_string());
        let url = manager.daemon_url().expect("url");
        assert_eq!(url, "http://127.0.0.1:3721/#token=tok");
    }

    #[test]
    fn shutdown_does_not_kill_external_daemon() {
        let mut manager = DaemonManager::new(PathBuf::from("/tmp/state"), PathBuf::from("/tmp/web"));
        manager.owned = false;
        manager.shutdown();
        // 外部守护进程不受影响：端口与令牌保持原样。
        assert!(manager.daemon_url().is_none());
        assert!(!manager.owned);
    }

    #[test]
    fn windows_creation_flag_is_no_window() {
        // CREATE_NO_WINDOW 的取值是 Windows API 约定的常量。
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }

    #[test]
    fn sidecar_candidates_provide_node_fallback_when_bundle_exists() {
        let manager = DaemonManager::new(PathBuf::from("/tmp/state"), PathBuf::from("/tmp/web"));
        let candidates = manager.sidecar_candidates();
        let has_node_fallback = candidates.iter().any(|(program, args)| {
            program == Path::new("node")
                && args
                    .first()
                    .map(|arg| arg.ends_with("nexus-daemon.cjs"))
                    .unwrap_or(false)
        });
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let bundle_exists = manifest_dir
            .parent()
            .map(|root| root.join("dist").join("nexus-daemon.cjs").exists())
            .unwrap_or(false);
        // 开发态存在单文件 bundle 时，必须提供「node + bundle」回退。
        assert_eq!(has_node_fallback, bundle_exists);
    }
}
