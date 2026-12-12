import { z } from 'zod';
import { PermissionPresetSchema } from './permissions.js';
import { BudgetConfigSchema, ModelRoutingConfigSchema } from './usage.js';
import { VoiceSettingsSchema } from './voice.js';
import { CronDeliveryConfigSchema } from './cron.js';

export const ModelDescriptorSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().int().optional(),
  maxOutputTokens: z.number().int().optional(),
  supportsTools: z.boolean().default(true),
  supportsReasoning: z.boolean().default(false),
  /** 是否支持视觉识图；留空时按模型名自动推断。 */
  supportsVision: z.boolean().optional(),
  /** V5：输入单价（USD / 100 万 Token）。留空时回退内置价表，未命中则为 null（不瞎猜）。 */
  inputPricePer1M: z.number().nonnegative().optional(),
  /** V5：输出单价（USD / 100 万 Token）。 */
  outputPricePer1M: z.number().nonnegative().optional(),
  /** V5：缓存命中单价（USD / 100 万 Token）。 */
  cacheReadPricePer1M: z.number().nonnegative().optional(),
  /** V5：缓存写入单价（USD / 100 万 Token）。 */
  cacheWritePricePer1M: z.number().nonnegative().optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

/** 常见视觉模型名特征（大小写不敏感）。 */
const VISION_MODEL_PATTERN =
  /(gpt-4o|gpt-4\.1|gpt-4-turbo|chatgpt-4o|\bo1\b|\bo3\b|\bo4-mini\b|claude-3|claude-sonnet-4|claude-opus-4|claude-haiku-4|gemini|qwen.*vl|qvq|pixtral|llava|glm-4v|step-1v|doubao.*vision|kimi-latest|moonshot.*vision|minimax-01)/i;

/**
 * 推断模型是否支持视觉识图。
 *
 * - `explicit` 显式给出时直接采用（用户在能力中心手动开关）；
 * - 否则按模型 ID 匹配常见视觉模型特征，命中为 true，其余默认 false。
 */
export function inferModelVision(modelId: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (!modelId) return false;
  return VISION_MODEL_PATTERN.test(modelId);
}

export const LlmProtocolSchema = z.enum(['openai', 'anthropic']);
export type LlmProtocol = z.infer<typeof LlmProtocolSchema>;

/** 提供商配置。apiKey 落盘时为 `nx1:<iv>:<tag>:<ciphertext>` 密文。 */
export const ProviderConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  protocol: LlmProtocolSchema,
  baseUrl: z.string(),
  apiKey: z.string().optional(),
  headers: z.record(z.string()).default({}),
  models: z.array(ModelDescriptorSchema).default([]),
  enabled: z.boolean().default(true),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/** 对外展示用的提供商视图：绝不返回明文密钥。 */
export const ProviderViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  protocol: LlmProtocolSchema,
  baseUrl: z.string(),
  models: z.array(ModelDescriptorSchema),
  enabled: z.boolean(),
  hasApiKey: z.boolean(),
  maskedApiKey: z.string().nullable(),
});
export type ProviderView = z.infer<typeof ProviderViewSchema>;

export const SettingsSchema = z.object({
  defaultProviderId: z.string().nullable().default(null),
  defaultModelId: z.string().nullable().default(null),
  defaultPermissionPreset: PermissionPresetSchema.default('workspace-write'),
  stepBudget: z.number().int().default(24),
  seatbeltEnabled: z.boolean().default(true),
  defaultMaxRounds: z.number().int().default(50),
  /** 复杂任务自动复盘开关。 */
  distillEnabled: z.boolean().default(true),
  /** 自动复盘触发所需的最小工具调用次数。 */
  distillMinToolCalls: z.number().int().default(8),
  /** 复盘辅助模型（留空表示跟随当前会话模型）。 */
  auxiliaryProviderId: z.string().nullable().default(null),
  auxiliaryModelId: z.string().nullable().default(null),
  /** V4：零侵入工作区快照（检查点）总开关。 */
  checkpointsEnabled: z.boolean().default(true),
  /** V4：单个项目保留的最大检查点数。 */
  checkpointMaxPerProject: z.number().int().positive().default(20),
  /** V4：单文件快照大小上限（MB），超过则不纳入快照。 */
  checkpointMaxFileSizeMb: z.number().int().positive().default(10),
  /** V4：影子快照库总容量上限（MB），超出自动淘汰最旧快照。 */
  checkpointMaxTotalSizeMb: z.number().int().positive().default(500),
  /** V5：多模型角色路由（fast / reasoning / fallback 槽位）。 */
  modelRouting: ModelRoutingConfigSchema.default({}),
  /** V5：分级预算上限（会话费用 / 会话 Token / 每日费用）。 */
  budget: BudgetConfigSchema.default({}),
  /** V8：语音（STT / TTS）设置。 */
  voice: VoiceSettingsSchema.optional(),
  /** V11：首次启动引导向导是否已完成。 */
  onboardingCompleted: z.boolean().default(false),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const McpServerConfigSchema = z.object({
  name: z.string(),
  transport: z.enum(['stdio', 'http', 'sse']),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  url: z.string().optional(),
  headers: z.record(z.string()).default({}),
  enabled: z.boolean().default(true),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpConfigFileSchema = z.object({
  mcpServers: z.record(McpServerConfigSchema).default({}),
});
export type McpConfigFile = z.infer<typeof McpConfigFileSchema>;

export const CronTaskSchema = z.object({
  id: z.string(),
  name: z.string(),
  cronExpr: z.string(),
  prompt: z.string(),
  workspacePath: z.string().nullable().default(null),
  sessionId: z.string().nullable().default(null),
  permissionPreset: PermissionPresetSchema.default('workspace-write'),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  lastRunAt: z.string().nullable().default(null),
  lastStatus: z.enum(['success', 'failed', 'running']).nullable().default(null),
  lastDurationMs: z.number().nullable().default(null),
  lastMessage: z.string().nullable().default(null),
  /** V10：失败后的最大重试次数（0~3，默认 0 即不重试）。 */
  maxRetries: z.number().int().min(0).max(3).default(0),
  /** V10：两次重试之间的等待毫秒数（默认 5000）。 */
  retryDelayMs: z.number().int().min(0).max(600_000).default(5000),
  /** V10：执行完成后的推送配置。 */
  delivery: CronDeliveryConfigSchema.default({ mode: 'none' }),
});
export type CronTask = z.infer<typeof CronTaskSchema>;

export const CronConfigFileSchema = z.object({
  tasks: z.array(CronTaskSchema).default([]),
});
export type CronConfigFile = z.infer<typeof CronConfigFileSchema>;

export const ModelsConfigFileSchema = z.object({
  providers: z.record(ProviderConfigSchema).default({}),
});
export type ModelsConfigFile = z.infer<typeof ModelsConfigFileSchema>;

export const DaemonInfoSchema = z.object({
  pid: z.number().int(),
  port: z.number().int(),
  token: z.string(),
  startedAt: z.string(),
  version: z.string(),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;
