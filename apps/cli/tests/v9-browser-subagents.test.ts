import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V9 CLI 测试：浏览器与子任务子命令。
 *
 * 全部用 `os.tmpdir()` 隔离，绝不触碰真实 `~/.nexus-agent`；
 * 浏览器相关命令只读配置、绝不启动真实 Chrome。
 */
describe('V9 CLI：浏览器与子任务命令', () => {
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

  it('--help 列出 browser 与 subagents 命令组', async () => {
    const root = await runCli(['--help']);
    expect(root.stdout).toContain('browser');
    expect(root.stdout).toContain('subagents');
  });

  it('browser --help 列出 status / enable / disable / stop 子命令', async () => {
    const group = await runCli(['browser', '--help']);
    expect(group.stdout).toContain('status');
    expect(group.stdout).toContain('enable');
    expect(group.stdout).toContain('disable');
    expect(group.stdout).toContain('stop');
  });

  it('subagents --help 列出 list / logs / cancel / cleanup 子命令', async () => {
    const group = await runCli(['subagents', '--help']);
    expect(group.stdout).toContain('list');
    expect(group.stdout).toContain('logs');
    expect(group.stdout).toContain('cancel');
    expect(group.stdout).toContain('cleanup');
  });

  it('browser status 输出浏览器配置与运行态', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v9-state-'));
    try {
      const result = await runCli(['browser', 'status'], stateRoot);
      expect(result.stdout).toContain('浏览器配置');
      expect(result.stdout).toContain('连接模式');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('browser enable / disable 往返切换总开关', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v9-state2-'));
    try {
      const enabled = await runCli(['browser', 'enable'], stateRoot);
      expect(enabled.stdout).toContain('已开启');

      const disabled = await runCli(['browser', 'disable'], stateRoot);
      expect(disabled.stdout).toContain('已关闭');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('subagents list 在没有子任务时给出明确提示', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v9-state3-'));
    try {
      const result = await runCli(['subagents', 'list', '--session', 'no-such-session'], stateRoot);
      expect(result.stdout + result.stderr).toContain('子任务');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('subagents list 缺少 --session 参数时报错', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v9-state4-'));
    try {
      const result = await runCli(['subagents', 'list'], stateRoot);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('--session');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
