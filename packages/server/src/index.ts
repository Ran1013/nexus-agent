import { serve } from '@hono/node-server';
import { randomBytes } from 'node:crypto';

import { HarnessHost, resolveStateRoot } from '@nexus/core';
import type { PublicHttpClient } from '@nexus/core';
import { createApp } from './app.js';
import { clearDaemonInfo, clearDaemonStopRequest, isDaemonRunning, isDaemonStopRequested, readDaemonInfo, writeDaemonInfo } from './daemon.js';

export const DEFAULT_PORT = 3721;
export const DEFAULT_MAX_PORT_ATTEMPTS = 20;

/**
 * 解析守护进程要使用的端口序列。
 *
 * - `NEXUS_DAEMON_PORT`：覆盖起始端口。设为 `0` 表示「完全交给操作系统分配空闲端口」，
 *   测试用它做端口隔离，避免多个并行守护进程抢占固定端口段。
 * - `NEXUS_DAEMON_PORT_ATTEMPTS`：覆盖固定端口段的扫描次数。
 *
 * 固定端口段全部被占用时，最后兜底一次「操作系统分配端口」，保证守护进程不会因为
 * 端口段耗尽而无法启动。
 */
export function resolvePortCandidates(options: { port?: number } = {}): number[] {
  const envPort = Number(process.env['NEXUS_DAEMON_PORT']);
  const envAttempts = Number(process.env['NEXUS_DAEMON_PORT_ATTEMPTS']);

  if (options.port === 0 || (Number.isInteger(envPort) && envPort === 0)) {
    // 0 = 让操作系统分配一个空闲端口（不会占用固定端口段）
    return [0];
  }

  const startPort =
    options.port ??
    (Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PORT);
  const attempts =
    Number.isInteger(envAttempts) && envAttempts > 0
      ? envAttempts
      : DEFAULT_MAX_PORT_ATTEMPTS;

  const candidates: number[] = [];
  for (let i = 0; i < attempts; i += 1) candidates.push(startPort + i);
  // 固定端口段耗尽时兜底：由操作系统分配空闲端口
  candidates.push(0);
  return candidates;
}

export interface StartDaemonOptions {
  /**
   * 状态根目录（`~/.nexus-agent`）。
   *
   * 省略时按 `NEXUS_HOME` 环境变量 → `~/.nexus-agent` 解析（见 `resolveStateRoot`）。
   */
  stateRoot?: string;
  port?: number;
  /** Web 前端构建产物目录；省略时取环境变量 `NEXUS_STATIC_DIR`。 */
  staticDir?: string;
  host?: HarnessHost;
  version?: string;
  /**
   * 注入的公网 HTTP 客户端（仅 `POST /api/web-tools/test` 使用）。
   * 测试用它离线模拟搜索源错误；生产环境留空即可。
   */
  webHttpClient?: PublicHttpClient;
  /** 是否处于桌面端模式（放行 Tauri Origin）。 */
  desktopMode?: boolean;
}

export type DaemonServer = ReturnType<typeof serve>;

export interface RunningDaemon {
  port: number;
  token: string;
  pid: number;
  server: DaemonServer;
  host: HarnessHost;
  close(): Promise<void>;
}

