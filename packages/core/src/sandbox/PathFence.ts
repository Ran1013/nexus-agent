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
  /**
   * 未做 realpath 解析的状态根目录。
   *
   * macOS 的 os.tmpdir()（/var/folders/...）是指向 /private/var/folders/... 的软链接，
   * 构造时 stateRoot 被解析成真实路径；这里保留原始别名，
   * 用于受保护路径表的「双份前缀」比对与命令级拦截。
   */
  readonly rawStateRoot: string;

  constructor(options: PathFenceOptions) {
    this.rawStateRoot = path.resolve(options.stateRoot);
    this.stateRoot = realpathSafe(this.rawStateRoot);
    this.workspaceRoot = realpathSafe(path.resolve(options.workspaceRoot));
    this.tmpDir = realpathSafe(path.resolve(options.tmpDir ?? os.tmpdir()));
  }

  /**
   * 绝对禁区。
   *
   * 除密钥 / 配置目录外，V2 追加了三块「只能由内核写入」的区域：
   * 长期记忆、项目私有记忆、草稿池。模型在任何权限预设下都不得直接读写，
   * 记忆与技能只能经「草稿 → 用户确认 → 内核落盘」链路变更。
   */
  get protectedPaths(): string[] {
    const out: string[] = [
      path.join(this.stateRoot, 'secrets'),
      path.join(this.stateRoot, 'config'),
      path.join(this.stateRoot, 'daemon.json'),
      path.join(this.stateRoot, 'memory'),
      path.join(this.stateRoot, 'projects'),
      path.join(this.stateRoot, 'drafts'),
      // V3：图片附件仓库与通道运行态目录，只能由内核写入
      path.join(this.stateRoot, 'attachments'),
      path.join(this.stateRoot, 'channels'),
    ];
    // 软链接别名（macOS /var → /private/var）必须一并纳入受保护前缀，
    // 否则同一目录会被 Seatbelt profile 与同步判定当成两个不同路径。
    if (this.rawStateRoot !== this.stateRoot) {
      for (const rel of [
        'secrets',
        'config',
        'daemon.json',
        'memory',
        'projects',
        'drafts',
        'attachments',
        'channels',
      ]) {
        out.push(path.join(this.rawStateRoot, rel));
      }
    }
    return out;
  }

  /** 高敏凭据区。 */
  get sensitivePaths(): string[] {
    const home = os.homedir();
    const raw = [
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.config', 'gcloud'),
      path.join(home, '.gnupg'),
      path.join(home, '.netrc'),
      path.join(home, '.docker', 'config.json'),
    ];
    // 同时纳入真实路径，避免软链接别名绕过高敏区判定
    const out: string[] = [];
    for (const p of raw) {
      out.push(p);
      const real = realpathSafe(p);
      if (real !== p) out.push(real);
    }
    return out;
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

  /**
   * 同步版真实路径解析：向上查找最近的**已存在**祖先并 realpath，再拼回剩余子路径。
   *
   * 同步方法（checkRead / checkWrite / isProtected / isSensitive）必须在同一次调用里
   * 完成归一，否则 macOS 的 /var/folders → /private/var/folders 软链接会让
   * 「同一目录」被判定成两个不同路径。
   */
  resolveRealSync(targetPath: string): string {
    const abs = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(this.workspaceRoot, targetPath);
    let current = abs;
    const trailing: string[] = [];
    for (;;) {
      try {
        const real = fs.realpathSync(current);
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
    const real = this.resolveRealSync(absPath);
    return this.protectedPaths.some((p) => this.isInside(real, p));
  }

  isSensitive(absPath: string): boolean {
    const real = this.resolveRealSync(absPath);
    return this.sensitivePaths.some((p) => this.isInside(real, p));
  }

  /** 读权限判定。 */
  checkRead(absPath: string, preset: PermissionPreset): PathVerdict {
    // 入口统一归一：软链接别名（macOS /var → /private/var）必须先解析再比对
    const real = this.resolveRealSync(absPath);
    if (this.isProtected(real)) {
      return { kind: 'deny', path: absPath, reason: '路径位于受保护区域，禁止访问' };
    }
    if (this.isSensitive(real) && preset !== 'danger-full-access') {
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
    // 入口统一归一：软链接别名（macOS /var → /private/var）必须先解析再比对
    const real = this.resolveRealSync(absPath);
    if (this.isProtected(real)) {
      return { kind: 'deny', path: absPath, reason: '路径位于受保护区域，禁止写入' };
    }
    if (this.isSensitive(real)) {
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
    if (this.isInside(real, this.workspaceRoot) || this.isInside(real, this.tmpDir)) {
      return { kind: 'allow', path: absPath };
    }
    return {
      kind: 'approve',
      path: absPath,
      reason: '目标路径超出工作区范围，写入需要一次性批准',
    };
  }
}
