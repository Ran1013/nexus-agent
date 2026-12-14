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

/**
 * 写入「停止请求」标记文件。
 *
 * 为什么需要它：在受限环境里 `process.kill(pid)` 常常抛 `EPERM`（进程存在但当前
 * 进程树无权向它发信号），此时单靠 SIGTERM 无法停止守护进程，会留下残留进程。
 * 守护进程会轮询这个标记文件，发现后自行优雅退出。
 */
export function requestDaemonStop(stateRoot: string): boolean {
  const file = nexusPaths(stateRoot).daemonStopFile;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${Date.now()}\n`);
    return true;
  } catch {
    return false;
  }
}

/** 是否已经收到停止请求。 */
export function isDaemonStopRequested(stateRoot: string): boolean {
  try {
    return fs.existsSync(nexusPaths(stateRoot).daemonStopFile);
  } catch {
    return false;
  }
}

/** 清除停止请求标记（启动时必须调用，否则旧的标记会让新进程立刻退出）。 */
export function clearDaemonStopRequest(stateRoot: string): void {
  const file = nexusPaths(stateRoot).daemonStopFile;
  try {
    fs.rmSync(file);
  } catch {
    /* 文件不存在时忽略 */
  }
}

/**
 * 进程是否存活。
 *
 * 注意：`process.kill(pid, 0)` 抛 `EPERM` 表示**进程存在但当前用户无权向它发信号**
 * （典型场景：守护进程由另一个用户 / 另一个沙箱会话启动）。
 * 此时绝不能当成「已退出」——否则 `nexus daemon stop` 会直接跳过停止，
 * 留下一个仍在监听端口的残留守护进程。
 *
 * Windows 行为（Node 侧与 POSIX 一致）：
 * - 目标进程不存在 → 抛 `ESRCH` → 判定为已退出；
 * - 目标进程存在但权限不足 → 抛 `EPERM` → 判定为存活；
 * - 目标进程存在 → `process.kill(pid, 0)` 正常返回 → 存活。
 *
 * 非法 pid（<= 0 或非整数）一律判定为「不存活」，避免误探测进程组。
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // 存在但无权发信号 = 仍存活
    if (code === 'EPERM') return true;
    // 不存在 = 已退出（Windows 与 POSIX 一致）
    return false;
  }
}

/** 守护进程是否已经在运行（锁文件存在且进程存活）。 */
export function isDaemonRunning(stateRoot: string): boolean {
  const info = readDaemonInfo(stateRoot);
  if (!info) return false;
  return isProcessAlive(info.pid);
}
