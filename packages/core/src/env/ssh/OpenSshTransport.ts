import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { ExecCommandResult } from '../types.js';
import { ValidationError } from '../../errors.js';
import { validateSshTarget, sshTargetLabel } from './validateSshTarget.js';
import type { SshExecOptions, SshProbeResult, SshTransport } from './SshTransport.js';

/**
 * OpenSSH 传输层所需的连接参数。
 *
 * 与协议层的 `SshProfile` 字段一一对应，但额外允许传入
 * 「已物化的私钥文件路径」（pastedKey 模式由 ConfigStore 物化）。
 */
export interface SshTransportConfig {
  profileId: string;
  host: string;
  port: number;
  username?: string;
  authMode: 'keyFile' | 'pastedKey' | 'agent';
  /** 本机私钥路径（keyFile 模式）或已物化的 pastedKey 文件路径。 */
  keyPath?: string;
  connectTimeoutSec: number;
}

/**
 * 真实 SSH 传输实现：调用系统标准 OpenSSH 客户端。
 *
 * 零新增第三方依赖（**不引入 ssh2**，避免 C++ 原生编译）。
 *
 * 安全参数：
 * - `-T`：禁用伪终端，保证 stdout/stderr 纯净；
 * - `BatchMode=yes`：需要口令时立即快速失败，绝不挂死后台进程；
 * - `StrictHostKeyChecking=accept-new`：首次连接信任，主机指纹突变时 fail-closed；
 * - `--` 分隔符：杜绝 `host` / `username` 的 OpenSSH 选项注入；
 * - 私钥以 `-i` 传入并配 `IdentitiesOnly=yes`。
 */
export class OpenSshTransport implements SshTransport {
  readonly profileId: string;
  readonly targetLabel: string;
  private readonly config: SshTransportConfig;

  constructor(config: SshTransportConfig) {
    validateSshTarget({
      host: config.host,
      username: config.username,
      port: config.port,
    });
    this.config = config;
    this.profileId = config.profileId;
    this.targetLabel = sshTargetLabel({
      host: config.host,
      username: config.username,
      port: config.port,
    });
  }

  /** 构造 ssh 参数数组（不含远端命令）。 */
  private buildArgs(): string[] {
    const { config } = this;
    const args: string[] = [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `ConnectTimeout=${config.connectTimeoutSec}`,
      '-p',
      String(config.port),
    ];

    const keyPath = this.resolveKeyPath();
    if (keyPath) {
      args.push('-i', keyPath, '-o', 'IdentitiesOnly=yes');
    }

    // 连接复用：ControlPath 必须远低于 macOS 的 104 字节 sun_path 上限。
    const sha12 = createHash('sha256').update(this.targetLabel).digest('hex').slice(0, 12);
    args.push(
      '-o',
      'ControlMaster=auto',
      '-o',
      'ControlPersist=120s',
      '-o',
      `ControlPath=/tmp/nx-ssh-${sha12}.sock`,
    );

    // 防参数注入：目标地址前固定插入 `--`
    args.push('--', config.username ? `${config.username}@${config.host}` : config.host);
    return args;
  }

  /** 解析私钥路径（展开 `~/`）。 */
  private resolveKeyPath(): string | undefined {
    const raw = this.config.keyPath;
    if (!raw) return undefined;
    if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
    return path.resolve(raw);
  }

  async exec(remoteCommand: string, options?: SshExecOptions): Promise<ExecCommandResult> {
    const args = [...this.buildArgs(), remoteCommand];
    const timeoutMs = Math.min(options?.timeoutMs ?? 60_000, 600_000);
    const started = Date.now();

    return new Promise<ExecCommandResult>((resolve, reject) => {
      const child = spawn('ssh', args, {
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
          reject(new ValidationError('SSH 命令被中止'));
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
        reject(new ValidationError(`无法启动 ssh 客户端：${err.message}`));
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

      // stdin 流式写入：内容绝不作为命令行参数传递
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
    try {
      const result = await this.exec('uname -srm && printf "%s" "$HOME"', { timeoutMs: 20_000 });
      if (result.exitCode !== 0) {
        return { ok: false, error: result.stderr.trim() || 'SSH 连接失败' };
      }
      const [uname, ...homeParts] = result.stdout.split('\n');
      const remoteHome = homeParts.join('\n').trim();
      return {
        ok: true,
        uname: (uname ?? '').trim(),
        remoteHome: remoteHome || undefined,
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
