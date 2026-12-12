import { ValidationError } from '../errors.js';

/**
 * V9：CDP 调试地址校验。
 *
 * 附着模式只允许本机回环地址，绝不允许配置公网或局域网调试端口
 * （否则等于把内核暴露成一个可被外部驱动的浏览器后门）。
 */

/** 允许的 CDP 协议。 */
const ALLOWED_CDP_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** 回环主机名白名单。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 归一化主机名：去掉 IPv6 的方括号并转小写。 */
function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) return lower.slice(1, -1);
  return lower;
}

/**
 * 校验 CDP 地址必须指向本机回环地址。
 *
 * 通过：返回归一化后的 URL（便于统一拼接路径）。
 * 失败：抛 ValidationError（绝不静默降级）。
 */
export function assertLoopbackCdpUrl(raw: string): URL {
  const value = raw.trim();
  if (!value) {
    throw new ValidationError('CDP 地址不能为空');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError(`CDP 地址格式非法：${raw}`);
  }
  if (!ALLOWED_CDP_PROTOCOLS.has(url.protocol)) {
    throw new ValidationError(
      `CDP 地址仅支持 http / https / ws / wss 协议，当前为 ${url.protocol}`,
    );
  }
  if (url.username || url.password) {
    throw new ValidationError('CDP 地址不允许携带用户名或密码');
  }
  const hostname = normalizeHostname(url.hostname);
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new ValidationError(
      `CDP 地址只允许本机回环地址（127.0.0.1 / localhost / ::1），当前为 ${url.hostname}`,
    );
  }
  return url;
}

/** 判断是否为回环主机名（不抛错的判定版本）。 */
export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname));
}
