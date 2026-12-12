import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* V10：上下文水位与压缩可观测                                          */
/* ------------------------------------------------------------------ */

/** 上下文水位预警级别。 */
export const ContextWarningLevelSchema = z.enum(['ok', 'high', 'critical']);
export type ContextWarningLevel = z.infer<typeof ContextWarningLevelSchema>;

/**
 * 上下文水位快照。
 *
 * `estimatedTokens` 由纯 TS 中英文启发式估算器给出（**不是**真实分词结果），
 * 用途是给用户一个稳定、离线、无依赖的水位参考。
 */
export const ContextBudgetSnapshotSchema = z.object({
  /** 估算出的上下文 Token 数。 */
  estimatedTokens: z.number().int().nonnegative(),
  /** 上下文窗口上限。 */
  contextWindow: z.number().int().positive(),
  /** 占用比例（0~1+）。 */
  utilization: z.number().nonnegative(),
  warningLevel: ContextWarningLevelSchema,
  /** 当前投影出的消息条数。 */
  messageCount: z.number().int().nonnegative(),
  /** 已发生的压缩次数。 */
  compactedCount: z.number().int().nonnegative(),
  lastCompactedAt: z.string().nullable().default(null),
});
export type ContextBudgetSnapshot = z.infer<typeof ContextBudgetSnapshotSchema>;

/** 一次手动 / 自动上下文压缩的结果。 */
export const ContextCompactResultSchema = z.object({
  sessionId: z.string(),
  beforeTokens: z.number().int().nonnegative(),
  afterTokens: z.number().int().nonnegative(),
  savedTokens: z.number().int().nonnegative(),
  /** 摘要预览（截断至 500 字符）。 */
  summaryPreview: z.string().default(''),
  /** 被压缩掉的消息条数。 */
  replacedMessages: z.number().int().nonnegative().default(0),
  /** 压缩后是否已写入 `session/compacted` 事件。 */
  compacted: z.boolean().default(false),
});
export type ContextCompactResult = z.infer<typeof ContextCompactResultSchema>;

/** 上下文查询响应体。 */
export const ContextSnapshotResponseSchema = z.object({
  sessionId: z.string(),
  snapshot: ContextBudgetSnapshotSchema,
});
export type ContextSnapshotResponse = z.infer<typeof ContextSnapshotResponseSchema>;
