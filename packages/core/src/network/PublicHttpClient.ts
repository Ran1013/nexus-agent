import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * 公网 HTTP 客户端：内置 SSRF 防护。
 *
 * 硬性安全约束：
 * 1. 仅允许 http / https，禁止携带 username / password；
 * 2. 禁止 `localhost` / `*.local` / `*.internal` / 空主机名，URL 长度上限 2048；
 * 3. DNS 解析出的**所有**地址只要有一个命中内网 / 回环 / 链路本地 / 云元数据网段，
 *    立即拒绝（`blocked_address`）；
 * 4. DNS Rebinding 防御：把已校验的公网 IP 固定绑定到 socket 的 `lookup` 回调，
 *    请求期间不再重新解析 DNS；
 * 5. 手动跟随重定向（最多 5 跳），**每一跳**都重新执行协议 + DNS IP 校验；
 * 6. 流式读取响应体，达到 maxBytes 立即截断并销毁底层 socket。
 *
 * 所有外部依赖（DNS 解析、传输层）均可注入，便于在离线环境下确定性测试。
 */

export type PublicHttpErrorCode =
  | 'blocked_url'
  | 'blocked_address'
  | 'dns_failed'
  | 'network_failed'
  | 'redirect_limit'
  | 'invalid_response'
  | 'cancelled'
  | 'timeout';

export class PublicHttpError extends Error {
  readonly code: PublicHttpErrorCode;

  constructor(code: PublicHttpErrorCode, message?: string, cause?: unknown) {
    super(message ?? code, cause === undefined ? undefined : { cause });
    this.name = 'PublicHttpError';
    this.code = code;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface PublicHttpTransportRequest {
  url: URL;
  /** 已通过校验的公网 IP（请求期间固定绑定，防 DNS Rebinding）。 */
  address: string;
  family: 4 | 6;
  signal: AbortSignal;
  headers: Record<string, string>;
  /** HTTP 方法（默认 GET）。 */
  method?: 'GET' | 'POST';
  /** 请求体（仅 POST）。 */
  body?: string;
}

export interface PublicHttpTransportResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}

export interface PublicHttpTransport {
  request(input: PublicHttpTransportRequest): Promise<PublicHttpTransportResponse>;
}

export interface PublicHttpClientOptions {
  /** DNS 解析（默认 node:dns/promises lookup）。 */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** 传输层（默认基于 node:http / node:https）。 */
  transport?: PublicHttpTransport;
  maxRedirects?: number;
  timeoutMs?: number;
}

export interface PublicHttpResponse {
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  /** 响应体是否在 maxBytes 处被截断。 */
  truncated: boolean;
}

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_URL_LENGTH = 2048;
/** 默认单次抓取字节上限 5 MB。 */
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/* ------------------------------ 黑名单 ------------------------------ */

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedIpv4.addSubnet(network, prefix, 'ipv4');
}

const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
] as const) {
  blockedIpv6.addSubnet(network, prefix, 'ipv6');
}

/**
 * 提取 IPv4 映射 IPv6（`::ffff:a.b.c.d` 或 `::ffff:hhhh:hhhh` 十六进制形式）的底层 IPv4 地址。
 * 返回 null 表示不是映射地址。
 */
export function extractMappedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice('::ffff:'.length);
  // 十六进制形式：::ffff:7f00:0001
  if (tail.includes(':')) {
    const parts = tail.split(':');
    if (parts.length !== 2) return null;
    const high = Number.parseInt(parts[0] as string, 16);
    const low = Number.parseInt(parts[1] as string, 16);
    if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
    return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join('.');
  }
  // 点分十进制形式：::ffff:127.0.0.1
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return tail;
  return null;
}

/** 判断一个地址是否为可访问的公网地址。 */
export function isPublicAddress(address: string, family: 4 | 6): boolean {
  if (isIP(address) !== family) return false;
  const mapped = extractMappedIpv4(address);
  if (mapped) {
    // IPv4 映射地址必须按底层 IPv4 再校验一次
    return !blockedIpv4.check(mapped, 'ipv4');
  }
  return !blockedIpv6.check(address, 'ipv6') && !blockedIpv4.check(address, 'ipv4');
}

/* ------------------------------ 客户端 ------------------------------ */

export class PublicHttpClient {
  private readonly resolve: (hostname: string) => Promise<ResolvedAddress[]>;
  private readonly transport: PublicHttpTransport;
  private readonly maxRedirects: number;

