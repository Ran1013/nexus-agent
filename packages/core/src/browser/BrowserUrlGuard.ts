import { isIP } from 'node:net';
import { isPublicAddress } from '../network/PublicHttpClient.js';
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

/* ------------------------------------------------------------------ */
/* 导航 URL 安全策略（SSRF）                                            */
/* ------------------------------------------------------------------ */

/** 允许导航的协议。 */
const NAVIGABLE_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 永远硬拦截的协议前缀（无论配置如何）。
 *
 * 这些协议可以让浏览器读取本地文件、访问浏览器内部页面、
 * 执行注入脚本或直接内联渲染内容，一律禁止。
 */
const HARD_BLOCKED_PROTOCOL_PREFIXES = [
  'file:',
  'chrome:',
  'chrome-extension:',
  'javascript:',
  'data:',
  'about:',
  'blob:',
  'view-source:',
  'ftp:',
  'ws:',
  'wss:',
];

/** 本机 / 内网专用主机名后缀（与公网 IP 黑名单同源）。 */
const LOCAL_HOST_SUFFIXES = ['.local', '.internal', '.localhost'];

export interface BrowserUrlGuardOptions {
  /**
   * 是否允许导航到本机回环地址（localhost / 127.0.0.1 / ::1）。
   *
   * 默认关闭：浏览器自动化是 SSRF 的高危面，放开必须由用户显式确认。
   */
  allowLocalhost?: boolean;
}

/** 判断主机名是否指向回环地址。 */
function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1') return true;
  if (isIP(host) === 4) return host.startsWith('127.');
  return false;
}

/** 判断主机名是否属于内网 / 元数据网段。 */
function isPrivateHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (isIP(host) !== 0) {
    const family = isIP(host);
    return !isPublicAddress(host, family as 4 | 6);
  }
  return LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * 浏览器导航 URL 守卫。
 *
 * 规则（与 `PublicHttpClient` 的 SSRF 规则同源）：
 * 1. 只允许 http / https；
 * 2. 永远硬拦截 file:// / chrome:// / chrome-extension:// / javascript: / data: 等协议；
 * 3. 禁止 URL 携带用户名或密码；
 * 4. 内网 / 元数据网段的 IP 字面量一律拒绝（含 169.254.169.254）；
 * 5. localhost / 127.0.0.1 / ::1 仅在 `allowLocalhost: true` 时放行；
 * 6. `.local` / `.internal` 等内网主机名一律拒绝。
 */
export class BrowserUrlGuard {
  readonly allowLocalhost: boolean;

  constructor(options: BrowserUrlGuardOptions = {}) {
    this.allowLocalhost = options.allowLocalhost === true;
  }

  /**
   * 校验导航目标地址是否允许。
   *
   * 通过：返回归一化 URL；失败：抛 ValidationError。
   */
  assertNavigable(raw: string): URL {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) {
      throw new ValidationError('浏览器导航地址不能为空');
    }
    if (value.length > 2048) {
      throw new ValidationError('浏览器导航地址长度超过 2048 字符');
    }
    const lowered = value.toLowerCase();
    for (const prefix of HARD_BLOCKED_PROTOCOL_PREFIXES) {
      if (lowered.startsWith(prefix)) {
        throw new ValidationError(`浏览器禁止访问该协议地址：${prefix}`);
      }
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ValidationError(`浏览器导航地址格式非法：${raw}`);
    }
    if (!NAVIGABLE_PROTOCOLS.has(url.protocol)) {
      throw new ValidationError(`浏览器仅允许 http / https 协议，当前为 ${url.protocol}`);
    }
    if (url.username || url.password) {
      throw new ValidationError('浏览器导航地址不允许携带用户名或密码');
    }
    const hostname = normalizeHostname(url.hostname);
    if (!hostname) {
      throw new ValidationError('浏览器导航地址缺少主机名');
    }
    if (isLoopbackHost(hostname)) {
      if (!this.allowLocalhost) {
        throw new ValidationError(
          '浏览器默认禁止访问本机地址（localhost / 127.0.0.1 / ::1），如需访问请在设置中显式开启「允许本机地址」',
        );
      }
      return url;
    }
    if (isPrivateHost(hostname)) {
      throw new ValidationError(`浏览器禁止访问内网地址：${url.hostname}`);
    }
    return url;
  }

  /** 不抛错的判定版本（供上层做批量过滤）。 */
  isNavigable(raw: string): boolean {
    try {
      this.assertNavigable(raw);
      return true;
    } catch {
      return false;
    }
  }
}
