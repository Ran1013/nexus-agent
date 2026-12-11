import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ExecCommandResult } from '../types.js';
import type { SshExecOptions, SshProbeResult, SshTransport } from './SshTransport.js';

export interface LoopbackSshTransportOptions {
  profileId?: string;
  /** 本地临时目录：模拟远端服务器的文件系统根。 */
  fakeRemoteRoot: string;
  /** 模拟远端家目录（远端可见的路径）。默认 `<fakeRemoteRoot>/home/dev`。 */
  remoteHome?: string;
}

/**
 * 离线回环 SSH 传输层。
 *
 * 在本地 `/bin/sh -c` 中执行 `SshExecutionEnvironment` 生成的**完全真实的远端
 * POSIX Shell 命令与 stdin 数据流**，因此单元测试与交付自检无需任何真实
 * sshd 或外网服务器即可 100% 验证引号转义、流式读写、搜索降级与回滚闭环。
 *
 * 实现要点：模拟远端的绝对路径本身就是本地真实路径
 * （`<fakeRemoteRoot>/home/dev/...`），因此**无需对命令文本做任何改写**，
 * 被测代码生成的每一条 Shell 命令与每一个引号都原样执行 —— 这才真正验证了
 * `posixQuote()` 的正确性。
 */
export class LoopbackSshTransport implements SshTransport {
  readonly profileId: string;
  readonly targetLabel: string;
  readonly fakeRemoteRoot: string;
  readonly remoteHome: string;

  constructor(options: LoopbackSshTransportOptions) {
    this.profileId = options.profileId ?? 'loopback';
    this.fakeRemoteRoot = path.resolve(options.fakeRemoteRoot);
    this.remoteHome = options.remoteHome
      ? path.resolve(options.remoteHome)
      : path.join(this.fakeRemoteRoot, 'home', 'dev');
    this.targetLabel = `loopback@${this.remoteHome}`;
    fs.mkdirSync(this.remoteHome, { recursive: true });
    fs.mkdirSync(path.join(this.fakeRemoteRoot, 'tmp'), { recursive: true });
  }

  async exec(remoteCommand: string, options?: SshExecOptions): Promise<ExecCommandResult> {
    const timeoutMs = Math.min(options?.timeoutMs ?? 60_000, 600_000);
    const started = Date.now();

    return new Promise<ExecCommandResult>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', remoteCommand], {
        cwd: this.fakeRemoteRoot,
        env: {
          ...process.env,
          // HOME 指向模拟远端家目录：`~` 展开与远端敏感路径判定都基于它。
          HOME: this.remoteHome,
          NEXUS_LOOPBACK_ROOT: this.fakeRemoteRoot,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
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
          reject(new Error('SSH 命令被中止'));
        }
      };
      options?.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`回环执行失败：${err.message}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout,
          stderr,
          exitCode: code ?? 0,
          timedOut,
          durationMs: Date.now() - started,
        });
      });

      if (options?.stdin !== undefined) {
        const buffer = Buffer.isBuffer(options.stdin)
          ? options.stdin
          : Buffer.from(options.stdin, 'utf8');
        child.stdin.on('error', () => {
          /* 远端提前关闭 stdin 时忽略 */
        });
        child.stdin.end(buffer);
      } else {
        child.stdin.end();
      }
    });
  }

  async probe(): Promise<SshProbeResult> {
    const result = await this.exec('uname -srm && printf "%s" "$HOME"', { timeoutMs: 20_000 });
    if (result.exitCode !== 0) {
      return { ok: false, error: result.stderr.trim() || '回环连接失败' };
    }
    const [uname, ...homeParts] = result.stdout.split('\n');
    return {
      ok: true,
      uname: (uname ?? '').trim(),
      remoteHome: homeParts.join('\n').trim() || this.remoteHome,
    };
  }
}
