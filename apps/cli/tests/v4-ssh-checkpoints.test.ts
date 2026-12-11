import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V4 CLI 测试。
 *
 * 所有用例都在 `os.tmpdir()` 隔离的 stateRoot 上运行，
 * 守护进程在 `finally` 中被干净停止，测试退出后零残留进程。
 */
function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, NEXUS_DAEMON_PORT: '0', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });
    child.stdin.end('');
  });
}

describe('V4 CLI 扩展', () => {
  it('--help 列出 ssh 与 checkpoints 子命令', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('ssh');
    expect(result.stdout).toContain('checkpoints');
    expect(result.stdout).toContain('--ssh');
  });

  it('ssh 与 checkpoints 子命令各自提供 --help', async () => {
    for (const command of ['ssh', 'checkpoints']) {
      const result = await runCli([command, '--help']);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Usage');
    }
    const sshHelp = await runCli(['ssh', '--help']);
    for (const sub of ['list', 'add', 'test', 'remove']) {
      expect(sshHelp.stdout).toContain(sub);
    }
    const cpHelp = await runCli(['checkpoints', '--help']);
    for (const sub of ['status', 'prune', 'clear']) {
      expect(cpHelp.stdout).toContain(sub);
    }
  });

  it('ssh list 在无档案时给出友好提示', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-cli-state-'));
    try {
      const result = await runCli(['ssh', 'list'], { NEXUS_HOME: stateRoot });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('SSH');
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('checkpoints status / prune / clear 可用，且不触碰宿主真实 ~/.nexus-agent', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-cli-cp-'));
    const realHome = path.join(os.homedir(), '.nexus-agent');
    const realExistedBefore = fs.existsSync(realHome);
    try {
      const status = await runCli(['checkpoints', 'status'], { NEXUS_HOME: stateRoot });
      expect(status.code).toBe(0);
      expect(status.stdout).toContain('影子快照库');

      const prune = await runCli(['checkpoints', 'prune'], { NEXUS_HOME: stateRoot });
      expect(prune.code).toBe(0);
      expect(prune.stdout).toContain('清理完成');

      const clear = await runCli(['checkpoints', 'clear'], { NEXUS_HOME: stateRoot });
      expect(clear.code).toBe(0);
      expect(clear.stdout).toContain('清空');

      // 宿主真实家目录不得被创建 / 修改
      expect(fs.existsSync(realHome)).toBe(realExistedBefore);
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('ssh add 后 ssh list 可见，且列表不含明文私钥', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v4-cli-ssh-'));
    try {
      const pem = [
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
        '-----END OPENSSH PRIVATE KEY-----',
      ].join('\n');
      const add = await runCli(
        [
          'ssh',
          'add',
          'prod',
          '--name',
          '生产机',
          '--host',
          '10.0.1.8',
          '--port',
          '2222',
          '--username',
          'ubuntu',
          '--auth-mode',
          'pastedKey',
          '--private-key',
          pem,
          '--workspace',
          '~/app',
        ],
        { NEXUS_HOME: stateRoot },
      );
      expect(add.code).toBe(0);

      const list = await runCli(['ssh', 'list'], { NEXUS_HOME: stateRoot });
      expect(list.code).toBe(0);
      expect(list.stdout).toContain('prod');
      expect(list.stdout).toContain('ubuntu@10.0.1.8:2222');
      expect(list.stdout).not.toContain('BEGIN OPENSSH PRIVATE KEY');

      // 磁盘上必须是密文
      const raw = fs.readFileSync(path.join(stateRoot, 'config', 'ssh.json'), 'utf8');
      expect(raw).toContain('nx1:');
      expect(raw).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
