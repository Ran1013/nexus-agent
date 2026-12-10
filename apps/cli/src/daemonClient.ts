import path from 'node:path';
import { resolveStateRoot } from '@nexus/core';
import { readDaemonInfo, isDaemonRunning } from '@nexus/server';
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
export async function stopDaemon(stateRoot: string): Promise<boolean> {
  const info = readDaemonInfo(stateRoot);
  if (!info) return false;
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch {
    return false;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (!isDaemonRunning(stateRoot)) return true;
  }
  return false;
}

/** 默认状态目录。 */
export function defaultStateRoot(): string {
  return resolveStateRoot();
}
