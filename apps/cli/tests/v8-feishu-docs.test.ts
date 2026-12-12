import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V8 CLI 测试：飞书云文档子命令。
 *
 * 全部用 `os.tmpdir()` 隔离，绝不触碰真实 `~/.nexus-agent`。
 */
describe('V8 CLI：飞书云文档命令', () => {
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

  it('--help 列出 feishu 命令组及其子命令', async () => {
    const root = await runCli(['--help']);
    expect(root.stdout).toContain('feishu');

    const group = await runCli(['feishu', '--help']);
    expect(group.stdout).toContain('docs');
    expect(group.stdout).toContain('import');
    expect(group.stdout).toContain('export');
  });

  it('未配置飞书凭据时命令给出明确中文提示而不是崩溃', async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v8-state-'));
    try {
      const result = await runCli(['feishu', 'docs'], stateRoot);
      // 守护进程会按需拉起；命令本身要么拿到结果，要么给出清晰的失败原因
      expect(result.stdout + result.stderr).toContain('飞书');
    } finally {
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
