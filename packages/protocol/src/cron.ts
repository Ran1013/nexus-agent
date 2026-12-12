import { z } from 'zod';
import { PermissionPresetSchema } from './permissions.js';

/* ------------------------------------------------------------------ */
/* V10：Cron 运行历史与主动推送                                        */
/* ------------------------------------------------------------------ */

/** 推送目标类型。 */
export const CronDeliveryModeSchema = z.enum(['none', 'feishu-chat', 'feishu-doc']);
export type CronDeliveryMode = z.infer<typeof CronDeliveryModeSchema>;

/** Cron 任务的推送配置。 */
export const CronDeliveryConfigSchema = z.object({
  mode: CronDeliveryModeSchema.default('none'),
  /** feishu-chat 模式的目标群聊 id。 */
  chatId: z.string().optional(),
  /** feishu-doc 模式的文档标题前缀。 */
  docTitlePrefix: z.string().optional(),
});
export type CronDeliveryConfig = z.infer<typeof CronDeliveryConfigSchema>;

/** 运行记录的触发来源。 */
export const CronTriggerSourceSchema = z.enum(['schedule', 'manual', 'webhook']);
export type CronTriggerSource = z.infer<typeof CronTriggerSourceSchema>;

/** 运行记录状态。 */
export const CronRunStatusSchema = z.enum(['success', 'failed']);
export type CronRunStatus = z.infer<typeof CronRunStatusSchema>;

/** 推送落地结果。 */
export const CronDeliveryResultSchema = z.enum(['none', 'feishu-chat', 'feishu-doc']);
export type CronDeliveryResult = z.infer<typeof CronDeliveryResultSchema>;

/**
 * 单次 Cron 运行记录（落盘到 `<stateRoot>/cron/runs/<taskId>.jsonl`）。
 *
 * 铁律：`summary` 与 `error` 必须已脱敏（去除 sk- / Bearer / nx1: / PEM 私钥）。
 */
export const CronRunRecordSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  triggerSource: CronTriggerSourceSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  status: CronRunStatusSchema,
  attempts: z.number().int().nonnegative().default(1),
  sessionId: z.string().nullable().default(null),
  /** 已脱敏且截断至 2000 字的执行摘要。 */
  summary: z.string().default(''),
  deliveredTo: CronDeliveryResultSchema.default('none'),
  /** 推送落地后的引用（群消息 id / 文档 url）。 */
  deliveryRef: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
});
export type CronRunRecord = z.infer<typeof CronRunRecordSchema>;

/** 运行历史分页查询结果。 */
export const CronRunPageSchema = z.object({
  taskId: z.string(),
  records: z.array(CronRunRecordSchema).default([]),
  total: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(50),
  offset: z.number().int().nonnegative().default(0),
});
export type CronRunPage = z.infer<typeof CronRunPageSchema>;

/* ------------------------------------------------------------------ */
/* V10：入站 Webhook                                                   */
/* ------------------------------------------------------------------ */

/** Webhook 密文存储格式的前缀（由 SecretSealer 生成）。 */
export const WEBHOOK_SECRET_PREFIX = 'nx1:';

/** 单个入站 Webhook 的持久化定义（`secret` 为密文）。 */
export const WebhookConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean().default(true),
  /** SecretSealer 加密后的密钥（`nx1:` 密文，绝不返回明文）。 */
  secret: z.string(),
  /** 触发时渲染的提示词模板，`{{payload}}` 会被替换为安全 JSON 文本。 */
  promptTemplate: z.string(),
  workspacePath: z.string().nullable().default(null),
  permissionPreset: PermissionPresetSchema.default('workspace-write'),
  delivery: CronDeliveryConfigSchema.default({ mode: 'none' }),
  /** 单 hook 每分钟允许的触发次数。 */
  rateLimitPerMin: z.number().int().positive().default(10),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

/**
 * Webhook 的对外脱敏视图。
 *
 * 安全红线：**绝不含明文密钥**，仅给出掩码与「是否已设置密钥」标记。
 */
export const WebhookViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  promptTemplate: z.string(),
  workspacePath: z.string().nullable(),
  permissionPreset: PermissionPresetSchema,
  delivery: CronDeliveryConfigSchema,
  rateLimitPerMin: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** 是否已配置密钥。 */
  hasSecret: z.boolean(),
  /** 密钥掩码（如 `***a1b2`），无密钥时为 null。 */
  maskedSecret: z.string().nullable(),
});
export type WebhookView = z.infer<typeof WebhookViewSchema>;

/** 新建 Webhook 的请求体（secret 为明文，仅在本次响应中回显一次）。 */
export const WebhookCreateRequestSchema = z.object({
  name: z.string().min(1),
  /** 明文密钥；缺省时由服务端随机生成。 */
  secret: z.string().min(8).optional(),
  enabled: z.boolean().optional(),
  promptTemplate: z.string().min(1),
  workspacePath: z.string().nullable().optional(),
  permissionPreset: PermissionPresetSchema.optional(),
  delivery: CronDeliveryConfigSchema.partial().optional(),
  rateLimitPerMin: z.number().int().positive().max(600).optional(),
});
export type WebhookCreateRequest = z.infer<typeof WebhookCreateRequestSchema>;

/**
 * 更新 Webhook 的请求体。
 *
 * `secret` 用于轮换密钥：**明文只在这里出现一次**（由调用方提供），
 * 更新响应绝不回显任何明文密钥。
 */
export const WebhookUpdateRequestSchema = z.object({
  name: z.string().min(1).optional(),
  /** 轮换密钥时传入明文（仅在本次响应中回显一次）。 */
  secret: z.string().min(8).optional(),
  enabled: z.boolean().optional(),
  promptTemplate: z.string().min(1).optional(),
  workspacePath: z.string().nullable().optional(),
  permissionPreset: PermissionPresetSchema.optional(),
  delivery: CronDeliveryConfigSchema.partial().optional(),
  rateLimitPerMin: z.number().int().positive().max(600).optional(),
});
export type WebhookUpdateRequest = z.infer<typeof WebhookUpdateRequestSchema>;

/**
 * 新建 Webhook 后的响应体。
 *
 * 明文密钥**只在新建的那一次响应里出现**；此后任何读取 / 更新接口
 * 都只返回掩码视图（`hasSecret` + `maskedSecret`）。
 */
export const WebhookSecretResponseSchema = z.object({
  hook: WebhookViewSchema,
  secret: z.string(),
});
export type WebhookSecretResponse = z.infer<typeof WebhookSecretResponseSchema>;

/** 更新 Webhook 的响应体：**绝不**含明文密钥。 */
export const WebhookUpdateResponseSchema = z.object({
  hook: WebhookViewSchema,
});
export type WebhookUpdateResponse = z.infer<typeof WebhookUpdateResponseSchema>;

/** Webhook 列表响应。 */
export const WebhookListResponseSchema = z.object({
  webhooks: z.array(WebhookViewSchema).default([]),
});
export type WebhookListResponse = z.infer<typeof WebhookListResponseSchema>;

/** 入站 Webhook 的校验失败原因。 */
export const WebhookRejectReasonSchema = z.enum([
  'not_found',
  'disabled',
  'bad_signature',
  'stale_timestamp',
  'body_too_large',
  'rate_limited',
]);
export type WebhookRejectReason = z.infer<typeof WebhookRejectReasonSchema>;
