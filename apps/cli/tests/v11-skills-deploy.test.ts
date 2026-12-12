import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');

/**
 * V11 CLI 测试：技能插件工作台命令与守护进程服务安装命令。
 *
 * 全部用 `os.tmpdir()` 隔离：绝不写入真实 ~/Library/LaunchAgents、
 * ~/.config/systemd/user 或 ~/.nexus-agent，也绝不调用真实 launchctl / systemctl。
 */
describe('V11 CLI：技能与插件命令', () => {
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

  it('--help 列出 skills 与 plugins 命令组', async () => {
    const result = await runCli(['--help']);
    expect(result.stdout).toContain('skills');
    expect(result.stdout).toContain('plugins');
  });

  it('skills --help 列出 list / show / enable / disable / install-template / delete', async () => {
    const result = await runCli(['skills', '--help']);
    expect(result.stdout).toContain('list');
    expect(result.stdout).toContain('show');
    expect(result.stdout).toContain('enable');
    expect(result.stdout).toContain('disable');
    expect(result.stdout).toContain('install-template');
    expect(result.stdout).toContain('delete');
  });

  it('plugins --help 列出 list 子命令', async () => {
    const result = await runCli(['plugins', '--help']);
    expect(result.stdout).toContain('list');
  });
});

describe('V11 CLI：守护进程服务安装命令', () => {
  function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliPath, ...args],
        { env: { ...process.env }, timeout: 30_000 },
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

  it('daemon --help 列出 install / uninstall / service-status', async () => {
    const result = await runCli(['daemon', '--help']);
    expect(result.stdout).toContain('install');
    expect(result.stdout).toContain('uninstall');
    expect(result.stdout).toContain('service-status');
  });

  it('daemon install --dry-run 只输出内容，不落盘', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v11-cli-dry-'));
    const result = await runCli([
      'daemon',
      'install',
      '--platform',
      'darwin',
      '--dry-run',
      '--target-dir',
      targetDir,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('[dry-run]');
    expect(result.stdout).toContain('<key>Label</key>');
    expect(fs.readdirSync(targetDir)).toEqual([]);
  });

  it('daemon install 生成 plist 到指定目录，service-status 可查询', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v11-cli-target-'));
    const install = await runCli([
      'daemon',
      'install',
      '--platform',
      'darwin',
      '--target-dir',
      targetDir,
      '--name',
      'nexus',
    ]);
    expect(install.code).toBe(0);
    const file = path.join(targetDir, 'com.nexus-agent.daemon.nexus.plist');
    expect(fs.existsSync(file)).toBe(true);

    const status = await runCli([
      'daemon',
      'service-status',
      '--platform',
      'darwin',
      '--target-dir',
      targetDir,
      '--name',
      'nexus',
    ]);
    expect(status.stdout).toContain('已安装');
    expect(status.stdout).toContain(file);
  });

  it('daemon install 生成 systemd unit，uninstall 后文件消失', async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-v11-cli-systemd-'));
    const install = await runCli([
      'daemon',
      'install',
      '--platform',
      'linux',
      '--target-dir',
      targetDir,
      '--name',
      'nexus',
    ]);
    expect(install.code).toBe(0);
    const file = path.join(targetDir, 'nexus.service');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain('[Install]');

    const uninstall = await runCli([
      'daemon',
      'uninstall',
      '--platform',
      'linux',
      '--target-dir',
      targetDir,
      '--name',
      'nexus',
    ]);
    expect(uninstall.code).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('daemon install 非法 --platform 被拒绝', async () => {
    const result = await runCli(['daemon', 'install', '--platform', 'windows']);
    expect(result.code).not.toBe(0);
  });

  it('测试期间真实系统服务目录未被写入', () => {
    const realLaunchd = path.join(os.homedir(), 'Library', 'LaunchAgents');
    const realSystemd = path.join(os.homedir(), '.config', 'systemd', 'user');
    const launched = fs.existsSync(realLaunchd)
      ? fs.readdirSync(realLaunchd).filter((f) => f.includes('nexus-agent'))
      : [];
    const systemd = fs.existsSync(realSystemd)
      ? fs.readdirSync(realSystemd).filter((f) => f.includes('nexus'))
      : [];
    expect(launched).toEqual([]);
    expect(systemd).toEqual([]);
  });
});
