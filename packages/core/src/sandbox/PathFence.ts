import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionPreset } from '@nexus/protocol';

export interface PathFenceOptions {
  stateRoot: string;
  workspaceRoot: string;
  /** 系统临时目录（默认可写）。 */
  tmpDir?: string;
}

/** 解析真实路径（不存在时退回原路径），保证围栏比较的是同一套真实路径。 */
function realpathSafe(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

export type PathVerdict =
  | { kind: 'allow'; path: string }
  | { kind: 'deny'; path: string; reason: string }
  | { kind: 'approve'; path: string; reason: string };

/**
 * 路径围栏：真实路径（realpath）解析 + 受保护路径表 + 三档权限预设。
 *
 * - 绝对禁区（任何模式不可读不可写）：<stateRoot>/secrets、<stateRoot>/config、<stateRoot>/daemon.json
 * - 高敏凭据区（永远禁写；仅 danger-full-access 或一次性批准后可读）
 */
export class PathFence {
  readonly stateRoot: string;
  readonly workspaceRoot: string;
  readonly tmpDir: string;

  constructor(options: PathFenceOptions) {
    this.stateRoot = realpathSafe(path.resolve(options.stateRoot));
    this.workspaceRoot = realpathSafe(path.resolve(options.workspaceRoot));
    this.tmpDir = realpathSafe(path.resolve(options.tmpDir ?? os.tmpdir()));
  }

  /** 绝对禁区。 */
  get protectedPaths(): string[] {
    return [
      path.join(this.stateRoot, 'secrets'),
      path.join(this.stateRoot, 'config'),
      path.join(this.stateRoot, 'daemon.json'),
    ];
  }

  /** 高敏凭据区。 */
  get sensitivePaths(): string[] {
    const home = os.homedir();
    return [
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.config', 'gcloud'),
      path.join(home, '.gnupg'),
      path.join(home, '.netrc'),
      path.join(home, '.docker', 'config.json'),
    ];
  }

  /**
   * 解析真实路径：若路径不存在，从最近的已存在祖先开始 realpath，
   * 防止通过符号链接逃逸出工作区。
   */
  async resolveReal(targetPath: string): Promise<string> {
    const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(this.workspaceRoot, targetPath);
    let current = abs;
    const trailing: string[] = [];
    for (;;) {
      try {
        const real = await fsp.realpath(current);
        return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return abs;
        trailing.push(path.basename(current));
        current = parent;
      }
    }
  }

  isInside(target: string, root: string): boolean {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  isProtected(absPath: string): boolean {
    return this.protectedPaths.some((p) => this.isInside(absPath, p));
  }

  isSensitive(absPath: string): boolean {
    return this.sensitivePaths.some((p) => this.isInside(absPath, p));
  }

  /** 读权限判定。 */
  checkRead(absPath: string, preset: PermissionPreset): PathVerdict {
    if (this.isProtected(absPath)) {
      return { kind: 'deny', path: absPath, reason: '路径位于受保护区域，禁止访问' };
    }
    if (this.isSensitive(absPath) && preset !== 'danger-full-access') {
      return {
        kind: 'approve',
        path: absPath,
        reason: '路径属于高敏凭据区（如 ~/.ssh），读取需要一次性批准',
      };
    }
    return { kind: 'allow', path: absPath };
  }

  /** 写权限判定。 */
  checkWrite(absPath: string, preset: PermissionPreset): PathVerdict {
    if (this.isProtected(absPath)) {
      return { kind: 'deny', path: absPath, reason: '路径位于受保护区域，禁止写入' };
    }
    if (this.isSensitive(absPath)) {
      return { kind: 'deny', path: absPath, reason: '高敏凭据区永远禁止写入' };
    }
    if (preset === 'danger-full-access') return { kind: 'allow', path: absPath };
    if (preset === 'read-only') {
      return {
        kind: 'approve',
        path: absPath,
        reason: '当前权限预设为只读，写入需要一次性批准',
      };
    }
    // workspace-write
    if (this.isInside(absPath, this.workspaceRoot) || this.isInside(absPath, this.tmpDir)) {
      return { kind: 'allow', path: absPath };
    }
    return {
      kind: 'approve',
      path: absPath,
      reason: '目标路径超出工作区范围，写入需要一次性批准',
    };
  }
}
