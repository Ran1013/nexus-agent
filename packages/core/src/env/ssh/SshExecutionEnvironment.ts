import path from 'node:path';
import {
  EnvironmentError,
  type ExecCommandRequest,
  type ExecCommandResult,
  type ExecutionEnvironment,
  type FileReadResult,
  type FileStat,
  type GlobOptions,
  type GrepMatch,
  type GrepOptions,
} from '../types.js';
import type { SshTransport } from './SshTransport.js';

/**
 * POSIX 单引号转义。
 *
 * 所有拼入远端命令的路径 / 正则 / 参数一律经此函数处理：
 * 内部 `'` 会被替换为 `'\''`，彻底杜绝远端命令注入。
 */
export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface SshExecutionEnvironmentOptions {
  transport: SshTransport;
  /** 远端工作区根目录（POSIX 绝对路径，或以 `~` 开头的相对写法）。 */
  workspaceRoot: string;
  /** 远端家目录（用于 `~` 展开与敏感路径判定）。 */
  remoteHome?: string;
}

/**
 * 远程 SSH 执行环境。
 *
 * 完整实现 `ExecutionEnvironment` 全部方法，
 * 并额外提供 `deleteFile()` 供远程检查点回滚删除新建文件。
 *
 * 远端命令一律走 `SshTransport` 抽象：
 * 生产环境是系统 OpenSSH 客户端，测试环境是本地回环传输层。
 */
export class SshExecutionEnvironment implements ExecutionEnvironment {
  readonly kind = 'ssh' as const;
  readonly workspaceRoot: string;
  readonly transport: SshTransport;

  private remoteHome: string | undefined;
  private readonly declaredRemoteHome: string | undefined;
  private homeResolved = false;
  /** 展开后的远端工作区根目录（首次使用时惰性解析并缓存）。 */
  private resolvedWorkspaceRoot: string | undefined;

  constructor(options: SshExecutionEnvironmentOptions) {
    this.transport = options.transport;
    this.declaredRemoteHome = options.remoteHome;
    this.remoteHome = options.remoteHome;
    this.homeResolved = options.remoteHome !== undefined;
    this.workspaceRoot = options.workspaceRoot;
  }

  /* --------------------------- 路径解析 --------------------------- */

  /**
   * 解析远端 `$HOME`（首次使用时惰性探测）。
   *
   * 铁律：远端 home 探测失败时**绝不回退 `uname`**（uname 是内核版本串，
   * 不是路径）。回退值固定为 `/root`。
   */
  async resolveRemoteHome(): Promise<string> {
    if (!this.homeResolved) {
      const probed = await this.transport.probe();
      this.remoteHome = probed.remoteHome || '/root';
      this.homeResolved = true;
    }
    return this.remoteHome ?? '/root';
  }

  /** 已知（已探测或已声明）的远端家目录；未探测时返回 undefined（不触发网络探测）。 */
  knownRemoteHome(): string | undefined {
    return this.homeResolved ? this.remoteHome : undefined;
  }

  /**
   * 展开远端工作区根目录。
   *
   * `~` / `~/app` 这类写法必须先按远端 `$HOME` 展开成 POSIX 绝对路径，
   * 否则 `path.posix.resolve` 会把它拼到**本机** `process.cwd()` 后面，
   * 且 `cd -- '~'` 因单引号包裹无法被 Shell 展开。
   */
  async resolveWorkspaceRoot(): Promise<string> {
    if (this.resolvedWorkspaceRoot) return this.resolvedWorkspaceRoot;
    const raw = this.workspaceRoot;
    let resolved: string;
    if (raw === '~') {
      resolved = path.posix.normalize(await this.resolveRemoteHome());
    } else if (raw.startsWith('~/')) {
      resolved = path.posix.normalize(`${await this.resolveRemoteHome()}/${raw.slice(2)}`);
    } else {
      resolved = path.posix.normalize(raw);
    }
    this.resolvedWorkspaceRoot = resolved;
    return resolved;
  }

  /** `~` 展开 + POSIX 规范化（始终相对展开后的远端工作区根目录）。 */
  async resolvePath(targetPath: string): Promise<string> {
    const root = await this.resolveWorkspaceRoot();
    if (!targetPath) return root;
    let working = targetPath;
    if (working === '~') working = await this.resolveRemoteHome();
    else if (working.startsWith('~/')) {
      working = `${await this.resolveRemoteHome()}/${working.slice(2)}`;
    }
    return path.posix.resolve(root, working);
  }

  /* --------------------------- 读取 --------------------------- */

