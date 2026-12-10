import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

const cliPath = path.resolve(__dirname, '../dist/index.js');

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  options: { input?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: {
        ...process.env,
        NEXUS_HOME: env['NEXUS_HOME'] ?? process.env['NEXUS_HOME'],
        ...env,
      },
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
    // 必须关闭 stdin：交互式命令会等 stdin EOF 才退出
    child.stdin.end(options.input ?? '');
  });
}

describe('CLI 入口', () => {
  it('构建产物存在', () => {
    expect(fs.existsSync(cliPath)).toBe(true);
  });

  it('--help 列出全部子命令', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    for (const command of ['run', 'web', 'daemon', 'model', 'mcp', 'skill', 'cron']) {
      expect(result.stdout).toContain(command);
    }
  });

  it('子命令各自提供 --help', async () => {
    for (const command of ['daemon', 'model', 'mcp', 'skill', 'cron']) {
      const result = await runCli([command, '--help']);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Usage');
    }
  });

  it('daemon status 在未运行时给出友好提示而不是崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-state-'));
    const result = await runCli(['daemon', 'status'], { NEXUS_HOME: stateRoot });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('守护进程');
  });

  it('P1-9 --state-root 生效：daemon status 读取的是指定的状态目录', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-sr-'));
    // 造一个「进程存活」的 daemon.json：若 --state-root 未生效，CLI 就会去读默认目录
    fs.writeFileSync(
      path.join(stateRoot, 'daemon.json'),
      JSON.stringify({
        pid: process.pid,
        port: 45999,
        token: 'fake-token',
        startedAt: new Date().toISOString(),
        version: '1.0.0',
      }),
    );

    const result = await runCli(['--state-root', stateRoot, 'daemon', 'status'], {
      NEXUS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-default-')),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('45999');
  });

  it('P1-9 nexus / --chat / --state-root 都能进入默认交互动作而不被 commander 吞掉', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-def-'));
    // stdin 立即结束：交互式会话会立刻退出（同时验证进程不会挂住）
    const result = await runCli(['--state-root', stateRoot], {}, { input: '' });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('unknown command');
    // 必须真的进入了交互式会话（否则被 timeout 杀掉也会得到 code=0）
    expect(result.stdout).toContain('工作目录');
    // 清理：该状态目录下拉起的守护进程
    await runCli(['--state-root', stateRoot, 'daemon', 'stop']);
  });
});
