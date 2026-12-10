import { serve } from '@hono/node-server';
import { randomBytes } from 'node:crypto';

import { HarnessHost } from '@nexus/core';
import { createApp } from './app.js';
import { clearDaemonInfo, isDaemonRunning, readDaemonInfo, writeDaemonInfo } from './daemon.js';

export const DEFAULT_PORT = 3721;
export const DEFAULT_MAX_PORT_ATTEMPTS = 20;

export interface StartDaemonOptions {
  stateRoot: string;
  port?: number;
  staticDir?: string;
  host?: HarnessHost;
  version?: string;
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
  const stateRoot = options.stateRoot;
  if (isDaemonRunning(stateRoot)) {
    const existing = readDaemonInfo(stateRoot);
    throw new Error(`守护进程已在运行（pid=${existing?.pid}, port=${existing?.port}）`);
  }

  const host = options.host ?? (await HarnessHost.create({ stateRoot }));
  const token = randomBytes(24).toString('hex');
  const startPort = options.port ?? DEFAULT_PORT;

  let lastError: unknown;
  const portState = { port: startPort };
  for (let attempt = 0; attempt < DEFAULT_MAX_PORT_ATTEMPTS; attempt += 1) {
    const port = startPort + attempt;
    try {
      const app = createApp({
        host,
        token,
        getPort: () => portState.port,
        staticDir: options.staticDir,
        version: options.version,
      });
      const server = serve({
        fetch: app.fetch,
        hostname: '127.0.0.1',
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

      const close = async (): Promise<void> => {
        host.cron.stop();
        clearDaemonInfo(stateRoot);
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
    `无法绑定端口（从 ${startPort} 起尝试 ${DEFAULT_MAX_PORT_ATTEMPTS} 次）：${String(lastError)}`,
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
  const daemon = await startDaemon(options);
  process.stdout.write(
    `Nexus 守护进程已启动：http://127.0.0.1:${daemon.port}  (pid=${daemon.pid})\n`,
  );
  const shutdown = (): void => {
    void daemon.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export * from './app.js';
export * from './auth.js';
export * from './daemon.js';
