import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import fastGlob from 'fast-glob';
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
} from './types.js';

const DEFAULT_IGNORE = ['.git/**', 'node_modules/**', 'dist/**', '.next/**', 'build/**', 'coverage/**'];

export interface LocalEnvironmentOptions {
  workspaceRoot: string;
  /** 额外的可写目录（例如系统临时目录）。 */
  extraWritableRoots?: string[];
}

/** 本地执行环境实现。 */
export class LocalExecutionEnvironment implements ExecutionEnvironment {
  readonly kind = 'local' as const;
  readonly workspaceRoot: string;
  readonly extraWritableRoots: string[];

  constructor(options: LocalEnvironmentOptions) {
    this.workspaceRoot = realpathSafe(path.resolve(options.workspaceRoot));
    this.extraWritableRoots = (options.extraWritableRoots ?? []).map((p) => realpathSafe(path.resolve(p)));
  }

  async resolvePath(targetPath: string): Promise<string> {
    if (!targetPath) return this.workspaceRoot;
    const resolved = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(this.workspaceRoot, targetPath);
    return resolved;
  }

  async readFile(
    targetPath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<FileReadResult> {
    const abs = await this.resolvePath(targetPath);
    let raw: string;
    try {
      raw = await fsp.readFile(abs, 'utf8');
    } catch (err) {
      throw new EnvironmentError(`Cannot read file ${abs}: ${(err as Error).message}`);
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

  async writeFile(targetPath: string, content: string): Promise<void> {
    const abs = await this.resolvePath(targetPath);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf8');
  }

  async stat(targetPath: string): Promise<FileStat | null> {
    const abs = await this.resolvePath(targetPath);
    try {
      const st = await fsp.stat(abs);
      return {
        size: st.size,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
        modifiedAt: st.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  async glob(pattern: string, options?: GlobOptions): Promise<string[]> {
    const cwd = options?.cwd ? path.resolve(options.cwd) : this.workspaceRoot;
    const ignore = options?.ignore ?? DEFAULT_IGNORE;
    const results = await fastGlob(pattern, {
      cwd,
      ignore,
      dot: false,
      absolute: options?.absolute ?? true,
      onlyFiles: true,
      followSymbolicLinks: false,
    });
    const limited = options?.maxResults ? results.slice(0, options.maxResults) : results;
    return limited.sort();
  }

  async grep(query: GrepOptions): Promise<GrepMatch[]> {
    const root = query.path ? path.resolve(query.path) : this.workspaceRoot;
    const max = query.maxResults ?? 200;
    const ignore = query.ignore ?? DEFAULT_IGNORE;

    const rg = await this.findRipgrep();
    if (rg) {
      const matches = await this.grepWithRipgrep(rg, query, root, max, ignore);
      if (matches) return matches;
    }
    return this.grepWithNode(query, root, max, ignore);
  }

  private async findRipgrep(): Promise<string | null> {
    return new Promise((resolve) => {
      const child = spawn('rg', ['--version'], { stdio: 'ignore' });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code === 0 ? 'rg' : null));
    });
  }

  private grepWithRipgrep(
    rg: string,
    query: GrepOptions,
    root: string,
    max: number,
    ignore: string[],
  ): Promise<GrepMatch[] | null> {
    return new Promise((resolve) => {
      const args = ['--json', '--no-messages', '--max-count', String(max)];
      if (!query.caseSensitive) args.push('-i');
      if (query.glob) args.push('--glob', query.glob);
      for (const ig of ignore) args.push('--glob', `!${ig}`);
      args.push('--regexp', query.pattern, root);

      const child = spawn(rg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let buffer = '';
      const matches: GrepMatch[] = [];
      let failed = false;

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          try {
            const parsed = JSON.parse(line) as {
              type?: string;
              data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
            };
            if (
              parsed.type === 'match' &&
              parsed.data?.path?.text &&
              parsed.data.line_number !== undefined
            ) {
              matches.push({
                file: parsed.data.path.text,
                line: parsed.data.line_number,
                text: (parsed.data.lines?.text ?? '').replace(/\n$/, ''),
              });
            }
          } catch {
            /* 忽略非 JSON 行 */
          }
          idx = buffer.indexOf('\n');
        }
      });
      child.on('error', () => {
        failed = true;
        resolve(null);
      });
      child.on('close', (code) => {
        if (failed) return resolve(null);
        if (code !== 0 && code !== 1) return resolve(null);
        resolve(matches.slice(0, max));
      });
    });
  }

  private async grepWithNode(
    query: GrepOptions,
    root: string,
    max: number,
    ignore: string[],
  ): Promise<GrepMatch[]> {
    const matches: GrepMatch[] = [];
    const files = await this.glob('**/*', { cwd: root, ignore, absolute: true });
    const re = new RegExp(query.pattern, query.caseSensitive ? '' : 'i');
    for (const file of files) {
      if (matches.length >= max) break;
      if (query.glob && !matchesGlob(file, query.glob)) continue;
      let content: string;
      try {
        content = await fsp.readFile(file, 'utf8');
      } catch {
        continue;
      }
      if (content.includes('\u0000')) continue;
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (re.test(line)) {
          matches.push({ file, line: i + 1, text: line });
          if (matches.length >= max) break;
        }
      }
    }
    return matches;
  }

  async execCommand(req: ExecCommandRequest, signal: AbortSignal): Promise<ExecCommandResult> {
    const cwd = req.cwd ? path.resolve(req.cwd) : this.workspaceRoot;
    const timeoutMs = Math.min(req.timeoutMs ?? 60_000, 600_000);
    const started = Date.now();

    return new Promise<ExecCommandResult>((resolve, reject) => {
      const child = spawn('/bin/bash', ['-lc', req.cmd], {
        cwd,
        env: { ...process.env, ...(req.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      const onAbort = (): void => {
        child.kill('SIGKILL');
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new EnvironmentError('Command aborted'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      const finish = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({
          stdout,
          stderr,
          exitCode,
          timedOut,
          durationMs: Date.now() - started,
        });
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(new EnvironmentError(`Failed to execute command: ${err.message}`));
      });
      child.on('close', (code) => finish(code ?? (timedOut ? 124 : 0)));
    });
  }

  /** 同步判断路径是否存在（供沙箱围栏使用，避免额外 IO 异常）。 */
  existsSync(targetPath: string): boolean {
    try {
      return fs.existsSync(targetPath);
    } catch {
      return false;
    }
  }
}

function realpathSafe(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

function matchesGlob(file: string, glob: string): boolean {  const re = new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\//g, '(?:.*/)?')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '.')}$`,
  );
  return re.test(file);
}
