import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonServicePlatform, DaemonServiceSpec, DaemonServiceStatus } from '@nexus/protocol';
import { ValidationError } from '../errors.js';

/**
 * V11：原生系统守护进程服务生成器。
 *
 * 安全与隔离铁律：
 * - **绝不**调用真实的 `launchctl` / `systemctl` / `docker` 命令；
 *   本模块只负责"生成服务文件内容"，由用户自行决定是否加载。
 * - 所有路径都支持注入（`targetDir`），测试全部落在 `os.tmpdir()` 下。
 * - `dryRun` 只预览内容，**绝不落盘**。
 */

export interface ServiceTargetOptions {
  /** 目标目录（launchd 默认 `~/Library/LaunchAgents`，systemd 默认 `~/.config/systemd/user`）。 */
  targetDir?: string;
  /** 只预览不落盘。 */
  dryRun?: boolean;
}

/** macOS LaunchAgent 的默认安装目录。 */
export function defaultLaunchdTargetDir(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents');
}

/** Linux systemd user unit 的默认安装目录。 */
export function defaultSystemdTargetDir(): string {
  return path.join(os.homedir(), '.config', 'systemd', 'user');
}

/** LaunchAgent 的 Label（全局唯一，服务名前缀由内核固定）。 */
export function launchdLabel(serviceName: string): string {
  return `com.nexus-agent.daemon.${serviceName}`;
}

/** 目标服务文件名。 */
export function serviceFileName(platform: DaemonServicePlatform, serviceName: string): string {
  return platform === 'darwin'
    ? `com.nexus-agent.daemon.${serviceName}.plist`
    : `${serviceName}.service`;
}

/* ------------------------------------------------------------------ */
/* 转义                                                                */
/* ------------------------------------------------------------------ */

/**
 * XML 文本转义（plist 用）。
 *
 * 覆盖 XML 规范要求的五个实体：`&`、`<`、`>`、`"`、`'`。
 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * systemd unit 的值转义。
 *
 * systemd 的 `Environment=` / `ExecStart=` 不走 shell，
 * 因此只需拒绝换行与控制字符（它们会破坏 unit 语法），
 * 其余字符原样保留（路径中的空格是合法的）。
 */
export function escapeSystemdValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new ValidationError('systemd 服务参数不允许包含换行或 NUL 字符');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new ValidationError('systemd 服务参数不允许包含控制字符');
  }
  return value;
}

/** 校验服务名（只允许字母、数字、-、_、.，避免路径穿越与语法问题）。 */
export function assertServiceName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new ValidationError(`守护进程服务名非法：${name}`);
  }
  if (name.includes('..')) {
    throw new ValidationError(`守护进程服务名非法（禁止路径穿越）：${name}`);
  }
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

function collectEnv(spec: DaemonServiceSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new ValidationError(`环境变量名非法：${key}`);
    }
    env[key] = value;
  }
  if (spec.stateRoot) env['NEXUS_HOME'] = spec.stateRoot;
  if (spec.port !== undefined) env['PORT'] = String(spec.port);
  return env;
}

/**
 * 渲染 macOS LaunchAgent plist。
 *
 * 输出的 plist 严格转义 XML 特殊字符，并包含
 * `Label` / `ProgramArguments` / `EnvironmentVariables` / `RunAtLoad` / `KeepAlive` / 日志路径。
 */
export function renderLaunchdPlist(spec: DaemonServiceSpec): string {
  assertServiceName(spec.name);
  const env = collectEnv(spec);
  const stdoutPath = spec.logDirectory
    ? path.join(spec.logDirectory, 'nexus-agent.out.log')
    : path.join(os.tmpdir(), `nexus-agent-${spec.name}.out.log`);
  const stderrPath = spec.logDirectory
    ? path.join(spec.logDirectory, 'nexus-agent.err.log')
    : path.join(os.tmpdir(), `nexus-agent-${spec.name}.err.log`);

  const args = [spec.executable, ...(spec.args ?? [])]
    .map((a) => `      <string>${escapeXml(a)}</string>`)
    .join('\n');

  const envLines = Object.entries(env)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(launchdLabel(spec.name))}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${envLines ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envLines}\n  </dict>\n` : ''}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
${spec.workingDirectory ? `  <key>WorkingDirectory</key>\n  <string>${escapeXml(spec.workingDirectory)}</string>\n` : ''}</dict>
</plist>
`;
}

/**
 * 渲染 Linux systemd user unit。
 *
 * 含 `[Unit]` / `[Service]` / `[Install]` 三段，`Restart=on-failure`。
 */