  async stat(targetPath: string): Promise<FileStat | null> {
    const abs = await this.resolvePath(targetPath);
    const quoted = posixQuote(abs);
    // 跨平台探测：GNU（Linux）与 BSD（macOS / Loopback）都可用。
    const script = [
      `if [ -d ${quoted} ]; then`,
      '  kind=directory',
      `elif [ -f ${quoted} ]; then`,
      '  kind=file',
      'else',
      '  echo MISSING',
      '  exit 0',
      'fi',
      `size=$(wc -c < ${quoted} 2>/dev/null | tr -d ' ')`,
      'mtime=$(stat -c %Y ' + quoted + ' 2>/dev/null || stat -f %m ' + quoted + ' 2>/dev/null || echo 0)',
      'printf "%s|%s|%s\\n" "$kind" "${size:-0}" "${mtime:-0}"',
    ].join('\n');
    const result = await this.transport.exec(script, { timeoutMs: 20_000 });
    if (result.exitCode !== 0) return null;
    const line = result.stdout.trim();
    if (!line || line === 'MISSING') return null;
    const [kind, size, mtime] = line.split('|');
    const modifiedMs = Number(mtime ?? '0') * 1000;
    return {
      size: Number(size ?? '0'),
      isDirectory: kind === 'directory',
      isFile: kind === 'file',
      modifiedAt: new Date(Number.isFinite(modifiedMs) ? modifiedMs : 0).toISOString(),
    };
  }