  constructor(options: PublicHttpClientOptions = {}) {
    this.resolve = options.resolve ?? resolveAddresses;
    this.transport = options.transport ?? new NodePublicHttpTransport(options.timeoutMs);
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  }

  /**
   * 发起一个 POST JSON 请求（同样受 SSRF 防护：协议 / 主机名 / DNS IP / 重定向逐跳校验）。
   */
  async postJson(input: {
    url: string;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<PublicHttpResponse> {
    const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
    const signal = input.signal ?? new AbortController().signal;
    let url = parsePublicUrl(input.url);
    const payload = JSON.stringify(input.body);

    for (let hop = 0; ; hop += 1) {
      throwIfCancelled(signal);
      const hostname = normalizedHostname(url);

      let addresses: ResolvedAddress[];
      try {
        addresses = await this.resolve(hostname);
      } catch (cause) {
        if (signal.aborted) throw new PublicHttpError('cancelled', '请求已取消', cause);
        throw new PublicHttpError('dns_failed', `域名解析失败：${hostname}`, cause);
      }
      if (addresses.length === 0) {
        throw new PublicHttpError('blocked_address', '已拦截对本地或内网私有地址的访问');
      }
      for (const entry of addresses) {
        if (!isPublicAddress(entry.address, entry.family)) {
          throw new PublicHttpError('blocked_address', '已拦截对本地或内网私有地址的访问');
        }
      }

      const selected = addresses[0] as ResolvedAddress;
      let response: PublicHttpTransportResponse;
      try {
        response = await this.transport.request({
          url,
          address: selected.address,
          family: selected.family,
          signal,
          method: 'POST',
          body: payload,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            ...(input.headers ?? {}),
          },
        });
      } catch (cause) {
        if (signal.aborted) throw new PublicHttpError('cancelled', '请求已取消', cause);
        if (cause instanceof PublicHttpError) throw cause;
        throw new PublicHttpError('network_failed', `网络请求失败：${url.host}`, cause);
      }

      if (isRedirect(response.statusCode)) {
        response.close();
        if (hop >= this.maxRedirects) {
          throw new PublicHttpError('redirect_limit', `重定向次数超过 ${this.maxRedirects} 跳`);
        }
        const location = headerValue(response.headers['location']);
        if (!location) {
          throw new PublicHttpError('invalid_response', '重定向响应缺少 Location 头');
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch (cause) {
          throw new PublicHttpError('blocked_url', '重定向目标地址非法', cause);
        }
        url = parsePublicUrl(next.toString());
        continue;
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      try {
        for await (const chunk of response.body) {
          throwIfCancelled(signal);
          const buffer = Buffer.from(chunk);
          if (bytes + buffer.byteLength > maxBytes) {
            chunks.push(buffer.subarray(0, maxBytes - bytes));
            bytes = maxBytes;
            truncated = true;
            break;
          }
          bytes += buffer.byteLength;
          chunks.push(buffer);
        }
      } finally {
        response.close();
      }

      return {
        url: url.toString(),
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks, bytes),
        truncated,
      };
    }
  }

  /**
   * 抓取一个 URL（自动跟随重定向并逐跳校验）。
   * 响应体超过 maxBytes 时截断并标记 `truncated`。
   */
  async get(input: {
    url: string;
    maxBytes?: number;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  }): Promise<PublicHttpResponse> {
    const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
    const signal = input.signal ?? new AbortController().signal;
    let url = parsePublicUrl(input.url);

    for (let hop = 0; ; hop += 1) {
      throwIfCancelled(signal);
      const hostname = normalizedHostname(url);

      let addresses: ResolvedAddress[];
      try {
        addresses = await this.resolve(hostname);
      } catch (cause) {
        if (signal.aborted) throw new PublicHttpError('cancelled', '请求已取消', cause);
        throw new PublicHttpError('dns_failed', `域名解析失败：${hostname}`, cause);
      }
      if (addresses.length === 0) {
        throw new PublicHttpError('blocked_address', '已拦截对本地或内网私有地址的访问');
      }
      // 任何一个解析结果命中禁区都整体拒绝
      for (const entry of addresses) {
        if (!isPublicAddress(entry.address, entry.family)) {
          throw new PublicHttpError('blocked_address', '已拦截对本地或内网私有地址的访问');
        }
      }

      const selected = addresses[0] as ResolvedAddress;
      let response: PublicHttpTransportResponse;
      try {
        response = await this.transport.request({
          url,
          address: selected.address,
          family: selected.family,
          signal,
          headers: input.headers ?? {},
        });
      } catch (cause) {
        if (signal.aborted) throw new PublicHttpError('cancelled', '请求已取消', cause);
        if (cause instanceof PublicHttpError) throw cause;
        throw new PublicHttpError('network_failed', `网络请求失败：${url.host}`, cause);
      }

      if (isRedirect(response.statusCode)) {
        response.close();
        if (hop >= this.maxRedirects) {
          throw new PublicHttpError('redirect_limit', `重定向次数超过 ${this.maxRedirects} 跳`);
        }
        const location = headerValue(response.headers['location']);
        if (!location) {
          throw new PublicHttpError('invalid_response', '重定向响应缺少 Location 头');
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch (cause) {
          throw new PublicHttpError('blocked_url', '重定向目标地址非法', cause);
        }
        // 每一跳都必须重新执行协议 + 主机名 + DNS IP 校验
        url = parsePublicUrl(next.toString());
        continue;
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      try {
        for await (const chunk of response.body) {
          throwIfCancelled(signal);
          const buffer = Buffer.from(chunk);
          if (bytes + buffer.byteLength > maxBytes) {
            chunks.push(buffer.subarray(0, maxBytes - bytes));
            bytes = maxBytes;
            truncated = true;
            break;
          }
          bytes += buffer.byteLength;
          chunks.push(buffer);
        }
      } finally {
        response.close();
      }

      return {
        url: url.toString(),
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks, bytes),
        truncated,
      };
    }
  }
}

/* --------------------------- 默认传输层 --------------------------- */

export class NodePublicHttpTransport implements PublicHttpTransport {
  private readonly timeoutMs: number;

  constructor(timeoutMs: number = DEFAULT_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  async request(input: PublicHttpTransportRequest): Promise<PublicHttpTransportResponse> {
    return await new Promise<PublicHttpTransportResponse>((resolve, reject) => {
      // 固定绑定已校验的 IP：请求期间不再重新解析 DNS，杜绝 DNS Rebinding
      const pinnedLookup: LookupFunction = (_hostname, _options, callback) => {
        callback(null, input.address, input.family);
      };
      const options = {
        method: input.method ?? 'GET',
        headers: {
          accept: '*/*',
          'user-agent': 'Nexus-Agent/3 (+web_fetch)',
          ...input.headers,
        },
        lookup: pinnedLookup,
        family: input.family,
        signal: input.signal,
        ...(input.url.protocol === 'https:'
          ? { servername: normalizedHostname(input.url) }
          : {}),
      };
      const onResponse = (response: import('node:http').IncomingMessage): void => {
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: response,
          close: () => response.destroy(),
        });
      };
      const request =
        input.url.protocol === 'https:'
          ? httpsRequest(input.url, options, onResponse)
          : httpRequest(input.url, options, onResponse);
      request.setTimeout(this.timeoutMs, () => {
        request.destroy(new PublicHttpError('timeout', `请求超时（${this.timeoutMs}ms）`));
      });
      request.once('error', reject);
      if (input.body !== undefined) request.write(input.body);
      request.end();
    });
  }
}

export async function resolveAddresses(hostname: string): Promise<ResolvedAddress[]> {
  const entries = await lookup(hostname, { all: true, verbatim: true });
  return entries
    .filter(
      (entry): entry is { address: string; family: 4 | 6 } =>
        entry.family === 4 || entry.family === 6,
    )
    .map((entry) => ({ address: entry.address, family: entry.family }));
}

/* ------------------------------ 工具 ------------------------------ */

function parsePublicUrl(value: string): URL {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PublicHttpError('blocked_url', 'URL 为空');
  }
  if (value.length > MAX_URL_LENGTH) {
    throw new PublicHttpError('blocked_url', `URL 长度超过 ${MAX_URL_LENGTH} 字符`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new PublicHttpError('blocked_url', 'URL 格式非法', cause);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PublicHttpError('blocked_url', '仅允许 http / https 协议');
  }
  if (url.username || url.password) {
    throw new PublicHttpError('blocked_url', 'URL 不允许携带用户名或密码');
  }
  const hostname = normalizedHostname(url).toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new PublicHttpError('blocked_url', '禁止访问本机与内网主机名');
  }
  return url;
}

function normalizedHostname(url: URL): string {
  const hostname = url.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function isRedirect(statusCode: number): boolean {
  return [301, 302, 303, 307, 308].includes(statusCode);
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new PublicHttpError('cancelled', '请求已取消');
}
