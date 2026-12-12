import { z } from 'zod';
import {
  ApprovalDecisionSchema,
  GoalActivationSchema,
  GoalPhaseSchema,
  PermissionPresetSchema,
  PlanPhaseSchema,
} from './permissions.js';
import { AttachmentRefSchema, MessageOriginSchema } from './attachments.js';
import { InputModeSchema } from './voice.js';
import { SessionEnvironmentSchema } from './ssh.js';

/** 日志行的公共字段。 */
const eventBase = {
  seq: z.number().int().nonnegative(),
  timestamp: z.string(),
  id: z.string(),
};

export const TurnEndReasonSchema = z.enum([
  'completed',
  'cancelled',
  'error',
  'budget_exhausted',
]);
export type TurnEndReason = z.infer<typeof TurnEndReasonSchema>;

export const ToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  args: z.record(z.unknown()).default({}),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  /** V5：缓存命中输入 Token。 */
  cacheReadTokens: z.number().optional(),
  /** V5：缓存写入 Token。 */
  cacheWriteTokens: z.number().optional(),
  /** V5：按单价表估算的美元费用；未定价模型为 null。 */
  estimatedCostUsd: z.number().nullable().optional(),
  /** V5：实际使用的 Provider。 */
  providerId: z.string().optional(),
  /** V5：实际使用的模型。 */
  modelId: z.string().optional(),
  /** V5：本次调用承担的角色槽位。 */
  role: z.enum(['primary', 'fast', 'reasoning']).optional(),
  /** V5：触发故障回退时的原目标模型标识。 */
  fallbackFrom: z.string().optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

/* ------------------------------------------------------------------ */
/* 持久化事件（写入 log.jsonl）                                          */
/* ------------------------------------------------------------------ */

export const SessionCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal('session/created'),
  mode: z.enum(['chat', 'build']),
  workspacePath: z.string(),
  title: z.string().optional(),
  parentSessionId: z.string().optional(),
  /** V7：分支来源会话 id（历史日志缺省，天然向后兼容）。 */
  forkedFromSessionId: z.string().optional(),
  /** V7：分支截断点（源会话事件 seq）。 */
  forkedFromEventSeq: z.number().int().nonnegative().optional(),
  /** V4：会话绑定的执行环境（历史会话缺省为本地）。 */
  environment: SessionEnvironmentSchema.default({ kind: 'local' }),
});

export const PermissionChangeEventSchema = z.object({
  ...eventBase,
  type: z.literal('permission/change'),
  preset: PermissionPresetSchema,
});

export const ModelChangeEventSchema = z.object({
  ...eventBase,
  type: z.literal('model/change'),
  providerId: z.string(),
  modelId: z.string(),
});

export const TurnStartEventSchema = z.object({
  ...eventBase,
  type: z.literal('turn/start'),
  turnId: z.string(),
  prompt: z.string(),
  source: z.enum(['user', 'goal', 'cron', 'plugin']).default('user'),
});

export const StepStartEventSchema = z.object({
  ...eventBase,
  type: z.literal('step/start'),
  turnId: z.string(),
  stepId: z.string(),
  index: z.number().int(),
});

export const StepEndEventSchema = z.object({
  ...eventBase,
  type: z.literal('step/end'),
  turnId: z.string(),
  stepId: z.string(),
  index: z.number().int(),
  reason: TurnEndReasonSchema.default('completed'),
});

export const TurnEndEventSchema = z.object({
  ...eventBase,
  type: z.literal('turn/end'),
  turnId: z.string(),
  reason: TurnEndReasonSchema,
  error: z.string().optional(),
});

export const SystemSnapshotEventSchema = z.object({
  ...eventBase,
  type: z.literal('system/snapshot'),
  content: z.string(),
});

export const ContextCompactedEventSchema = z.object({
  ...eventBase,
  type: z.literal('context/compacted'),
  summary: z.string(),
  replacedMessages: z.number().int().default(0),
});

/**
 * V10：手动 / 按需触发的上下文压缩事件。
 *
 * 与 `context/compacted`（模型摘要式压缩）并列：
 * 本事件由纯 TS 本地压缩器写入，记录压缩前后的 Token 估算与摘要预览，
 * 用于上下文水位可观测与前端提示。
 */
export const SessionCompactedEventSchema = z.object({
  ...eventBase,
  type: z.literal('session/compacted'),
  /** 压缩前的估算 Token。 */
  beforeTokens: z.number().int().nonnegative().default(0),
  /** 压缩后的估算 Token。 */
  afterTokens: z.number().int().nonnegative().default(0),
  /** 节省的 Token。 */
  savedTokens: z.number().int().nonnegative().default(0),
  /** 结构化摘要正文（保留，用于重建压缩后的上下文）。 */
  summary: z.string().default(''),
  /** 摘要预览（截断至 500 字符）。 */
  summaryPreview: z.string().default(''),
  /** 被压缩掉的轮次条数。 */
  replacedMessages: z.number().int().nonnegative().default(0),
});

