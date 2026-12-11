import {
  type WebSearchProviderId,
  type WebSearchResponse,
  type WebSearchResult,
  type WebToolsConfig,
} from '@nexus/protocol';
import { PublicHttpClient, PublicHttpError } from './PublicHttpClient.js';

/**
 * 多源分层搜索服务。
 *
 * 路由规则：
 * - `auto`：按 tavily -> brave -> bocha 顺序取第一个已配置密钥的源；
 *   三个都没有密钥时回退到免 Key 的 DuckDuckGo；
 * - 显式指定某个源但未配置密钥时，返回清晰的配置错误提示。
 */

export interface WebSearchServiceOptions {
  config: WebToolsConfig;
  /** 注入的 HTTP 客户端（测试用 Mock 传输层 / Mock DNS）。 */
  http?: PublicHttpClient;
}

/** 搜索结果上限。 */
export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 10;

export class WebSearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebSearchError';
  }
}

/** 计算当前配置下实际生效的搜索源。 */
export function effectiveProvider(config: WebToolsConfig): Exclude<WebSearchProviderId, 'auto'> {
  if (config.activeProvider !== 'auto') return config.activeProvider;
  if (config.providers.tavily.apiKey) return 'tavily';
  if (config.providers.brave.apiKey) return 'brave';
  if (config.providers.bocha.apiKey) return 'bocha';
  return 'duckduckgo';
}

export class WebSearchService {
  private readonly config: WebToolsConfig;
  private readonly http: PublicHttpClient;

  constructor(options: WebSearchServiceOptions) {
    this.config = options.config;
    this.http = options.http ?? new PublicHttpClient();
  }

  /** 执行一次搜索。 */
  async search(
    query: string,
    options: {
      limit?: number;
      provider?: WebSearchProviderId;
      /** 取消信号：透传给底层 HTTP 请求。 */
      signal?: AbortSignal;
    } = {},
  ): Promise<WebSearchResponse> {
    const trimmed = query.trim();
    if (!trimmed) throw new WebSearchError('搜索关键词不能为空');
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);

    if (!this.config.searchEnabled) {
      throw new WebSearchError('联网搜索已在设置中关闭，可在 Web「能力中心 → 联网搜索与抓取」中开启');
    }

    const provider = options.provider ?? effectiveProvider(this.config);
    if (provider === 'auto') {
      throw new WebSearchError('搜索源不能为 auto');
    }

    switch (provider) {
      case 'tavily':
        return this.searchTavily(trimmed, limit, options.signal);
      case 'brave':
        return this.searchBrave(trimmed, limit, options.signal);
      case 'bocha':
        return this.searchBocha(trimmed, limit, options.signal);
      case 'duckduckgo':
        return this.searchDuckDuckGo(trimmed, limit, options.signal);
    }
  }

  /* ----------------------------- Tavily ----------------------------- */

  private async searchTavily(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const apiKey = this.config.providers.tavily.apiKey;
    if (!apiKey) {
      throw new WebSearchError('Tavily 搜索源未配置 API Key，请在设置中填写后再使用');
    }
    const response = await this.http.postJson({
      url: 'https://api.tavily.com/search',
      body: { api_key: apiKey, query, max_results: limit, search_depth: 'basic' },
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      maxBytes: 1024 * 1024,
      signal,
    });
    assertSearchOk('Tavily', response);
    const json = parseJson(response.body);
    const results = (json['results'] as unknown[] | undefined) ?? [];
    return {
      provider: 'tavily',
      query,
      results: results.slice(0, limit).map((raw) => {
        const item = raw as { title?: string; url?: string; content?: string };
        return {
          title: item.title ?? '',
          url: item.url ?? '',
          snippet: item.content ?? '',
        } satisfies WebSearchResult;
      }),
    };
  }

  /* ------------------------------ Brave ------------------------------ */

  private async searchBrave(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const apiKey = this.config.providers.brave.apiKey;
    if (!apiKey) {
      throw new WebSearchError('Brave Search 搜索源未配置 API Key，请在设置中填写后再使用');
    }
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
    const response = await this.http.get({
      url,
      maxBytes: 1024 * 1024,
      headers: { 'X-Subscription-Token': apiKey, accept: 'application/json' },
      signal,
    });
    assertSearchOk('Brave', response);
    const json = parseJson(response.body);
    const results = (json['web'] as { results?: unknown[] } | undefined)?.results ?? [];
    return {
      provider: 'brave',
      query,
      results: results.slice(0, limit).map((raw) => {
        const item = raw as { title?: string; url?: string; description?: string };
        return {
          title: item.title ?? '',
          url: item.url ?? '',
          snippet: item.description ?? '',
        } satisfies WebSearchResult;
      }),
    };
  }

  /* ------------------------------ Bocha ------------------------------ */

  private async searchBocha(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const apiKey = this.config.providers.bocha.apiKey;
    if (!apiKey) {
      throw new WebSearchError('博查（Bocha）搜索源未配置 API Key，请在设置中填写后再使用');
    }
    return this.postJson(
      'https://api.bochaai.com/v1/web-search',
      { query, count: limit, summary: true },
      limit,
      'bocha',
      apiKey,
      signal,
    );
  }
  /* --------------------------- DuckDuckGo --------------------------- */

  private async searchDuckDuckGo(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const endpoint = this.config.providers.duckduckgo.endpoint || 'https://html.duckduckgo.com/html/';
    const url = `${endpoint}?q=${encodeURIComponent(query)}`;
    const response = await this.http.get({
      url,
      maxBytes: 2 * 1024 * 1024,
      headers: {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        accept: 'text/html',
      },
      signal,
    });

    // 红线：遇到频控 / 人机验证必须立即中止，绝不尝试绕过
    if (response.status === 403 || response.status === 429 || response.status === 202) {
      throw new WebSearchError(
        `DuckDuckGo 搜索被限流或要求人机验证（HTTP ${response.status}）。` +
          '请在 Web 设置中配置 Tavily / Brave / Bocha 的 API Key，或改用 web_fetch 直接抓取指定网址。',
      );
    }
    assertSearchOk('DuckDuckGo', response);
    const html = response.body.toString('utf8');
    if (isCaptchaPage(html)) {
      throw new WebSearchError(
        'DuckDuckGo 返回了人机验证页面。本工具不会尝试绕过验证码；' +
          '请在 Web 设置中配置 Tavily / Brave / Bocha 的 API Key，或改用 web_fetch 直接抓取指定网址。',
      );
    }

    return {
      provider: 'duckduckgo',
      query,
      results: parseDuckDuckGoResults(html, limit),
    };
  }

  /* ---------------------------- 内部工具 ---------------------------- */

  /**
   * POST JSON 请求（Tavily / Bocha 均为 POST + JSON body）。
   * 走同一个 SSRF 防护客户端，确保目标地址与重定向都被校验。
   */
  private async postJson(
    url: string,
    body: Record<string, unknown>,
    limit: number,
    provider: 'bocha',
    bearerToken: string,
    signal?: AbortSignal,
  ): Promise<WebSearchResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'Authorization': `Bearer ${bearerToken}`,
    };

    const response = await this.http.postJson({ url, body, headers, maxBytes: 1024 * 1024, signal });
    assertSearchOk('博查（Bocha）', response);
    const json = parseJson(response.body);

    const values =
      ((json['data'] as { webPages?: { value?: unknown[] } } | undefined)?.webPages?.value) ?? [];
    return {
      provider: 'bocha',
      query: String(body['query'] ?? ''),
      results: values.slice(0, limit).map((raw) => {
        const item = raw as { name?: string; url?: string; snippet?: string };
        return {
          title: item.name ?? '',
          url: item.url ?? '',
          snippet: item.snippet ?? '',
        } satisfies WebSearchResult;
      }),
    };
  }
}

