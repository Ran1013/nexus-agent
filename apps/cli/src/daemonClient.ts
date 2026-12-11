import path from 'node:path';
import { resolveStateRoot } from '@nexus/core';
import { readDaemonInfo, isDaemonRunning, requestDaemonStop, clearDaemonStopRequest } from '@nexus/server';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface DaemonConnection {
  port: number;
  token: string;
  baseUrl: string;
  pid: number;
}

/** 读取本地守护进程连接信息（未运行时返回 null）。 */
export function readConnection(stateRoot: string): DaemonConnection | null {
  const info = readDaemonInfo(stateRoot);
  if (!info || !isDaemonRunning(stateRoot)) return null;
  return {
    port: info.port,
    token: info.token,
    baseUrl: `http://127.0.0.1:${info.port}`,
    pid: info.pid,
  };
}

async function isHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 确保守护进程运行：已运行则复用，否则在后台拉起并等待就绪。
 */
export async function ensureDaemon(stateRoot: string): Promise<DaemonConnection> {
  const existing = readConnection(stateRoot);
  if (existing && (await isHealthy(existing.baseUrl))) return existing;

  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = path.join(here, 'daemon-entry.js');
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, NEXUS_HOME: stateRoot },
  });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const conn = readConnection(stateRoot);
    if (conn && (await isHealthy(conn.baseUrl))) return conn;
  }
  throw new Error('守护进程启动超时');
}

/** 停止守护进程。 */
/**
 * 停止守护进程。
 *
 * 注意：绝不能用 `isDaemonRunning()` 判断「是否需要停止」——
 * 在无权发信号的场景下它可能返回 false，从而**跳过停止**留下残留进程。
 * 正确做法是只要锁文件存在就**总是**尝试停止。
 *
 * 停止走两条通道，任意一条生效即可：
 * 1. 文件级停止请求（`daemon.stop` 标记文件）：守护进程轮询到后自行优雅退出，
 *    不依赖任何发信号权限。
 * 2. SIGTERM：在有权限时更快生效。
 */
export async function stopDaemon(stateRoot: string): Promise<boolean> {
  const info = readDaemonInfo(stateRoot);
  if (!info) {
    // 没有锁文件：顺手清掉可能残留的停止标记，避免影响下一次启动
    clearDaemonStopRequest(stateRoot);
    return false;
  }

  // 通道 1：文件级停止请求（守护进程轮询后自行退出）
  requestDaemonStop(stateRoot);

  // 通道 2：SIGTERM
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch (err) {
    // ESRCH：进程已经退出，视为停止成功
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
    // 其它错误（如 EPERM）：无权发信号，交给文件级停止通道兜底
  }

  const baseUrl = `http://127.0.0.1:${info.port}`;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    // 锁文件被清除 == 守护进程已完成清理并退出
    if (!readDaemonInfo(stateRoot)) return true;
    // 端口不再响应 == 守护进程已经不再提供服务
    if (!(await isHealthy(baseUrl))) return true;
  }
  return false;
}

/** 默认状态目录。 */
export function defaultStateRoot(): string {
  return resolveStateRoot();
}
