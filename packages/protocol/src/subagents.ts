import { z } from 'zod';

/**
 * V9：后台并行子任务（Subagent Board）协议契约。
 *
 * 契约与 V1–V8 完全兼容：老会话日志里没有这些字段时天然缺省。
 */

/** 子任务状态。 */
export const SubagentStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

/** 子任务模式。 */
export const SubagentModeSchema = z.enum(['read-only', 'inherit', 'worktree']);
export type SubagentMode = z.infer<typeof SubagentModeSchema>;

/**
 * 子任务记录（持久化于 `sessions/<parentId>/subagents/index.json`）。
 *
 * 该文件是看板的唯一事实源：守护进程重启后仍可查询历史子任务。
 */
export const SubagentRecordSchema = z.object({
  subSessionId: z.string(),
  parentSessionId: z.string(),
  /** 子 Agent 职责角色名。 */
  role: z.string(),
  mode: SubagentModeSchema,
  status: SubagentStatusSchema,
  /** 是否为后台非阻塞派发。 */
  background: z.boolean().default(false),
  /** 派发时的任务提示词摘要。 */
  prompt: z.string().default(''),
  /** 最终结论摘要。 */
  summary: z.string().default(''),
  /** 失败原因。 */
  error: z.string().nullable().default(null),
  /** worktree 模式下的隔离工作区路径。 */
  worktreePath: z.string().nullable().default(null),
  /** worktree 变更统计。 */
  diffStat: z.string().nullable().default(null),
  /** worktree 是否已被安全清理。 */
  worktreeCleaned: z.boolean().default(false),
  /** 最新一步的可读描述（看板列表展示）。 */
  latestStep: z.string().default(''),
  /** 已推进的工具调用步数。 */
  stepCount: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** 完成时间。 */
  finishedAt: z.string().nullable().default(null),
});
export type SubagentRecord = z.infer<typeof SubagentRecordSchema>;

/** 子任务进度事件载荷（实时推送给前端看板）。 */
export const SubagentProgressSchema = z.object({
  subSessionId: z.string(),
  parentSessionId: z.string(),
  role: z.string(),
  /** 已完成的步序号（从 1 开始）。 */
  step: z.number().int().nonnegative().default(0),
  /** 触发进度的工具名（阶段切换时为空）。 */
  toolName: z.string().nullable().default(null),
  /** 可读进度描述。 */
  message: z.string().default(''),
  status: SubagentStatusSchema.default('running'),
  timestamp: z.string(),
});
export type SubagentProgress = z.infer<typeof SubagentProgressSchema>;
