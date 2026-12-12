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
  /**
   * V4：远程 POSIX 模式。
   *
   * 为 true 时围栏**绝不**调用本机 `fs.realpathSync`（远端路径在本机不存在），
   * 一律使用 `path.posix.resolve` 规范化，并把敏感路径集切换为远端版本。
   */
  remote?: boolean;
  /** 远端家目录（如 /home/ubuntu 或 /root），用于高敏路径判定。 */
  remoteHome?: string;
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
 * 远端高敏凭据目录名（任意家目录下的同名目录都算高敏）。
 *
 * 远端会话的 `$HOME` 可能尚未探测到（`~` 未展开），
 * 因此除固定敏感路径外，路径**任意一段**命中这些名字时一律判为高敏区，
 * 避免 `/home/ubuntu/.ssh/id_rsa` 这类「凭据目录的子文件」绕过高敏围栏。
 */
const REMOTE_CREDENTIAL_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.netrc']);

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
  /** V4：远程 POSIX 模式开关。 */
  readonly remote: boolean;
  /** V4：远端家目录（远程模式下有效）。 */
  readonly remoteHome: string | undefined;

  constructor(options: PathFenceOptions) {
    this.rawStateRoot = path.resolve(options.stateRoot);
    this.stateRoot = realpathSafe(this.rawStateRoot);
    this.remote = options.remote === true;
    this.remoteHome = options.remoteHome;
    if (this.remote) {
      // 远端路径不能在本机做 realpath：一律走 POSIX 规范化。
      this.workspaceRoot = path.posix.resolve(options.workspaceRoot);
      this.tmpDir = path.posix.resolve('/tmp');
    } else {
      this.workspaceRoot = realpathSafe(path.resolve(options.workspaceRoot));
      this.tmpDir = realpathSafe(path.resolve(options.tmpDir ?? os.tmpdir()));
    }
  }

  /**
   * 绝对禁区。
   *
   * 除密钥 / 配置目录外，V2 追加了三块「只能由内核写入」的区域：
   * 长期记忆、项目私有记忆、草稿池。模型在任何权限预设下都不得直接读写，
   * 记忆与技能只能经「草稿 → 用户确认 → 内核落盘」链路变更。
   */
  get protectedPaths(): string[] {
    // 远程 POSIX 模式：宿主 stateRoot 在远端机器上并不存在，
    // 若沿用本地前缀会造成同名临时目录误判，故本地禁区置空。
    if (this.remote) return [];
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
      // V4：零侵入影子快照库（模型绝不可篡改或删除回滚快照）
      path.join(this.stateRoot, 'checkpoints'),
      // V5：Token / 费用账本（模型绝不可篡改或清空用量与预算记录）
      path.join(this.stateRoot, 'usage'),
      // V9：浏览器配置与隔离实例的用户数据目录
      // （浏览器 Cookie / 本地存储绝不允许模型直接读写）
      path.join(this.stateRoot, 'browser.json'),
      path.join(this.stateRoot, 'browser-profile'),
      // V10：Cron 运行历史目录（模型绝不可篡改或清空运行记录）
      path.join(this.stateRoot, 'cron'),
      // V10：入站 Webhook 定义（内含 nx1: 密文密钥，绝不允许模型读取）
      path.join(this.stateRoot, 'webhooks.json'),
      // V11：技能启停状态（模型绝不允许篡改技能启停开关）
      path.join(this.stateRoot, 'skills-state.json'),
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
        'checkpoints',
        'usage',
        'browser.json',
        'browser-profile',
        'cron',
        'webhooks.json',
        'skills-state.json',
      ]) {
        out.push(path.join(this.rawStateRoot, rel));
      }
    }
    return out;
  }

  /** 高敏凭据区。 */
  get sensitivePaths(): string[] {
    // 远端 POSIX 模式：切换为远端敏感路径集。
    if (this.remote) {
      const home = this.remoteHome ?? '';
      const raw = [
        '/root/.ssh',
        '/etc/shadow',
        '/etc/sudoers',
        '/etc/ssh/ssh_host_rsa_key',
        '/etc/ssh/ssh_host_ed25519_key',
      ];
      if (home) {
        raw.push(`${home}/.ssh`, `${home}/.aws`, `${home}/.gnupg`, `${home}/.netrc`);
      }
      return raw.map((p) => path.posix.normalize(p));
    }    const home = os.homedir();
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
    if (this.remote) {
      return path.posix.isAbsolute(targetPath)
        ? path.posix.normalize(targetPath)
        : path.posix.resolve(this.workspaceRoot, targetPath);
    }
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
    if (this.remote) {
      return path.posix.isAbsolute(targetPath)
        ? path.posix.normalize(targetPath)
        : path.posix.resolve(this.workspaceRoot, targetPath);
    }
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
    const rel = this.remote
      ? path.posix.relative(root, target)
      : path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  isProtected(absPath: string): boolean {
    const real = this.resolveRealSync(absPath);
    return this.protectedPaths.some((p) => this.isInside(real, p));
  }

  isSensitive(absPath: string): boolean {
    const real = this.resolveRealSync(absPath);
    if (this.remote) {
      // 远端模式下远端家目录可能尚未探测到（`~` 未展开），
      // 因此除固定敏感路径外，**任意路径段**命中凭据目录名都算高敏：
      // `/home/ubuntu/.ssh/id_rsa`、`/home/dev/.aws/credentials`、
      // `/home/dev/.gnupg/secring.gpg`、`/home/dev/.netrc` 全部必须被拦截。
      if (this.sensitivePaths.some((p) => this.isInside(real, p))) return true;
      const segments = real.split('/');
      return segments.some((seg) => REMOTE_CREDENTIAL_DIRS.has(seg));
    }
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
