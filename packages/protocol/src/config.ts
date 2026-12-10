import { z } from 'zod';
import { PermissionPresetSchema } from './permissions.js';

export const ModelDescriptorSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().int().optional(),
  maxOutputTokens: z.number().int().optional(),
  supportsTools: z.boolean().default(true),
  supportsReasoning: z.boolean().default(false),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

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
