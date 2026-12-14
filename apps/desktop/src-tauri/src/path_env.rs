use std::collections::HashSet;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// 兜底 PATH 目录（macOS 上 `.app` 启动时拿不到用户 shell 的 PATH）。
pub const FALLBACK_BIN_DIRS: &[&str] = &[
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
];

/// 登录 shell 查询 PATH 的超时时间。
pub const SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(2);

/// 把若干 PATH 片段合并成一份去重后的 PATH。
///
/// 规则：
/// 1. 保持原有顺序（越靠前优先级越高）；
/// 2. 忽略空片段；
/// 3. 去掉重复项（以「路径」为单位精确去重）。
pub fn merge_paths(primary: Option<&str>, fallback: &[&str]) -> String {
    let mut seen: HashSet<String> = HashSet::new();
    let mut result: Vec<String> = Vec::new();

    let push = |value: &str, result: &mut Vec<String>, seen: &mut HashSet<String>| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return;
        }
        for part in trimmed.split(':') {
            let item = part.trim();
            if item.is_empty() {
                continue;
            }
            if seen.insert(item.to_string()) {
                result.push(item.to_string());
            }
        }
    };

    if let Some(value) = primary {
        push(value, &mut result, &mut seen);
    }
    for item in fallback {
        push(item, &mut result, &mut seen);
    }
    result.join(":")
}

/// 解析登录 shell（macOS）。
///
/// `.app` 双击启动时没有登录 shell，也没有用户自定义的 PATH，
/// 因此必须显式跑一次 `$SHELL -lc 'printf %s "$PATH"'` 才能拿到
/// Homebrew、nvm、pyenv 等用户级工具路径。
pub fn resolve_login_shell(explicit: Option<&str>) -> String {
    if let Some(shell) = explicit {
        if !shell.trim().is_empty() {
            return shell.trim().to_string();
        }
    }
    if let Ok(shell) = std::env::var("SHELL") {
        if !shell.trim().is_empty() {
            return shell;
        }
    }
    "/bin/zsh".to_string()
}

/// 在登录 shell 中查询 PATH。
///
/// 超过 `timeout` 仍未返回时直接杀掉 shell 进程，绝不阻塞桌面端启动。
/// 返回 `None` 表示查询失败（调用方应退回兜底 PATH）。
pub fn query_shell_path(shell: &str, timeout: Duration) -> Option<String> {
    let mut child = Command::new(shell)
        .args(["-lc", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                let output = child.wait_with_output().ok()?;
                if !output.status.success() {
                    return None;
                }
                let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if value.is_empty() {
                    return None;
                }
                return Some(value);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return None,
        }
    }
}

/// 计算 Sidecar 子进程应该使用的 PATH。
///
/// - macOS：登录 shell 的 PATH + 兜底目录；
/// - 其他平台：原样透传系统 PATH（Windows 用 `;` 分隔，不做合并处理）。
pub fn resolve_sidecar_path(platform: &str, env_path: Option<&str>, shell: Option<&str>) -> String {
    if platform != "macos" {
        return env_path.unwrap_or("").to_string();
    }
    let queried = query_shell_path(&resolve_login_shell(shell), SHELL_PATH_TIMEOUT);
    merge_paths(queried.as_deref(), FALLBACK_BIN_DIRS)
}

/// 按平台分隔 PATH（Windows 用 `;`，其余用 `:`）。
pub fn join_path(platform: &str, dirs: &[String]) -> String {
    let separator = if platform == "windows" { ";" } else { ":" };
    dirs.join(separator)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_paths_keeps_order_and_dedupes() {
        let merged = merge_paths(Some("/usr/local/bin:/usr/bin"), FALLBACK_BIN_DIRS);
        assert_eq!(
            merged,
            "/usr/local/bin:/usr/bin:/opt/homebrew/bin:/bin"
        );
    }

    #[test]
    fn merge_paths_ignores_empty_segments() {
        let merged = merge_paths(Some(" ::/a:: "), &["", "/b"]);
        assert_eq!(merged, "/a:/b");
    }

    #[test]
    fn merge_paths_without_primary_uses_fallback_only() {
        let merged = merge_paths(None, &["/x", "/y"]);
        assert_eq!(merged, "/x:/y");
    }

    #[test]
    fn login_shell_prefers_explicit_then_env_then_default() {
        assert_eq!(resolve_login_shell(Some("/bin/bash")), "/bin/bash");
        assert_eq!(resolve_login_shell(Some("  ")).is_empty(), false);
    }

    #[test]
    fn non_macos_platform_passes_path_through() {
        let resolved = resolve_sidecar_path("windows", Some("C:\\Windows"), None);
        assert_eq!(resolved, "C:\\Windows");
    }

    #[test]
    fn windows_path_uses_semicolon_separator() {
        let dirs = vec!["a".to_string(), "b".to_string()];
        assert_eq!(join_path("windows", &dirs), "a;b");
        assert_eq!(join_path("macos", &dirs), "a:b");
    }
}
