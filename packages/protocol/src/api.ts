import { z } from 'zod';
import {
  ApprovalRequestSchema,
  GoalStateSchema,
  PermissionPresetSchema,
  PlanStateSchema,
} from './permissions.js';
import { CronTaskSchema, ProviderViewSchema, SettingsSchema } from './config.js';
import { AttachmentRefSchema, MessageOriginSchema } from './attachments.js';
import { CheckpointSummarySchema } from './checkpoints.js';
import { SessionEnvironmentSchema } from './ssh.js';
import { SessionBudgetSnapshotSchema } from './usage.js';
import { BrowserConfigSchema, BrowserStatusSchema } from './browser.js';
import { SubagentRecordSchema } from './subagents.js';
import { CronDeliveryConfigSchema } from './cron.js';

/* ---------------------------- 会话视图 ---------------------------- */

export const ToolStepViewSchema = z.object({
  callId: z.string(),
  name: z.string(),
  args: z.record(z.unknown()).default({}),
  status: z.enum(['running', 'done', 'error']),
  content: z.string().default(''),
  isError: z.boolean().default(false),
  durationMs: z.number().optional(),
  spillPath: z.string().optional(),
  subagent: z
    .object({
      subSessionId: z.string(),
      role: z.string(),
      status: z.enum(['completed', 'failed', 'cancelled', 'running']),
      summary: z.string().default(''),
      worktreePath: z.string().optional(),
      diffStat: z.string().optional(),
    })
    .optional(),
});
export type ToolStepView = z.infer<typeof ToolStepViewSchema>;

export const MessageViewSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  reasoning: z.string().optional(),
  toolSteps: z.array(ToolStepViewSchema).default([]),
  source: z.enum(['user', 'goal', 'cron', 'plugin']).optional(),
  /** V3：消息携带的图片附件。 */
  attachments: z.array(AttachmentRefSchema).default([]),
  /** V3：消息来源通道。 */
  origin: MessageOriginSchema.optional(),
  /** V4：触发了检查点的轮次可在消息气泡旁直接展示「回滚到此轮前」。 */
  checkpointId: z.string().optional(),
  /** V7：该消息在 log.jsonl 中的 seq（供精准 Fork 使用）。 */
  eventSeq: z.number().int().nonnegative().optional(),
  /** V8：输入方式（voice = 语音转写）。 */
  inputMode: z.enum(['text', 'voice']).optional(),
  timestamp: z.string(),
});
export type MessageView = z.infer<typeof MessageViewSchema>;