export const UserMessageEventSchema = z.object({
  ...eventBase,
  type: z.literal('user/message'),
  content: z.string(),
  source: z.enum(['user', 'goal', 'cron', 'plugin']).default('user'),
  /** V3：随消息携带的图片附件元数据（不含二进制）。 */
  attachments: z.array(AttachmentRefSchema).default([]),
  /** V3：消息来源通道（如飞书）。 */
  origin: MessageOriginSchema.optional(),
  /** V8：输入方式（voice = 语音转写写入）。 */
  inputMode: InputModeSchema.optional(),
});

export const AssistantMessageEventSchema = z.object({
  ...eventBase,
  type: z.literal('assistant/message'),
  content: z.string().default(''),
  reasoning: z.string().optional(),
  toolCalls: z.array(ToolCallSchema).default([]),
  usage: UsageSchema.optional(),
});

export const ToolCallEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool/call'),
  turnId: z.string(),
  stepId: z.string(),
  callId: z.string(),
  name: z.string(),
  args: z.record(z.unknown()).default({}),
});

export const ToolResultEventSchema = z.object({
  ...eventBase,
  type: z.literal('tool/result'),
  turnId: z.string(),
  stepId: z.string(),
  callId: z.string(),
  name: z.string(),
  content: z.string().default(''),
  isError: z.boolean().default(false),
  durationMs: z.number().optional(),
  spillPath: z.string().optional(),
});

export const PlanChangeEventSchema = z.object({
  ...eventBase,
  type: z.literal('plan/change'),
  phase: PlanPhaseSchema,
  title: z.string().optional(),
  markdownPlan: z.string().optional(),
  feedback: z.string().optional(),
});

export const ApprovalAskedEventSchema = z.object({
  ...eventBase,
  type: z.literal('approval/asked'),
  turnId: z.string().optional(),
  stepId: z.string().optional(),
  callId: z.string().optional(),
  approvalId: z.string(),
  toolName: z.string(),
  title: z.string(),
  detail: z.string().default(''),
  reason: z.string(),
  target: z.string().optional(),
  params: z.record(z.unknown()).default({}),
});

export const ApprovalDecidedEventSchema = z.object({
  ...eventBase,
  type: z.literal('approval/decided'),
  approvalId: z.string(),
  decision: ApprovalDecisionSchema,
  note: z.string().optional(),
});

export const GoalChangeEventSchema = z.object({
  ...eventBase,
  type: z.literal('goal/change'),
  phase: GoalPhaseSchema,
  goal: z.string(),
  summary: z.string().optional(),
  roundsStarted: z.number().int().default(0),
  maxRounds: z.number().int().default(50),
  activation: GoalActivationSchema,
});

export const GoalRoundEventSchema = z.object({
  ...eventBase,
  type: z.literal('goal/round'),
  round: z.number().int(),
  maxRounds: z.number().int(),
  prompt: z.string(),
});

export const SubagentSpawnedEventSchema = z.object({
  ...eventBase,
  type: z.literal('subagent/spawned'),
  parentSessionId: z.string(),
  subSessionId: z.string(),
  role: z.string(),
  prompt: z.string(),
  mode: z.enum(['read-only', 'inherit', 'worktree']),
  depth: z.number().int(),
  /** V9：是否为后台非阻塞派发（老事件缺省即同步等待）。 */
  background: z.boolean().optional(),
});

/** V9：子任务实时进度事件（写入父会话日志，SSE 同步推送到看板）。 */
export const SubagentProgressEventSchema = z.object({
  ...eventBase,
  type: z.literal('subagent/progress'),
  parentSessionId: z.string(),
  subSessionId: z.string(),
  role: z.string(),
  /** 已推进的步序号（从 1 开始）。 */
  step: z.number().int().nonnegative().default(0),
  /** 触发进度的工具名（阶段切换时为空）。 */
  toolName: z.string().nullable().default(null),
  /** 可读进度描述。 */
  message: z.string().default(''),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']).default('running'),
});

export const SubagentCompletedEventSchema = z.object({
  ...eventBase,
  type: z.literal('subagent/completed'),
  parentSessionId: z.string(),
  subSessionId: z.string(),
  role: z.string(),
  status: z.enum(['completed', 'failed', 'cancelled']),
  summary: z.string().default(''),
  worktreePath: z.string().optional(),
  diffStat: z.string().optional(),
});

export const CheckpointCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal('checkpoint/created'),
  checkpointId: z.string(),
  turnId: z.string(),
  triggerTool: z.string(),
  reason: z.string(),
  scope: z.enum(['workspace', 'touched-files', 'pre-rollback']),
  fileCount: z.number().int(),
});

export const CheckpointRestoredEventSchema = z.object({
  ...eventBase,
  type: z.literal('checkpoint/restored'),
  checkpointId: z.string(),
  backupCheckpointId: z.string(),
  restoredPaths: z.array(z.string()),
  deletedPaths: z.array(z.string()),
});

