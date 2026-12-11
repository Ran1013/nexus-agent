import { ValidationError } from '../../errors.js';

/**
 * SSH 目标（主机名 / 用户名 / 端口）安全校验。
 *
 * 威胁模型：OpenSSH 的命令行参数以 `-` 开头即被当作选项，
 * 因此 `host = '-oProxyCommand=...'` 可以注入任意本地命令执行。
 * 本函数在**保存配置**与**发起连接**两处强制执行，100% 拒绝：
 * - 以 `-` 开头的 host / username（选项注入）；
 * - 任何空白字符或控制字符（参数拆分 / 换行注入）；
 * - 误粘的 `user:password`（单个冒号，且非合法 IPv6）。
 *
 * 错误信息对 `:` 之后的段落做脱敏，避免把用户误粘的密码回显到日志里。
 */

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HOSTNAME_RE = /^[A-Za-z0-9._-]+$/;
const IPV6_RE = /^[0-9A-Fa-f:]+$/;

export interface SshTargetInput {
  host: string;
  username?: string;
  port?: number;
}

/** 校验 SSH 目标，非法即抛 ValidationError（HTTP 400）。 */
export function validateSshTarget(input: SshTargetInput): void {
  const host = input.host;
  const username = input.username;
  const port = input.port ?? 22;

  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new ValidationError('SSH 主机名不能为空。');
  }
  if (host.startsWith('-')) {
    throw new ValidationError('SSH 主机名不能以 "-" 开头（存在 OpenSSH 选项注入风险）。');
  }
  if (CONTROL_CHAR_RE.test(host)) {
    throw new ValidationError('SSH 主机名包含控制字符，已拒绝。');
  }
  if (/\s/.test(host)) {
    throw new ValidationError(
      'SSH 主机名包含空白字符。请只填写目标（host 或 user@host），不要带 "ssh " 前缀或额外选项。',
    );
  }
  if (host.includes(',')) {
    throw new ValidationError(
      `SSH 主机名 "${host}" 含有非法逗号：主机名或 IP 中不能包含逗号（请使用点号，如 192.168.1.10）。`,
    );
  }
  if (host.includes(':')) {
    // 单个冒号几乎总是「host:port」误填，或误粘了 user:password；
    // 合法 IPv6 地址必须含 2 个以上冒号。
    const colons = (host.match(/:/g) ?? []).length;
    if (colons < 2 || !IPV6_RE.test(host)) {
      const head = host.split(':')[0] ?? '';
      throw new ValidationError(
        `SSH 主机名 "${head}:<hidden>" 含非法的 ":" 片段。端口请填在 port 字段；` +
          '严禁在主机名里填写密码（本工具只支持密钥免交互认证）。',
      );
    }
  } else if (!HOSTNAME_RE.test(host)) {
    throw new ValidationError(`SSH 主机名 "${host}" 不是合法的域名或 IP 地址。`);
  }

  if (username !== undefined && username !== '') {
    if (username.startsWith('-')) {
      throw new ValidationError('SSH 用户名不能以 "-" 开头（存在 OpenSSH 选项注入风险）。');
    }
    if (CONTROL_CHAR_RE.test(username)) {
      throw new ValidationError('SSH 用户名包含控制字符，已拒绝。');
    }
    if (/[\s@]/.test(username)) {
      throw new ValidationError(
        'SSH 用户名包含空白或 "@"。请只填写用户名（如 ubuntu），不要填 "user@host"。',
      );
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(`SSH 端口 ${port} 非法（必须为 1-65535）。`);
  }
}

/** 把主机名 + 端口格式化为对外可读标签（不含任何凭据）。 */
export function sshTargetLabel(input: SshTargetInput): string {
  const host = input.host;
  const port = input.port ?? 22;
  const user = input.username ? `${input.username}@` : '';
  const hostPart = host.includes(':') ? `[${host}]` : host;
  return `${user}${hostPart}:${port}`;
}
