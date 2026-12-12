import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V10 CLI 测试：cron runs / webhooks / context / compact 子命令。
 *
 * 全部用 `os.tmpdir()` 隔离，绝不触碰真实 `~/.nexus-agent`；
 * 只做只读查询与帮助信息校验，不做任何破坏性操作。
 */
describe('V10 CLI：自动化与上下文命令', () => {
  function runCli(
    args: string[],
    stateRoot?: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliPath, ...args],
        {
          env: {
            ...process.env,
            ...(stateRoot ? { NEXUS_HOME: stateRoot } : {}),
          },
          timeout: 30_000,
        },
        (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: number }).code === 'number'
              ? (err as { code: number }).code
              : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }

  it('--help 列出 webhooks 命令组', async () => {
    const result = await runCli(['--help']);
    expect(result.stdout).toContain('webhooks');
  });

  it('cron --help 列出 runs 子命令', async () => {
    const result = await runCli(['cron', '--help']);
    expect(result.stdout).toContain('runs');
  });

  it('webhooks --help 列出 list / create / delete 子命令', async () => {
    const result = await runCli(['webhooks', '--help']);
    expect(result.stdout).toContain('list');
    expect(result.stdout).toContain('create');
    expect(result.stdout).toContain('delete');
  });

  it('--help 列出 context 与 compact 命令', async () => {
    const result = await runCli(['--help']);
    expect(result.stdout).toContain('context');
    expect(result.stdout).toContain('compact');
  });

  it('webhooks list 在没有 Webhook 时给出友好提示', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v10-state-'));
    try {
      const result = await runCli(['webhooks', 'list'], stateRoot);
      expect(result.stdout).toContain('尚未创建入站 Webhook');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('cron runs 在没有运行记录时给出友好提示', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v10-state2-'));
    try {
      const result = await runCli(['cron', 'runs', 'missing-task'], stateRoot);
      expect(result.stdout).toContain('暂无运行记录');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('context 对不存在的会话给出明确错误而不是崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v10-state3-'));
    try {
      const result = await runCli(['context', 'missing-session'], stateRoot);
      // 命令应正常退出（不抛未捕获异常），错误信息写进输出
      expect(result.stdout + result.stderr).not.toContain('Unhandled');
      expect(result.stdout + result.stderr).toContain('会话');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('compact 对不存在的会话给出明确错误而不是崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v10-state4-'));
    try {
      const result = await runCli(['compact', 'missing-session'], stateRoot);
      expect(result.stdout + result.stderr).not.toContain('Unhandled');
      expect(result.stdout + result.stderr).toContain('会话');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('webhooks list 绝不打印明文密钥', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v10-state5-'));
    try {
      const result = await runCli(['webhooks', 'list'], stateRoot);
      expect(result.stdout).not.toMatch(/nx1:[A-Za-z0-9+/=_-]+/);
      expect(result.stdout).not.toMatch(/[a-f0-9]{32,}/);
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
