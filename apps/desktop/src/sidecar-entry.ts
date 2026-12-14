import { runDaemonProcess } from '@nexus/server';
import { resolveStateRoot } from '@nexus/core';
import { DESKTOP_VERSION } from './version.js';

/**
 * Sidecar 唯一入口。
 *
 * 运行形态：
 * - 正常模式：拉起本地守护进程（HTTP + SSE + Cron + 飞书通道），并托管随包分发的
 *   Web 静态资源；
 * - `--version`：打印版本 JSON 后立刻退出（构建期自检 / 冒烟测试用）；
 * - `--health-check`：打印健康 JSON 后立刻退出（构建期自检用，不监听任何端口）。
 *
 * 关键环境变量：
 * - `NEXUS_HOME`：状态根目录（与 CLI 共享同一份 `~/.nexus-agent`）；
 * - `NEXUS_STATIC_DIR`：Web 前端构建产物目录；
 * - `NEXUS_DAEMON_PORT`：监听端口（0 = 由操作系统分配）；
 * - `NEXUS_DESKTOP_MODE=1`：桌面端模式（放行 Tauri Origin）。
 */

const argv = process.argv.slice(2);

if (argv.includes('--version')) {
  process.stdout.write(
    `${JSON.stringify({
      name: 'nexus-daemon',
      version: DESKTOP_VERSION,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    })}\n`,
  );
  process.exit(0);
}

if (argv.includes('--health-check')) {
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      version: DESKTOP_VERSION,
      pid: process.pid,
      stateRoot: resolveStateRoot(),
    })}\n`,
  );
  process.exit(0);
}

const portRaw = Number(process.env['NEXUS_DAEMON_PORT']);
const port = Number.isInteger(portRaw) && portRaw >= 0 ? portRaw : undefined;

void runDaemonProcess({
  stateRoot: resolveStateRoot(),
  staticDir: process.env['NEXUS_STATIC_DIR'],
  port,
  version: DESKTOP_VERSION,
  desktopMode: process.env['NEXUS_DESKTOP_MODE'] === '1',
}).catch((err: unknown) => {
  process.stderr.write(`[nexus-desktop] 守护进程启动失败：${(err as Error).message}\n`);
  process.exit(1);
});