/* --------------------------- 解析辅助 --------------------------- */

/**
 * 断言搜索源返回的是成功状态码。
 *
 * 安全红线（P1-1）：密钥错误（401/403）、超额（429）、服务端故障（5xx）
 * 必须显式抛错，绝不能静默返回空结果，否则「测试连接」会误报成功。
 * 错误信息只包含提供商名与状态码 + 响应体前 200 字符摘要，
 * **绝不回显本地 API Key**（请求头与请求体中的密钥都不在响应体里）。
 */
export function assertSearchOk(provider: string, response: { status: number; body: Buffer }): void {
  if (response.status < 400) return;
  const summary = response.body.toString('utf8').slice(0, 200).trim();
  throw new WebSearchError(
    `${provider} 搜索请求失败（HTTP ${response.status}）${summary ? `：${summary}` : ''}`,
  );
}

function parseJson(body: Buffer): Record<string, unknown> {
  const text = body.toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    throw new WebSearchError('搜索服务返回了无法解析的响应');
  }
}

/** 判断 DuckDuckGo 是否返回了人机验证页面。 */
export function isCaptchaPage(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    lower.includes('anomaly-modal') ||
    lower.includes('unfortunately, bots use duckduckgo too') ||
    lower.includes('/captcha') ||
    lower.includes('g-recaptcha')
  );
}

/** 解析 DuckDuckGo HTML 结果列表。 */
export function parseDuckDuckGoResults(html: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  // 结果标题链接：`class="result__a"` 的 <a> 标签
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const allSnippets = [...html.matchAll(snippetRe)].map((m) =>
    stripTags(m[1] ?? '').replace(/\s+/g, ' ').trim(),
  );

  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = linkRe.exec(html)) !== null && results.length < limit) {
    const rawUrl = decodeHtmlAttr(match[1] ?? '');
    const title = stripTags(match[2] ?? '').trim();
    // 摘要按出现顺序与标题一一对应
    const snippet = allSnippets[index] ?? '';
    index += 1;
    results.push({
      title,
      url: decodeDuckDuckGoUrl(rawUrl),
      snippet,
    });
  }
  return results;
}

/** 把 `//duckduckgo.com/l/?uddg=<encoded>` 还原成真实目标 URL。 */
export function decodeDuckDuckGoUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const absolute = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const url = new URL(absolute);
    const uddg = url.searchParams.get('uddg');
    if (uddg) return uddg;
    return url.toString();
  } catch {
    return absolute;
  }
}

function decodeHtmlAttr(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}
