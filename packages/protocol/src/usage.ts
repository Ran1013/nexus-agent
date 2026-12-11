import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* 模型角色路由                                                          */
/* ------------------------------------------------------------------ */

/**
 * 模型角色槽位。
 *
 * - `primary`：会话主模型（默认承担全部执行类任务）；
 * - `fast`：只读子 Agent / 上下文压缩 / 自动复盘使用的快速便宜模型；
 * - `reasoning`：`/plan` 规划生成阶段使用的强推理模型。
 */
export const ModelRoleSchema = z.enum(['primary', 'fast', 'reasoning']);
export type ModelRole = z.infer<typeof ModelRoleSchema>;

/** 一个已选定的「Provider + Model」组合。 */
export const ModelSlotSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
});
export type ModelSlot = z.infer<typeof ModelSlotSchema>;

/** 模型路由配置（写入 `config/settings.json`）。 */
export const ModelRoutingConfigSchema = z.object({
  /** 只读子 Agent / 上下文压缩 / 自动复盘使用的快速便宜模型（留空跟随会话主模型）。 */
  fast: ModelSlotSchema.nullable().default(null),
  /** /plan 规划阶段使用的强推理模型（留空跟随会话主模型）。 */
  reasoning: ModelSlotSchema.nullable().default(null),
  /** 主模型遇 429/5xx/超时时自动切换的备用模型（留空不启用回退）。 */
  fallback: ModelSlotSchema.nullable().default(null),
});
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfigSchema>;

/* ------------------------------------------------------------------ */
/* 预算配置                                                             */
/* ------------------------------------------------------------------ */

/** 分级预算配置（写入 `config/settings.json`）。 */
export const BudgetConfigSchema = z.object({
  /** 单会话费用上限（USD），null 表示不限制。 */
  sessionCostLimitUsd: z.number().positive().nullable().default(null),
  /** 单会话总 Token 上限，null 表示不限制。 */
  sessionTokenLimit: z.number().int().positive().nullable().default(null),
  /** 每日全局费用上限（USD），null 表示不限制。 */
  dailyCostLimitUsd: z.number().positive().nullable().default(null),
  /** 软告警比例（默认 0.8，即 80%）。 */
  warningThreshold: z.number().min(0.1).max(0.99).default(0.8),
});
export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

/* ------------------------------------------------------------------ */
/* 用量账本                                                             */
/* ------------------------------------------------------------------ */

/** 调用来源。 */
export const UsageSourceSchema = z.enum([
  'chat',
  'plan',
  'subagent',
  'compaction',
  'distill',
  'cron',
  'goal',
]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

/**
 * 一条用量事件（写入 `<stateRoot>/usage/YYYY-MM.jsonl`）。
 *
 * 铁律：只记录元数据与 Token / 费用估算，**绝不**写入密钥、请求头或 Prompt 原文。
 */
export const UsageRecordSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  /** 本地日历日 YYYY-MM-DD（便于按日聚合与每日预算判定）。 */
  date: z.string(),
  sessionId: z.string(),
  turnId: z.string().optional(),
  role: ModelRoleSchema.default('primary'),
  source: UsageSourceSchema.default('chat'),
  providerId: z.string(),
  modelId: z.string(),
  /** 触发故障回退时的原目标模型标识（如 "openai/gpt-4o"）。 */
  fallbackFrom: z.string().optional(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  /** 按单价表估算的美元费用；未定价模型为 null。 */
  estimatedCostUsd: z.number().nonnegative().nullable().default(null),
});
export type UsageRecord = z.infer<typeof UsageRecordSchema>;

/* ------------------------------------------------------------------ */
/* 聚合视图                                                             */
/* ------------------------------------------------------------------ */

/** 预算维度。 */
export const BudgetDimensionSchema = z.enum(['session_cost', 'session_token', 'daily_cost']);
export type BudgetDimension = z.infer<typeof BudgetDimensionSchema>;

/** 预算告警级别。 */
export const BudgetWarningLevelSchema = z.enum(['none', 'warning', 'exceeded']);
export type BudgetWarningLevel = z.infer<typeof BudgetWarningLevelSchema>;

/** 会话预算快照（会话视图与 REST API 共用）。 */
export const SessionBudgetSnapshotSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().nullable().default(null),
  unpricedCalls: z.number().int().nonnegative().default(0),
  effectiveSessionCostLimitUsd: z.number().nullable().default(null),
  effectiveSessionTokenLimit: z.number().int().nullable().default(null),
  dailyCostUsd: z.number().nonnegative().default(0),
  dailyCostLimitUsd: z.number().nullable().default(null),
  extraCostUsd: z.number().nonnegative().default(0),
  extraTokens: z.number().int().nonnegative().default(0),
  warningLevel: BudgetWarningLevelSchema.default('none'),
  exceededDimension: BudgetDimensionSchema.optional(),
});
export type SessionBudgetSnapshot = z.infer<typeof SessionBudgetSnapshotSchema>;

/** 用量汇总响应。 */
export const UsageSummaryResponseSchema = z.object({
  days: z.number().int().positive(),
  totalCalls: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  totalCostUsd: z.number().nonnegative().default(0),
  unpricedCalls: z.number().int().nonnegative().default(0),
  byDay: z
    .array(
      z.object({
        date: z.string(),
        calls: z.number().int().nonnegative().default(0),
        totalTokens: z.number().int().nonnegative().default(0),
        costUsd: z.number().nonnegative().default(0),
      }),
    )
    .default([]),
  byModel: z
    .array(
      z.object({
        providerId: z.string(),
        modelId: z.string(),
        calls: z.number().int().nonnegative().default(0),
        totalTokens: z.number().int().nonnegative().default(0),
        costUsd: z.number().nonnegative().default(0),
      }),
    )
    .default([]),
  byRole: z
    .array(
      z.object({
        role: ModelRoleSchema,
        calls: z.number().int().nonnegative().default(0),
        totalTokens: z.number().int().nonnegative().default(0),
        costUsd: z.number().nonnegative().default(0),
      }),
    )
    .default([]),
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;

/** 临时追加预算请求（至少传入一项正数）。 */
export const ExtendBudgetRequestSchema = z
  .object({
    extraCostUsd: z.number().positive().optional(),
    extraTokens: z.number().int().positive().optional(),
    note: z.string().optional(),
  })
  .refine((v) => (v.extraCostUsd ?? 0) > 0 || (v.extraTokens ?? 0) > 0, {
    message: '必须至少提供一项大于 0 的追加额度（extraCostUsd 或 extraTokens）',
  });
export type ExtendBudgetRequest = z.infer<typeof ExtendBudgetRequestSchema>;
