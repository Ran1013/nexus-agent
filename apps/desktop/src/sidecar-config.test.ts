import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildSeaConfig,
  resolveDaemonPort,
  resolveDesktopStateRoot,
  resolveSidecarBinaryName,
  resolveSidecarEnv,
  resolveTargetTriple,
} from './sidecar-config';

/**
 * V12 桌面端配置与 Sidecar 集成测试。
 *
 * 全离线：
 * - 纯函数用例不碰任何外部资源；
 * - 集成用例在 `os.tmpdir()` 下隔离状态目录，绝不读写用户真实的 `~/.nexus-agent`。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const bundleFile = path.join(repoRoot, 'apps', 'desktop', 'dist', 'nexus-daemon.cjs');
const webDist = path.join(repoRoot, 'apps', 'web', 'dist');

describe('V12 跨平台配置纯函数', () => {
  it('resolveTargetTriple 覆盖 macOS arm64 / x64 与 Windows x64', () => {
    expect(resolveTargetTriple('darwin', 'arm64')).toBe('aarch64-apple-darwin');
    expect(resolveTargetTriple('darwin', 'x64')).toBe('x86_64-apple-darwin');
    expect(resolveTargetTriple('win32', 'x64')).toBe('x86_64-pc-windows-msvc');
    expect(resolveTargetTriple('linux', 'x64')).toBe('x86_64-unknown-linux-gnu');
  });

  it('resolveTargetTriple 对不支持的平台报错', () => {
    expect(() => resolveTargetTriple('darwin', 'ia32')).toThrow(/不支持/);
    expect(() => resolveTargetTriple('win32', 'arm64')).toThrow(/不支持/);
    expect(() => resolveTargetTriple('freebsd', 'x64')).toThrow(/不支持/);
  });

  it('resolveSidecarBinaryName：Windows 带 .exe，macOS 不带', () => {
    expect(resolveSidecarBinaryName('win32', 'x64')).toBe(
      'nexus-daemon-x86_64-pc-windows-msvc.exe',
    );
    expect(resolveSidecarBinaryName('darwin', 'arm64')).toBe(
      'nexus-daemon-aarch64-apple-darwin',
    );
  });

  it('resolveDesktopStateRoot：NEXUS_HOME 优先，其次 HOME / USERPROFILE', () => {
    expect(
      resolveDesktopStateRoot({ NEXUS_HOME: '/custom/state' }, '/home/user'),
    ).toBe(path.resolve('/custom/state'));
    expect(resolveDesktopStateRoot({ HOME: '/home/user' }, '/fallback')).toBe(
      path.join(path.resolve('/home/user'), '.nexus-agent'),
    );
    expect(resolveDesktopStateRoot({ USERPROFILE: 'C:\\Users\\ran' }, 'C:\\fallback')).toBe(
      path.join(path.resolve('C:\\Users\\ran'), '.nexus-agent'),
    );
    expect(resolveDesktopStateRoot({}, '/fallback')).toBe(
      path.join(path.resolve('/fallback'), '.nexus-agent'),
    );
  });

  it('resolveDesktopStateRoot 把空字符串环境变量视为未设置', () => {
    expect(resolveDesktopStateRoot({ NEXUS_HOME: '   ' }, '/home/user')).toBe(
      path.join(path.resolve('/home/user'), '.nexus-agent'),
    );
  });

  it('resolveDaemonPort 只接受非负整数', () => {
    expect(resolveDaemonPort({})).toBeUndefined();
    expect(resolveDaemonPort({ NEXUS_DAEMON_PORT: '' })).toBeUndefined();
    expect(resolveDaemonPort({ NEXUS_DAEMON_PORT: '0' })).toBe(0);
    expect(resolveDaemonPort({ NEXUS_DAEMON_PORT: '3721' })).toBe(3721);
    expect(resolveDaemonPort({ NEXUS_DAEMON_PORT: 'abc' })).toBeUndefined();
    expect(resolveDaemonPort({ NEXUS_DAEMON_PORT: '-1' })).toBeUndefined();
  });

  it('buildSeaConfig 生成可用的 SEA 配置', () => {
    const config = buildSeaConfig('/tmp/nexus-daemon.cjs', '/tmp/nexus.blob');
    expect(config.main).toBe(path.resolve('/tmp/nexus-daemon.cjs'));
    expect(config.output).toBe(path.resolve('/tmp/nexus.blob'));
    expect(config.disableExperimentalSEAWarning).toBe(true);
    expect(config.useSnapshot).toBe(false);
    expect(config.useCodeCache).toBe(false);
  });

  it('resolveSidecarEnv 强制注入状态目录、静态目录与桌面模式', () => {
    const env = resolveSidecarEnv({
      env: { PATH: '/usr/bin', NEXUS_HOME: '/old' },
      stateRoot: '/new/state',
      staticDir: '/new/web',
    });
    expect(env['NEXUS_HOME']).toBe('/new/state');
    expect(env['NEXUS_STATIC_DIR']).toBe('/new/web');
    expect(env['NEXUS_DESKTOP_MODE']).toBe('1');
    expect(env['PATH']).toBe('/usr/bin');
  });
});

describe('V12 单文件 Sidecar 真实启停', () => {
  let stateRoot = '';
  let child: ReturnType<typeof spawn> | null = null;
  let info: { pid: number; port: number; token: string } | null = null;

  beforeAll(async () => {
    if (!fs.existsSync(bundleFile)) {
      throw new Error(`未找到 Sidecar 打包产物：${bundleFile}（请先执行 pnpm run build）`);
    }
    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-desktop-test-'));
    child = spawn(process.execPath, [bundleFile], {
      env: {
        ...process.env,
        NEXUS_HOME: stateRoot,
        NEXUS_DAEMON_PORT: '0',
        NEXUS_STATIC_DIR: webDist,
        NEXUS_DESKTOP_MODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const file = path.join(stateRoot, 'daemon.json');
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
          pid: number;
          port: number;
          token: string;
        };
        info = parsed;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!info) throw new Error('Sidecar 未能在 30 秒内写出 daemon.json');
  }, 40_000);

  afterAll(() => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    if (stateRoot) fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  it('GET /api/health 返回 200 且包含端口', async () => {
    const base = `http://127.0.0.1:${info?.port}`;
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; port: number; pid: number };
    expect(body.ok).toBe(true);
    expect(body.port).toBe(info?.port);
  });

  it('GET / 返回随包分发的 Web 前端', async () => {
    const base = `http://127.0.0.1:${info?.port}`;
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<!doctype html>');
  });

  it('桌面模式放行 tauri Origin，拒绝未知外部 Origin', async () => {
    const base = `http://127.0.0.1:${info?.port}`;
    const headers = { Authorization: `Bearer ${info?.token}` };

    const allowed = await fetch(`${base}/api/sessions`, {
      headers: { ...headers, Origin: 'tauri://localhost' },
    });
    expect(allowed.status).toBe(200);

    const rejected = await fetch(`${base}/api/sessions`, {
      headers: { ...headers, Origin: 'https://evil.example' },
    });
    expect(rejected.status).toBe(403);
  });

  it('写入 daemon.stop 后 3 秒内优雅退出并清理 daemon.json', async () => {
    expect(info).not.toBeNull();
    const stopFile = path.join(stateRoot, 'daemon.stop');
    fs.writeFileSync(stopFile, `${Date.now()}\n`);

    const deadline = Date.now() + 3_000;
    let exited = false;
    while (Date.now() < deadline) {
      if (child?.exitCode !== null && child?.exitCode !== undefined) {
        exited = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(exited).toBe(true);
    expect(fs.existsSync(path.join(stateRoot, 'daemon.json'))).toBe(false);
  }, 15_000);
});