/** 启动本地守护进程：绑定 127.0.0.1，写入 daemon.json 单实例锁。 */
export async function startDaemon(options: StartDaemonOptions): Promise<RunningDaemon> {
  const stateRoot = resolveStateRoot(options.stateRoot);
  // V12：桌面端通过 `NEXUS_STATIC_DIR` 指定随包分发的 Web 静态资源目录。
  const staticDir = options.staticDir ?? process.env['NEXUS_STATIC_DIR'];
  if (isDaemonRunning(stateRoot)) {
    const existing = readDaemonInfo(stateRoot);
    throw new Error(`守护进程已在运行（pid=${existing?.pid}, port=${existing?.port}）`);
  }

  const host = options.host ?? (await HarnessHost.create({ stateRoot }));
  const token = randomBytes(24).toString('hex');
  const candidates = resolvePortCandidates(options);

  let lastError: unknown;
  const portState = { port: candidates[0] ?? DEFAULT_PORT };
  for (const port of candidates) {
    try {
      const app = createApp({
        host,
        token,
        getPort: () => portState.port,
        staticDir,
        version: options.version,
        webHttpClient: options.webHttpClient,
        desktopMode: options.desktopMode,
      });
      const server = serve({
        fetch: app.fetch,
        // 默认只绑定本机回环；容器场景通过 HOST=0.0.0.0 显式放开。
        hostname: process.env['HOST'] ?? process.env['NEXUS_HOST'] ?? '127.0.0.1',
        port,
      });
      await waitForListening(server);
      const actualPort = resolvePort(server) ?? port;
      portState.port = actualPort;

      writeDaemonInfo(stateRoot, {
        pid: process.pid,
        port: actualPort,
        token,
        startedAt: new Date().toISOString(),
        version: options.version ?? '1.0.0',
      });

      // 生产守护进程必须启动定时调度器，否则 cron 任务永远不会被触发
      host.cron.start();

      // V3：启动外部通道（飞书长连接等）。
      // 连接失败不阻塞守护进程启动，仅记录状态（本地内核必须始终可用）。
      try {
        await host.channels.start();
      } catch (err) {
        process.stderr.write(`[nexus] 外部通道启动失败：${(err as Error).message}\n`);
      }

      const close = async (): Promise<void> => {
        host.cron.stop();
        await host.channels.stop();
        clearDaemonInfo(stateRoot);
        clearDaemonStopRequest(stateRoot);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await host.mcpHub.shutdown();
      };

      return { port: actualPort, token, pid: process.pid, server, host, close };
    } catch (err) {
      lastError = err;
      if (!isAddressInUse(err)) throw err;
    }
  }
  throw new Error(
    `无法绑定端口（候选端口：${candidates.join(', ')}）：${String(lastError)}`,
  );
}

/** 读取实际监听端口（支持 port=0 自动分配）。 */
function resolvePort(server: DaemonServer): number | null {
  const address = server.address();
  if (address && typeof address === 'object' && 'port' in address) {
    return (address as { port: number }).port;
  }
  return null;
}

function isAddressInUse(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === 'EADDRINUSE';
}

function waitForListening(server: DaemonServer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
  });
}

/** 直接以独立进程运行守护进程（`nexus daemon start`）。 */
export async function runDaemonProcess(options: StartDaemonOptions): Promise<void> {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const daemon = await startDaemon({ ...options, stateRoot });
  // 启动前清掉可能残留的停止请求，避免新进程立刻退出
  clearDaemonStopRequest(stateRoot);
  process.stdout.write(
    `Nexus 守护进程已启动：http://127.0.0.1:${daemon.port}  (pid=${daemon.pid})\n`,
  );
  let shuttingDown = false;
  /**
   * 优雅停机。
   *
   * 顺序固定：先关内核（cron / 通道 / MCP），再清理 `daemon.json` 与停止标记，
   * 最后退出进程。即使关内核抛错，也必须保证 `daemon.json` 被删除，
   * 否则下一次启动会误判「守护进程已在运行」。
   */
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void daemon
      .close()
      .catch((err: unknown) => {
        process.stderr.write(`[nexus] 优雅停机失败：${(err as Error).message}\n`);
      })
      .finally(() => {
        clearDaemonInfo(stateRoot);
        clearDaemonStopRequest(stateRoot);
        process.exit(0);
      });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // 文件级停止通道：即使当前进程无权向守护进程发信号（EPERM），
  // `nexus daemon stop` 也能通过这个标记文件让它优雅退出，不留残留进程。
  const stopWatcher = setInterval(() => {
    if (!isDaemonStopRequested(stateRoot)) return;
    clearInterval(stopWatcher);
    shutdown();
  }, 200);
  stopWatcher.unref?.();
}

export * from './app.js';
export * from './auth.js';
export * from './daemon.js';
