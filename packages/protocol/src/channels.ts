import { z } from 'zod';

/**
 * V3 外部通道协议：目前仅实现飞书（feishu.cn / larksuite.com）长连接。
 */

/** 飞书部署域名。 */
export const FeishuDomainSchema = z.enum(['feishu', 'lark']);
export type FeishuDomain = z.infer<typeof FeishuDomainSchema>;

/** 飞书通道配置（appSecret 落盘时为 `nx1:` 密文）。 */
export const FeishuChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  domain: FeishuDomainSchema.default('feishu'),
  appId: z.string().default(''),
  appSecret: z.string().optional(),
  /** 白名单 open_id；为空时拒绝一切访问。 */
  allowedOpenIds: z.array(z.string()).default([]),
  defaultWorkspacePath: z.string().nullable().default(null),
  notifyChatId: z.string().nullable().default(null),
  pushCronResults: z.boolean().default(true),
  pushGoalUpdates: z.boolean().default(true),
});
export type FeishuChannelConfig = z.infer<typeof FeishuChannelConfigSchema>;

/** 对外视图：绝不返回明文 appSecret。 */
export const FeishuChannelViewSchema = z.object({
  enabled: z.boolean(),
  domain: FeishuDomainSchema,
  appId: z.string(),
  hasAppSecret: z.boolean(),
  maskedAppSecret: z.string().nullable(),
  allowedOpenIds: z.array(z.string()),
  defaultWorkspacePath: z.string().nullable(),
  notifyChatId: z.string().nullable(),
  pushCronResults: z.boolean(),
  pushGoalUpdates: z.boolean(),
});
export type FeishuChannelView = z.infer<typeof FeishuChannelViewSchema>;

/** 通道运行态。 */
export const FeishuChannelStatusSchema = z.object({
  id: z.literal('feishu'),
  enabled: z.boolean(),
  state: z.enum(['disabled', 'connecting', 'connected', 'error']),
  lastConnectedAt: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  boundSessions: z.number().int().default(0),
  recentRejectedSenders: z
    .array(
      z.object({
        senderId: z.string(),
        name: z.string().optional(),
        rejectedAt: z.string(),
      }),
    )
    .default([]),
});
export type FeishuChannelStatus = z.infer<typeof FeishuChannelStatusSchema>;

/** 更新请求：appSecret 传掩码值时保留磁盘原真实密钥。 */
export const FeishuChannelUpdateRequestSchema = z.object({
  enabled: z.boolean().optional(),
  domain: FeishuDomainSchema.optional(),
  appId: z.string().optional(),
  appSecret: z.string().optional(),
  allowedOpenIds: z.array(z.string()).optional(),
  defaultWorkspacePath: z.string().nullable().optional(),
  notifyChatId: z.string().nullable().optional(),
  pushCronResults: z.boolean().optional(),
  pushGoalUpdates: z.boolean().optional(),
});
export type FeishuChannelUpdateRequest = z.infer<typeof FeishuChannelUpdateRequestSchema>;

/** 通道总览响应。 */
export const ChannelsOverviewSchema = z.object({
  feishu: FeishuChannelViewSchema,
  statuses: z.array(z.unknown()),
});
export type ChannelsOverview = z.infer<typeof ChannelsOverviewSchema>;