  async readFile(
    targetPath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<FileReadResult> {
    const abs = await this.resolvePath(targetPath);
    const quoted = posixQuote(abs);
    const exists = await this.stat(abs);
    if (!exists || !exists.isFile) {
      throw new EnvironmentError(`Cannot read file ${abs}: 文件不存在或不是普通文件`);
    }
    // 远端取全文后在本地按行切片：与 LocalExecutionEnvironment 的行号语义
    // 完全一致（含末尾换行时多出的空行），避免模型看到两套不同的行号口径。
    const script = [`if [ ! -f ${quoted} ]; then echo "__NX_MISSING__"; exit 0; fi`, `cat ${quoted}`].join(
      '\n',
    );
    const result = await this.transport.exec(script, { timeoutMs: 60_000 });
    if (result.exitCode !== 0) {
      throw new EnvironmentError(`Cannot read file ${abs}: ${result.stderr.trim()}`);
    }
    const raw = result.stdout;
    if (raw.startsWith('__NX_MISSING__')) {
      throw new EnvironmentError(`Cannot read file ${abs}: 文件不存在`);
    }
    const lines = raw.split('\n');
    const totalLines = lines.length;
    const startLine = Math.max(1, options?.startLine ?? 1);
    const endLine = Math.min(totalLines, options?.endLine ?? totalLines);
    const slice = lines.slice(startLine - 1, endLine);
    return {
      content: slice.join('\n'),
      startLine,
      endLine,
      totalLines,
      truncated: startLine > 1 || endLine < totalLines,
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
  }

  /* --------------------------- 写入 --------------------------- */

  async writeFile(targetPath: string, content: string): Promise<void> {
    const abs = await this.resolvePath(targetPath);
    const dir = path.posix.dirname(abs);
    const tmp = path.posix.join(dir, `.nexus-tmp-${process.pid}-${Date.now()}`);
    // 内容经 stdin 管道流式写入，绝不作为命令行参数传递。
    const script = [
      `mkdir -p -- ${posixQuote(dir)}`,
      `cat > ${posixQuote(tmp)}`,
      `mv -f -- ${posixQuote(tmp)} ${posixQuote(abs)}`,
    ].join(' && ');
    const result = await this.transport.exec(script, {
      stdin: Buffer.from(content, 'utf8'),
      timeoutMs: 60_000,
    });
    if (result.exitCode !== 0) {
      throw new EnvironmentError(`写入远端文件失败：${result.stderr.trim()}`);
    }
  }

  /** 删除远端文件（供远程检查点回滚删除新建文件）。 */
  async deleteFile(targetPath: string): Promise<void> {
    const abs = await this.resolvePath(targetPath);
    // `unlink` 优先：POSIX 标准命令，Linux / macOS 均可用，
    // 且不依赖 `rm` 的可选项解析（避免不同 userland 的行为差异）。
    const result = await this.transport.exec(
      `unlink ${posixQuote(abs)} 2>/dev/null || rm -f -- ${posixQuote(abs)}`,
      { timeoutMs: 20_000 },
    );
    if (result.exitCode !== 0) {
      throw new EnvironmentError(`删除远端文件失败：${result.stderr.trim()}`);
    }
  }

  /* --------------------------- 搜索 --------------------------- */

  async glob(pattern: string, options?: GlobOptions): Promise<string[]> {
    const cwd = options?.cwd
      ? await this.resolvePath(options.cwd)
      : await this.resolveWorkspaceRoot();
    const quotedCwd = posixQuote(cwd);
    const ignore = options?.ignore ?? ['.git/**', 'node_modules/**', 'dist/**'];
    const max = options?.maxResults ?? 200;

    // 优先 rg（远端有 ripgrep 时更快）
    const rgArgs = ['--files', '--no-messages'];
    for (const ig of ignore) rgArgs.push('--glob', `!${ig}`);
    rgArgs.push('--glob', pattern, '.');
    const rg = await this.transport.exec(
      `cd -- ${quotedCwd} && rg ${rgArgs.map(posixQuote).join(' ')}`,
      { timeoutMs: 30_000 },
    );
    if (rg.exitCode !== 0 && rg.exitCode !== 1) {
      // 127 = 命令不存在 → 回退 find
      const fallback = await this.transport.exec(
        `cd -- ${quotedCwd} && find . -type d \\( -name '.git' -o -name 'node_modules' -o -name 'dist' \\) -prune -o -type f -print`,
        { timeoutMs: 30_000 },
      );
      if (fallback.exitCode !== 0) return [];
      const files = fallback.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .filter((line) => matchGlob(line.replace(/^\.\//, ''), pattern))
        .map((line) => path.posix.resolve(cwd, line.replace(/^\.\//, '')));
      return files.sort().slice(0, max);
    }
    const files = rg.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => path.posix.resolve(cwd, line.replace(/^\.\//, '')));
    return files.sort().slice(0, max);
  }

  async grep(query: GrepOptions): Promise<GrepMatch[]> {
    const root = query.path
      ? await this.resolvePath(query.path)
      : await this.resolveWorkspaceRoot();
    const max = query.maxResults ?? 200;
    const rgArgs = ['--json', '--no-messages', '--max-count', String(max)];
    if (!query.caseSensitive) rgArgs.push('-i');
    if (query.glob) rgArgs.push('--glob', query.glob);
    rgArgs.push('--regexp', query.pattern, '.');
    const rg = await this.transport.exec(
      `cd -- ${posixQuote(root)} && rg ${rgArgs.map(posixQuote).join(' ')}`,
      { timeoutMs: 30_000 },
    );
    if (rg.exitCode === 127) {
      // 无 rg → 回退 grep -rnI
      // 铁律：`-i` 必须与 `-rnI` 合并成同一个参数（`-rnIi`），
      // 否则会退化成独立参数 `i` 被当成文件名；同时用 `--` 分隔符
      // 隔断选项，避免以 `-` 开头的正则被当成 grep 选项。
      const grepArgs = [query.caseSensitive ? '-rnI' : '-rnIi', '--', query.pattern, '.'];
      const fallback = await this.transport.exec(
        `cd -- ${posixQuote(root)} && grep ${grepArgs.map(posixQuote).join(' ')}`,
        { timeoutMs: 30_000 },
      );
      if (fallback.exitCode !== 0 && fallback.exitCode !== 1) return [];
      return fallback.stdout
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .map((line) => {
          const match = /^(.+?):(\d+):(.*)$/.exec(line);
          if (!match) return null;
          return {
            file: path.posix.resolve(root, (match[1] ?? '').replace(/^\.\//, '')),
            line: Number(match[2] ?? '0'),
            text: match[3] ?? '',
          };
        })
        .filter((m): m is GrepMatch => m !== null)
        .slice(0, max);
    }
    if (rg.exitCode !== 0 && rg.exitCode !== 1) return [];
    const matches: GrepMatch[] = [];
    for (const raw of rg.stdout.split('\n')) {
      if (!raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw) as {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        if (
          parsed.type === 'match' &&
          parsed.data?.path?.text &&
          parsed.data.line_number !== undefined
        ) {
          matches.push({
            file: path.posix.resolve(root, parsed.data.path.text),
            line: parsed.data.line_number,
            text: (parsed.data.lines?.text ?? '').replace(/\n$/, ''),
          });
        }
      } catch {
        /* 忽略非 JSON 行 */
      }
    }
    return matches.slice(0, max);
  }

  /* --------------------------- 命令执行 --------------------------- */

  async execCommand(req: ExecCommandRequest, signal: AbortSignal): Promise<ExecCommandResult> {
    const cwd = req.cwd
      ? await this.resolvePath(req.cwd)
      : await this.resolveWorkspaceRoot();
    const timeoutMs = Math.min(req.timeoutMs ?? 60_000, 600_000);
    const exports = Object.entries(req.env ?? {})
      .map(([key, value]) => `export ${key}=${posixQuote(value)}`)
      .join(' && ');
    const script = [`cd -- ${posixQuote(cwd)}`, exports, req.cmd].filter((s) => s.length > 0).join(' && ');
    return this.transport.exec(script, { timeoutMs, signal });
  }
}

/**
 * 轻量 glob 匹配（仅支持 `*`、`**`、`?` 与 `{a,b}` 的常见子集），
 * 供无 rg 的远端回退路径使用。
 */
export function matchGlob(target: string, pattern: string): boolean {
  const regex = globToRegExp(pattern);
  return regex.test(target);
}

function globToRegExp(pattern: string): RegExp {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` 匹配零层或多层目录
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      const end = pattern.indexOf('}', i);
      if (end > 0) {
        const options = pattern.slice(i + 1, end).split(',');
        out += `(?:${options.map((o) => globToRegExp(o).source.replace(/^\^|\$$/g, '')).join('|')})`;
        i = end + 1;
        continue;
      }
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  return new RegExp(`^${out}$`);
}
