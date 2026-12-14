// Windows 发行版不弹黑色控制台窗口（调试构建保留控制台，便于看日志）。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    nexus_desktop::run()
}
