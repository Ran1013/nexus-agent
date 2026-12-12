import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  escapeSystemdValue,
  escapeXml,
  getServiceStatus,
  installService,
  launchdLabel,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveServiceFilePath,
  serviceFileName,
  uninstallService,
} from '../src/deploy/ServiceGenerator.js';
import type { DaemonServiceSpec } from '@nexus/protocol';
import { ValidationError } from '../src/errors.js';

/**
 * V11 M2：守护进程服务生成器与容器化打包配置。
 *
 * 全离线：所有安装 / 卸载 / 状态查询都落在 os.tmpdir() 下，
 * **绝不**触碰真实 ~/Library/LaunchAgents、~/.config/systemd/user 或 ~/.nexus-agent，
 * 也**绝不**调用真实 launchctl / systemctl / docker 命令。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SPEC: DaemonServiceSpec = {
  name: 'nexus',
  executable: '/usr/local/bin/nexus',
  args: ['daemon', 'start'],
  workingDirectory: '/tmp/nexus-work',
  env: { NEXUS_LANG: 'zh-CN' },
  logDirectory: '/tmp/nexus-logs',
  stateRoot: '/tmp/nexus-state',
  port: 4318,
};

const REPO_ROOT = path.resolve(__dirname, '../../..');

describe('V11 M2：launchd plist 渲染', () => {
  it('生成合法的 plist 结构（含 Label / ProgramArguments / RunAtLoad / KeepAlive）', () => {
    const plist = renderLaunchdPlist(SPEC);
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(plist).toContain('<!DOCTYPE plist PUBLIC');
    expect(plist).toContain('<key>Label</key>');
    expect(plist).toContain(`<string>${launchdLabel('nexus')}</string>`);
    expect(plist).toContain('<key>ProgramArguments</key>');
    expect(plist).toContain('<string>/usr/local/bin/nexus</string>');
    expect(plist).toContain('<string>daemon</string>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<key>StandardOutPath</key>');
    expect(plist).toContain('<key>StandardErrorPath</key>');
    expect(plist).toContain('</plist>');
  });

  it('环境变量写入 EnvironmentVariables（含 NEXUS_HOME 与 PORT）', () => {
    const plist = renderLaunchdPlist(SPEC);
    expect(plist).toContain('<key>EnvironmentVariables</key>');
    expect(plist).toContain('<key>NEXUS_LANG</key>');
    expect(plist).toContain('<key>NEXUS_HOME</key>');
    expect(plist).toContain('<key>PORT</key>');
    expect(plist).toContain('<string>4318</string>');
  });

  it('XML 特殊字符被严格转义', () => {
    const hostile: DaemonServiceSpec = {
      ...SPEC,
      executable: '/bin/a&b',
      args: ['<script>', 'x"y', "z'w"],
      workingDirectory: '/tmp/a&b<c>',
    };
    const plist = renderLaunchdPlist(hostile);
    expect(plist).toContain('&amp;');
    expect(plist).toContain('&lt;script&gt;');
    expect(plist).toContain('&quot;');
    expect(plist).toContain('&apos;');
    expect(plist).not.toContain('<script>');
    expect(escapeXml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&apos;');
  });

  it('服务名非法（含路径穿越）时拒绝渲染', () => {
    expect(() => renderLaunchdPlist({ ...SPEC, name: '../evil' })).toThrow(ValidationError);
    expect(() => renderLaunchdPlist({ ...SPEC, name: 'bad name' })).toThrow(ValidationError);
  });
});

describe('V11 M2：systemd unit 渲染', () => {
  it('生成含 [Unit] / [Service] / [Install] 三段与 Restart=on-failure', () => {
    const unit = renderSystemdUnit(SPEC);
    expect(unit).toContain('[Unit]');
    expect(unit).toContain('[Service]');
    expect(unit).toContain('[Install]');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('ExecStart=/usr/local/bin/nexus daemon start');
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).toContain('Environment=');
    expect(unit).toContain('NEXUS_HOME=/tmp/nexus-state');
    expect(unit).toContain('PORT=4318');
  });

  it('换行 / NUL / 控制字符被拒绝（防止 unit 语法注入）', () => {
    expect(() => escapeSystemdValue('a\nb')).toThrow(ValidationError);
    expect(() => escapeSystemdValue('a\0b')).toThrow(ValidationError);
    expect(() => escapeSystemdValue('a\x07b')).toThrow(ValidationError);
    expect(() =>
      renderSystemdUnit({ ...SPEC, executable: '/bin/echo\nExecStartPre=/bin/evil' }),
    ).toThrow(ValidationError);
  });

  it('环境变量名非法时拒绝渲染', () => {
    expect(() => renderSystemdUnit({ ...SPEC, env: { 'BAD-NAME': 'x' } })).toThrow(
      ValidationError,
    );
  });
});

describe('V11 M2：安装 / 卸载 / 状态（全流程隔离在 os.tmpdir）', () => {
  it('dryRun 只返回内容，绝不落盘', async () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    const result = await installService(SPEC, { platform: 'darwin', targetDir, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.installed).toBe(false);
    expect(result.content).toContain('<key>Label</key>');
    expect(fs.readdirSync(targetDir)).toEqual([]);
  });

  it('installService 把 plist 写入注入的 targetDir', async () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    const result = await installService(SPEC, { platform: 'darwin', targetDir });
    expect(result.installed).toBe(true);
    expect(result.filePath).toBe(path.join(targetDir, serviceFileName('darwin', 'nexus')));
    expect(fs.existsSync(result.filePath)).toBe(true);
    expect(fs.readFileSync(result.filePath, 'utf8')).toContain(launchdLabel('nexus'));
  });

  it('installService 把 systemd unit 写入注入的 targetDir', async () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    const result = await installService(SPEC, { platform: 'linux', targetDir });
    expect(result.filePath).toBe(path.join(targetDir, 'nexus.service'));
    expect(fs.readFileSync(result.filePath, 'utf8')).toContain('[Install]');
  });

  it('getServiceStatus 反映文件是否存在', async () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    const before = await getServiceStatus(SPEC, { platform: 'linux', targetDir });
    expect(before.installed).toBe(false);

    await installService(SPEC, { platform: 'linux', targetDir });
    const after = await getServiceStatus(SPEC, { platform: 'linux', targetDir });
    expect(after.installed).toBe(true);
    expect(after.content).toContain('[Service]');
  });

  it('uninstallService 删除服务文件', async () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    await installService(SPEC, { platform: 'darwin', targetDir });
    const removed = await uninstallService(SPEC, { platform: 'darwin', targetDir });
    expect(removed.installed).toBe(false);
    expect(fs.existsSync(removed.filePath)).toBe(false);
  });

  it('resolveServiceFilePath 使用注入目录，不触碰真实系统目录', () => {
    const targetDir = tempDir('nexus-v11-m2-target-');
    const resolved = resolveServiceFilePath('linux', SPEC, { targetDir });
    expect(resolved.startsWith(path.resolve(targetDir))).toBe(true);
    expect(resolved).not.toContain('.config/systemd/user');
  });

  it('真实系统服务目录在测试期间保持原样（未被写入）', () => {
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

describe('V11 M2：容器化打包配置（静态校验）', () => {
  it('Dockerfile 使用非 root 用户并内置 HEALTHCHECK', () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('/api/health');
    expect(dockerfile).toContain('ENV NEXUS_HOME=/data');
    expect(dockerfile).toContain('ENV HOST=0.0.0.0');
    expect(dockerfile).toContain('ENV PORT=4318');
    // 不允许出现 root 用户运行
    expect(dockerfile).not.toMatch(/^USER root$/m);
  });

  it('docker-compose.yml 默认仅绑定 127.0.0.1:4318:4318', () => {
    const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('"127.0.0.1:4318:4318"');
    // 端口映射段里不允许出现 0.0.0.0 绑定（注释中的说明文字不算）
    const portsSection = compose.split('ports:')[1]?.split('volumes:')[0] ?? '';
    expect(portsSection).not.toMatch(/0\.0\.0\.0/);
    expect(compose).toContain('/data');
  });

  it('.dockerignore 排除 node_modules / .git / dist 与本地密钥', () => {
    const ignore = fs.readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8');
    expect(ignore).toContain('node_modules');
    expect(ignore).toContain('.git');
    expect(ignore).toContain('dist');
    expect(ignore).toContain('.env');
    expect(ignore).toContain('secrets');
  });
});