export const QuestionViewSchema = z.object({
  questionId: z.string(),
  toolCallId: z.string(),
  prompt: z.string(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  multiple: z.boolean().default(false),
});
export type QuestionView = z.infer<typeof QuestionViewSchema>;

export const SessionViewSchema = z.object({
  sessionId: z.string(),
  mode: z.enum(['chat', 'build']),
  workspacePath: z.string(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  status: z.enum(['idle', 'running', 'waiting-approval', 'waiting-question', 'waiting-plan', 'error']),
  permissionPreset: PermissionPresetSchema,
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  plan: PlanStateSchema,
  goal: GoalStateSchema,
  messages: z.array(MessageViewSchema).default([]),
  pendingApproval: ApprovalRequestSchema.nullable().default(null),
  pendingQuestion: QuestionViewSchema.nullable().default(null),
  parentSessionId: z.string().nullable().default(null),
  /** V4：会话绑定的执行环境。 */
  environment: SessionEnvironmentSchema.default({ kind: 'local' }),
  /** V4：本会话的全部检查点（按时间倒序）。 */
  checkpoints: z.array(CheckpointSummarySchema).default([]),
  /** V5：本会话的 Token / 费用预算快照（未产生用量时为 undefined）。 */
  usageSummary: SessionBudgetSnapshotSchema.optional(),
  /** V7：分支来源会话 id（非分支会话为 null）。 */
  forkedFromSessionId: z.string().nullable().default(null),
  /** V7：分支截断点（源会话事件 seq，非分支会话为 null）。 */
  forkedFromEventSeq: z.number().int().nonnegative().nullable().default(null),
});
export type SessionView = z.infer<typeof SessionViewSchema>;

export const SessionSummarySchema = z.object({
  sessionId: z.string(),
  mode: z.enum(['chat', 'build']),
  workspacePath: z.string(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  status: z.enum(['idle', 'running', 'waiting-approval', 'waiting-question', 'waiting-plan', 'error']),
  messageCount: z.number().int().default(0),
  hasPendingApproval: z.boolean().default(false),
  parentSessionId: z.string().nullable().default(null),
  /** V4：会话绑定的执行环境。 */
  environment: SessionEnvironmentSchema.default({ kind: 'local' }),
  /** V7：分支来源会话 id（非分支会话为 null）。 */
  forkedFromSessionId: z.string().nullable().default(null),
  /** V7：分支截断点（源会话事件 seq，非分支会话为 null）。 */
  forkedFromEventSeq: z.number().int().nonnegative().nullable().default(null),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/* ---------------------------- 请求体 ---------------------------- */

export const CreateSessionRequestSchema = z.object({
  mode: z.enum(['chat', 'build']).default('chat'),
  workspacePath: z.string().optional(),
  title: z.string().optional(),
  /** V4：可选的执行环境绑定（本地 / 远程 SSH 主机档案）。 */
  environment: SessionEnvironmentSchema.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

/** V7：会话分叉请求。 */
export const ForkSessionRequestSchema = z.object({
  /** 按消息序号分叉（0 起，指向该消息）。 */
  atMessageIndex: z.number().int().nonnegative().optional(),
  /** 按事件 seq 分叉（更精准）。 */
  atEventSeq: z.number().int().nonnegative().optional(),
  /** 分支会话标题（缺省为「原标题 (分支)」）。 */
  title: z.string().optional(),
});
export type ForkSessionRequest = z.infer<typeof ForkSessionRequestSchema>;

/**
 * 提交消息请求。
 * 文本与附件至少一项非空（支持「只发图片不配文字」）。
 */
export const SubmitRequestSchema = z
  .object({
    content: z.string().default(''),
    attachmentIds: z.array(z.string()).default([]),
    /** V8：输入方式（voice = 语音转写写入输入框）。 */
    inputMode: z.enum(['text', 'voice']).default('text'),
  })
  .refine(
    (v) => v.content.trim().length > 0 || v.attachmentIds.length > 0,
    { message: 'content 与 attachmentIds 至少提供一项' },
  );
export type SubmitRequest = z.infer<typeof SubmitRequestSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  decision: z.enum(['allowed-once', 'rejected']),
  note: z.string().optional(),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;

export const QuestionAnswerRequestSchema = z.object({
  answer: z.union([z.string(), z.array(z.string())]),
});
export type QuestionAnswerRequest = z.infer<typeof QuestionAnswerRequestSchema>;

export const PlanDecisionRequestSchema = z.object({
  decision: z.enum(['approve', 'revise']),
  feedback: z.string().optional(),
});
export type PlanDecisionRequest = z.infer<typeof PlanDecisionRequestSchema>;

export const ProviderUpsertRequestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  protocol: z.enum(['openai', 'anthropic']),
  baseUrl: z.string().min(1),
  apiKey: z.string().optional(),
  headers: z.record(z.string()).optional(),
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        contextWindow: z.number().int().optional(),
        maxOutputTokens: z.number().int().optional(),
        supportsTools: z.boolean().optional(),
        supportsReasoning: z.boolean().optional(),
        supportsVision: z.boolean().optional(),
        /** V5：输入单价（USD / 100 万 Token）。 */
        inputPricePer1M: z.number().nonnegative().optional(),
        /** V5：输出单价（USD / 100 万 Token）。 */
        outputPricePer1M: z.number().nonnegative().optional(),
        /** V5：缓存命中单价（USD / 100 万 Token）。 */
        cacheReadPricePer1M: z.number().nonnegative().optional(),
        /** V5：缓存写入单价（USD / 100 万 Token）。 */
        cacheWritePricePer1M: z.number().nonnegative().optional(),
      }),
    )
    .optional(),
  enabled: z.boolean().optional(),
});
export type ProviderUpsertRequest = z.infer<typeof ProviderUpsertRequestSchema>;

export const TestModelRequestSchema = z.object({
  providerId: z.string(),
  modelId: z.string().optional(),
});
export type TestModelRequest = z.infer<typeof TestModelRequestSchema>;

export const McpServerUpsertSchema = z.object({
  name: z.string().min(1),
  transport: z.enum(['stdio', 'http', 'sse']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  url: z.string().optional(),
  headers: z.record(z.string()).optional(),
  enabled: z.boolean().optional(),
});
export type McpServerUpsert = z.infer<typeof McpServerUpsertSchema>;

export const CronUpsertSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  cronExpr: z.string().min(1),
  prompt: z.string().min(1),
  workspacePath: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  permissionPreset: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
  enabled: z.boolean().optional(),
  /** V10：失败后的最大重试次数（0~3）。 */
  maxRetries: z.number().int().min(0).max(3).optional(),
  /** V10：两次重试之间的等待毫秒数。 */
  retryDelayMs: z.number().int().min(0).max(600_000).optional(),
  /** V10：执行完成后的推送配置。 */
  delivery: CronDeliveryConfigSchema.optional(),
});
export type CronUpsert = z.infer<typeof CronUpsertSchema>;

export const UpdateSettingsRequestSchema = SettingsSchema.partial();
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequestSchema>;

export const SkillSummarySchema = z.object({
  name: z.string(),
  description: z.string().default(''),
  source: z.enum(['project', 'user']),
  path: z.string(),
  /** V11：技能是否处于启用态（停用后不再注入系统提示词）。 */
  enabled: z.boolean().default(true),
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const ProvidersResponseSchema = z.object({
  providers: z.array(ProviderViewSchema),
});
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const CronListResponseSchema = z.object({
  tasks: z.array(CronTaskSchema),
});
export type CronListResponse = z.infer<typeof CronListResponseSchema>;

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  pid: z.number().int(),
  /** V12：实际监听端口（桌面端健康探针需要它定位本地引擎）。 */
  port: z.number().int(),
  startedAt: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/* --------------------------- V9 浏览器与子任务 --------------------------- */

/** V9：浏览器配置读写请求体（部分更新）。 */
export const BrowserConfigRequestSchema = BrowserConfigSchema.partial();
export type BrowserConfigRequest = z.infer<typeof BrowserConfigRequestSchema>;

/** V9：浏览器配置 + 运行态响应。 */
export const BrowserStatusResponseSchema = z.object({
  config: BrowserConfigSchema,
  status: BrowserStatusSchema,
});
export type BrowserStatusResponse = z.infer<typeof BrowserStatusResponseSchema>;

/** V9：子任务列表响应。 */
export const SubagentListResponseSchema = z.object({
  subagents: z.array(SubagentRecordSchema).default([]),
});
export type SubagentListResponse = z.infer<typeof SubagentListResponseSchema>;

/** V9：子任务事件日志响应。 */
export const SubagentEventsResponseSchema = z.object({
  subSessionId: z.string(),
  events: z.array(
    z.object({
      type: z.string(),
      step: z.number().int().nonnegative().default(0),
      toolName: z.string().nullable().default(null),
      message: z.string().default(''),
      status: z.string().default('running'),
      timestamp: z.string(),
    }),
  ).default([]),
});
export type SubagentEventsResponse = z.infer<typeof SubagentEventsResponseSchema>;

/** V9：通用操作结果。 */
export const OperationResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().default(''),
});
export type OperationResult = z.infer<typeof OperationResultSchema>;