/** V5：用户为当前会话临时追加预算额度。 */
export const BudgetExtendedEventSchema = z.object({
  ...eventBase,
  type: z.literal('budget/extended'),
  extraCostUsd: z.number().nonnegative().default(0),
  extraTokens: z.number().int().nonnegative().default(0),
  note: z.string().optional(),
});

/** V5：预算熔断（100% 超限）事件。 */
export const BudgetExceededEventSchema = z.object({
  ...eventBase,
  type: z.literal('budget/exceeded'),
  turnId: z.string(),
  dimension: z.enum(['session_cost', 'session_token', 'daily_cost']),
  currentValue: z.number(),
  limitValue: z.number(),
  message: z.string(),
});

export const SessionEventSchema = z.discriminatedUnion('type', [
  SessionCreatedEventSchema,
  PermissionChangeEventSchema,
  ModelChangeEventSchema,
  TurnStartEventSchema,
  StepStartEventSchema,
  StepEndEventSchema,
  TurnEndEventSchema,
  SystemSnapshotEventSchema,
  ContextCompactedEventSchema,
  SessionCompactedEventSchema,
  UserMessageEventSchema,
  AssistantMessageEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  PlanChangeEventSchema,
  ApprovalAskedEventSchema,
  ApprovalDecidedEventSchema,
  GoalChangeEventSchema,
  GoalRoundEventSchema,
  SubagentSpawnedEventSchema,
  SubagentProgressEventSchema,
  SubagentCompletedEventSchema,
  CheckpointCreatedEventSchema,
  CheckpointRestoredEventSchema,
  BudgetExtendedEventSchema,
  BudgetExceededEventSchema,
]);
export type SessionEvent = z.infer<typeof SessionEventSchema>;
export type SessionEventType = SessionEvent['type'];

/* ------------------------------------------------------------------ */
/* 实时流事件（仅 SSE 推送，不落盘；聚合后写入 assistant/message）        */
/* ------------------------------------------------------------------ */

export const RuntimeStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('runtime/text-delta'),
    sessionId: z.string(),
    turnId: z.string(),
    stepId: z.string(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('runtime/reasoning-delta'),
    sessionId: z.string(),
    turnId: z.string(),
    stepId: z.string(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal('runtime/tool-progress'),
    sessionId: z.string(),
    turnId: z.string(),
    stepId: z.string(),
    callId: z.string(),
    name: z.string(),
    phase: z.enum(['start', 'progress', 'end']),
    detail: z.string().optional(),
    durationMs: z.number().optional(),
    isError: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('runtime/subagent-progress'),
    sessionId: z.string(),
    subSessionId: z.string(),
    role: z.string(),
    step: z.number().int().nonnegative().default(0),
    toolName: z.string().nullable().default(null),
    message: z.string().default(''),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']).default('running'),
  }),
  z.object({
    type: z.literal('runtime/session-state'),
    sessionId: z.string(),
    view: z.unknown(),
  }),
  z.object({
    type: z.literal('runtime/drafts-updated'),
    /** 触发更新的会话（全局事件时为空）。 */
    sessionId: z.string().optional(),
    pendingCount: z.number().int().default(0),
    draftId: z.string().optional(),
  }),
  z.object({
    type: z.literal('runtime/channel-status'),
    channelId: z.string(),
    state: z.enum(['disabled', 'connecting', 'connected', 'error']),
    lastConnectedAt: z.string().nullable().optional(),
    lastError: z.string().nullable().optional(),
    boundSessions: z.number().int().optional(),
    recentRejectedSenders: z
      .array(
        z.object({
          senderId: z.string(),
          name: z.string().optional(),
          rejectedAt: z.string(),
        }),
      )
      .optional(),
  }),
  z.object({
    type: z.literal('runtime/memory-warning'),
    sessionId: z.string().optional(),
    scope: z.enum(['user', 'global', 'project']).optional(),
    /** 人类可读的告警说明。 */
    message: z.string().default(''),
    byteLength: z.number().int().optional(),
    limitBytes: z.number().int().optional(),
  }),
  z.object({
    type: z.literal('runtime/context-usage'),
    sessionId: z.string(),
    estimatedTokens: z.number().int().nonnegative(),
    contextWindow: z.number().int().positive(),
    utilization: z.number().nonnegative(),
    warningLevel: z.enum(['ok', 'high', 'critical']),
    messageCount: z.number().int().nonnegative(),
    compactedCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('runtime/budget-warning'),
    sessionId: z.string(),
    level: z.enum(['warning', 'exceeded']),
    dimension: z.enum(['session_cost', 'session_token', 'daily_cost']),
    ratio: z.number(),
    currentValue: z.number(),
    limitValue: z.number(),
    message: z.string().default(''),
  }),
]);
export type RuntimeStreamEvent = z.infer<typeof RuntimeStreamEventSchema>;
export type RuntimeStreamEventType = RuntimeStreamEvent['type'];
