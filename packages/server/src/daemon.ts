import fs from 'node:fs';
import path from 'node:path';
import type { DaemonInfo } from '@nexus/protocol';
import { nexusPaths } from '@nexus/core';

/** 读取守护进程锁信息。 */
export function readDaemonInfo(stateRoot: string): DaemonInfo | null {
  const file = nexusPaths(stateRoot).daemonFile;
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as DaemonInfo;
    if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 写入守护进程锁信息（0600，含随机 token）。 */
export function writeDaemonInfo(stateRoot: string, info: DaemonInfo): void {
  const file = nexusPaths(stateRoot).daemonFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
}

export function clearDaemonInfo(stateRoot: string): void {
  const file = nexusPaths(stateRoot).daemonFile;
  try {
    fs.rmSync(file);
  } catch {
    /* 文件不存在时忽略 */
  }
}

/** 进程是否存活。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 守护进程是否已经在运行（锁文件存在且进程存活）。 */
export function isDaemonRunning(stateRoot: string): boolean {
  const info = readDaemonInfo(stateRoot);
  if (!info) return false;
  return isProcessAlive(info.pid);
}
