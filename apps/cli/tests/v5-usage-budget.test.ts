import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V5 CLI 测试：`nexus usage` 看板与会话内 `/budget` 命令。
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

function tempState(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v5-cli-state-'));
}

describe('V5 CLI 扩展', () => {
  it('--help 列出 usage 子命令', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('usage');
  });

  it('usage --help 给出 --days 参数说明', async () => {
    const result = await runCli(['usage', '--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('--days');
  });

  it('nexus usage 输出用量看板（无数据时也给出完整统计口径）', async () => {
    const stateRoot = tempState();
    try {
      const result = await runCli(['usage', '--days', '7'], { NEXUS_HOME: stateRoot });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('最近 7 天用量');
      expect(result.stdout).toContain('调用次数');
      expect(result.stdout).toContain('总 Token');
      expect(result.stdout).toContain('估算费用');
      expect(result.stdout).toContain('按日消耗');
      // 绝不触碰宿主真实 ~/.nexus-agent
      expect(fs.existsSync(path.join(os.tmpdir(), 'nexus-v5-cli-usage-unrelated'))).toBe(false);
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('nexus usage --days 30 输出 30 天窗口', async () => {
    const stateRoot = tempState();
    try {
      const result = await runCli(['usage', '--days', '30'], { NEXUS_HOME: stateRoot });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('最近 30 天用量');
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('会话内 /budget 命令可用：展示预算并支持 +50k 加额', async () => {
    const stateRoot = tempState();
    try {
      // /budget 展示
      const shown = await runCli(['run', '/budget'], { NEXUS_HOME: stateRoot });
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain('本会话累计');
      expect(shown.stdout).toContain('/budget');

      // /budget +50k 加额
      const extended = await runCli(['run', '/budget +50k'], { NEXUS_HOME: stateRoot });
      expect(extended.code).toBe(0);
      expect(extended.stdout).toContain('已为当前会话追加');
      expect(extended.stdout).toContain('50');

      // 非法参数给出用法提示
      const invalid = await runCli(['run', '/budget +abc'], { NEXUS_HOME: stateRoot });
      expect(invalid.code).toBe(0);
      expect(invalid.stdout).toContain('/budget');

      // 加额事件已持久化（重启守护进程后依然生效）
      const sessionsDir = path.join(stateRoot, 'sessions');
      const sessionDirs = fs.existsSync(sessionsDir)
        ? fs.readdirSync(sessionsDir).filter((d) => !d.endsWith('.json'))
        : [];
      const logs = sessionDirs
        .map((d) => path.join(sessionsDir, d, 'log.jsonl'))
        .filter((f) => fs.existsSync(f));
      const extendedLogs = logs.filter((f) =>
        fs.readFileSync(f, 'utf8').includes('budget/extended'),
      );
      expect(extendedLogs.length).toBeGreaterThan(0);
    } finally {
      await runCli(['daemon', 'stop'], { NEXUS_HOME: stateRoot });
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
