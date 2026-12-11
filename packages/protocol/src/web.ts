import { z } from 'zod';

/**
 * V3 内置联网工具协议：`web_fetch` + `web_search` 的配置与视图。
 */

/** 搜索源 id。`auto` 表示按已配置密钥自动择优。 */
export const WebSearchProviderIdSchema = z.enum([
  'auto',
  'duckduckgo',
  'tavily',
  'brave',
  'bocha',
]);
export type WebSearchProviderId = z.infer<typeof WebSearchProviderIdSchema>;

/** 落盘配置（apiKey 以 `nx1:` 密文形态存储）。 */
export const WebToolsConfigSchema = z.object({
  fetchEnabled: z.boolean().default(true),
  searchEnabled: z.boolean().default(true),
  activeProvider: WebSearchProviderIdSchema.default('auto'),
  providers: z
    .object({
      tavily: z.object({ apiKey: z.string().optional() }).default({}),
      brave: z.object({ apiKey: z.string().optional() }).default({}),
      bocha: z.object({ apiKey: z.string().optional() }).default({}),
      duckduckgo: z
        .object({ endpoint: z.string().optional() })
        .default({ endpoint: 'https://html.duckduckgo.com/html/' }),
    })
    .default({
      tavily: {},
      brave: {},
      bocha: {},
      duckduckgo: { endpoint: 'https://html.duckduckgo.com/html/' },
    }),
});
export type WebToolsConfig = z.infer<typeof WebToolsConfigSchema>;

/** 对外视图：绝不返回明文密钥。 */
export const WebToolsConfigViewSchema = z.object({
  fetchEnabled: z.boolean(),
  searchEnabled: z.boolean(),
  activeProvider: WebSearchProviderIdSchema,
  providers: z.object({
    tavily: z.object({ hasApiKey: z.boolean(), maskedApiKey: z.string().nullable() }),
    brave: z.object({ hasApiKey: z.boolean(), maskedApiKey: z.string().nullable() }),
    bocha: z.object({ hasApiKey: z.boolean(), maskedApiKey: z.string().nullable() }),
    duckduckgo: z.object({ endpoint: z.string() }),
  }),
  /** 当前 `auto` 路由下实际生效的搜索源。 */
  effectiveSearchProvider: WebSearchProviderIdSchema,
});
export type WebToolsConfigView = z.infer<typeof WebToolsConfigViewSchema>;

/** 更新请求：apiKey 传掩码值时保留磁盘原真实密钥。 */
export const WebToolsUpdateRequestSchema = z.object({
  fetchEnabled: z.boolean().optional(),
  searchEnabled: z.boolean().optional(),
  activeProvider: WebSearchProviderIdSchema.optional(),
  providers: z
    .object({
      tavily: z.object({ apiKey: z.string().optional() }).optional(),
      brave: z.object({ apiKey: z.string().optional() }).optional(),
      bocha: z.object({ apiKey: z.string().optional() }).optional(),
      duckduckgo: z.object({ endpoint: z.string().optional() }).optional(),
    })
    .optional(),
});
export type WebToolsUpdateRequest = z.infer<typeof WebToolsUpdateRequestSchema>;

/** 搜索结果条目。 */
export const WebSearchResultSchema = z.object({
  title: z.string().default(''),
  url: z.string().default(''),
  snippet: z.string().default(''),
});
export type WebSearchResult = z.infer<typeof WebSearchResultSchema>;

/** 搜索响应。 */
export const WebSearchResponseSchema = z.object({
  provider: WebSearchProviderIdSchema,
  query: z.string().default(''),
  results: z.array(WebSearchResultSchema).default([]),
});
export type WebSearchResponse = z.infer<typeof WebSearchResponseSchema>;

/** 抓取连通性测试请求。 */
export const WebToolsTestRequestSchema = z.object({
  /** 指定要测试的搜索源；留空则测试当前生效源。 */
  provider: WebSearchProviderIdSchema.optional(),
  /** 指定要测试抓取的 URL；留空则测试当前生效源的连通性。 */
  url: z.string().optional(),
  query: z.string().optional(),
});
export type WebToolsTestRequest = z.infer<typeof WebToolsTestRequestSchema>;