export function renderSystemdUnit(spec: DaemonServiceSpec): string {
  assertServiceName(spec.name);
  const env = collectEnv(spec);
  const stdoutPath = spec.logDirectory
    ? path.join(spec.logDirectory, 'nexus-agent.out.log')
    : path.join(os.tmpdir(), `nexus-agent-${spec.name}.out.log`);
  const stderrPath = spec.logDirectory
    ? path.join(spec.logDirectory, 'nexus-agent.err.log')
    : path.join(os.tmpdir(), `nexus-agent-${spec.name}.err.log`);

  const execParts = [escapeSystemdValue(spec.executable), ...(spec.args ?? []).map(escapeSystemdValue)];
  const execStart = execParts
    .map((p) => (/[\s"\\']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p))
    .join(' ');

  const envLine =
    Object.entries(env)
      .map(([k, v]) => {
        const escaped = escapeSystemdValue(v);
        const pair = `${k}=${escaped}`;
        return /[\s"\\']/.test(pair) ? `"${pair.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : pair;
      })
      .join(' ');

  const lines = [
    '[Unit]',
    'Description=Nexus Agent 本地守护进程',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
  ];
  if (envLine) lines.push(`Environment=${envLine}`);
  if (spec.workingDirectory) {
    lines.push(`WorkingDirectory=${escapeSystemdValue(spec.workingDirectory)}`);
  }
  lines.push('Restart=on-failure');
  lines.push('RestartSec=5');
  lines.push(`StandardOutput=append:${escapeSystemdValue(stdoutPath)}`);
  lines.push(`StandardError=append:${escapeSystemdValue(stderrPath)}`);
  lines.push('');
  lines.push('[Install]');
  lines.push('WantedBy=default.target');
  lines.push('');
  return lines.join('\n');
}

/** 按平台渲染服务文件内容。 */
export function renderService(platform: DaemonServicePlatform, spec: DaemonServiceSpec): string {
  return platform === 'darwin' ? renderLaunchdPlist(spec) : renderSystemdUnit(spec);
}

/* ------------------------------------------------------------------ */
/* 安装 / 卸载 / 状态                                                   */
/* ------------------------------------------------------------------ */

/** 解析服务文件的目标路径。 */
export function resolveServiceFilePath(
  platform: DaemonServicePlatform,
  spec: DaemonServiceSpec,
  options: ServiceTargetOptions = {},
): string {
  const targetDir =
    options.targetDir ??
    (platform === 'darwin' ? defaultLaunchdTargetDir() : defaultSystemdTargetDir());
  return path.join(path.resolve(targetDir), serviceFileName(platform, spec.name));
}

/**
 * 安装（生成并写入）服务文件。
 *
 * `dryRun` 为真时**只返回将要写入的内容，绝不落盘**。
 * 本函数**绝不**调用 `launchctl` / `systemctl`。
 */
export async function installService(
  spec: DaemonServiceSpec,
  options: ServiceTargetOptions & { platform: DaemonServicePlatform },
): Promise<DaemonServiceStatus> {
  const { platform } = options;
  const content = renderService(platform, spec);
  const filePath = resolveServiceFilePath(platform, spec, options);
  if (options.dryRun) {
    return { platform, filePath, installed: false, dryRun: true, content };
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, { encoding: 'utf8', mode: 0o644 });
  await fsp.chmod(filePath, 0o644).catch(() => undefined);
  return { platform, filePath, installed: true, dryRun: false, content };
}

/**
 * 卸载服务文件（只删除文件，绝不调用 `launchctl bootout` / `systemctl disable`）。
 */
export async function uninstallService(
  spec: DaemonServiceSpec,
  options: ServiceTargetOptions & { platform: DaemonServicePlatform },
): Promise<DaemonServiceStatus> {
  const { platform } = options;
  const content = renderService(platform, spec);
  const filePath = resolveServiceFilePath(platform, spec, options);
  if (options.dryRun) {
    return { platform, filePath, installed: fs.existsSync(filePath), dryRun: true, content };
  }
  await fsp.rm(filePath, { force: true });
  return { platform, filePath, installed: false, dryRun: false, content };
}

/**
 * 查询服务文件状态（只读文件是否存在，绝不调用真实服务管理器）。
 */
export async function getServiceStatus(
  spec: DaemonServiceSpec,
  options: ServiceTargetOptions & { platform: DaemonServicePlatform },
): Promise<DaemonServiceStatus> {
  const { platform } = options;
  const content = renderService(platform, spec);
  const filePath = resolveServiceFilePath(platform, spec, options);
  const installed = fs.existsSync(filePath);
  const onDisk = installed ? await fsp.readFile(filePath, 'utf8').catch(() => content) : content;
  return { platform, filePath, installed, dryRun: false, content: onDisk };
}

/** 推断当前平台对应的服务目标目录（供 CLI 默认值使用）。 */
export function defaultTargetDirFor(platform: DaemonServicePlatform): string {
  return platform === 'darwin' ? defaultLaunchdTargetDir() : defaultSystemdTargetDir();
}
