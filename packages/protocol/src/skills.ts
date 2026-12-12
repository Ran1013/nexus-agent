import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* V11：技能插件可视化工作台                                            */
/* ------------------------------------------------------------------ */

/** 技能来源：用户级（stateRoot）或项目级（工作区）。 */
export const SkillSourceSchema = z.enum(['user', 'project']);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

/**
 * 技能详情（工作台列表项与详情页共用）。
 *
 * - `enabled`：是否处于启用态（停用后不再注入系统提示词）。
 * - `path`：SKILL.md 绝对路径（内核内部使用）。
 */
export const SkillDetailSchema = z.object({
  name: z.string(),
  description: z.string().default(''),
  source: SkillSourceSchema,
  path: z.string(),
  enabled: z.boolean().default(true),
});
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

/** 技能详情响应（附带完整 SKILL.md 正文）。 */
export const SkillDetailResponseSchema = z.object({
  skill: SkillDetailSchema,
  markdown: z.string(),
  resources: z.array(z.string()).default([]),
});
export type SkillDetailResponse = z.infer<typeof SkillDetailResponseSchema>;

/**
 * 技能新建 / 更新请求。
 *
 * 铁律：`name` 必须能通过 `SKILL_NAME_PATTERN`（小写字母、数字、-、_），
 * 且 `markdown` 必须带合法 Frontmatter 并通过 `MemoryGuard` 安全校验。
 */
export const SkillUpsertRequestSchema = z.object({
  name: z.string().min(2).max(63),
  markdown: z.string().min(1),
  scope: SkillSourceSchema.default('user'),
  workspaceRoot: z.string().optional(),
});
export type SkillUpsertRequest = z.infer<typeof SkillUpsertRequestSchema>;

/** 技能启停请求。 */
export const SkillToggleRequestSchema = z.object({
  enabled: z.boolean(),
});
export type SkillToggleRequest = z.infer<typeof SkillToggleRequestSchema>;

/** 技能导入请求（粘贴或上传的 .md 原文）。 */
export const SkillImportRequestSchema = z.object({
  markdown: z.string().min(1),
  scope: SkillSourceSchema.default('user'),
  workspaceRoot: z.string().optional(),
});
export type SkillImportRequest = z.infer<typeof SkillImportRequestSchema>;

/** 内置技能模板（元信息，不含正文）。 */
export const SkillTemplateSchema = z.object({
  name: z.string(),
  description: z.string(),
  tags: z.array(z.string()).default([]),
});
export type SkillTemplate = z.infer<typeof SkillTemplateSchema>;

/** 内置模板列表响应。 */
export const SkillTemplateListResponseSchema = z.object({
  templates: z.array(SkillTemplateSchema),
});
export type SkillTemplateListResponse = z.infer<typeof SkillTemplateListResponseSchema>;

/** 插件扩展点计数。 */
export const PluginExtensionCountsSchema = z.object({
  tools: z.number().int().nonnegative().default(0),
  commands: z.number().int().nonnegative().default(0),
  channels: z.number().int().nonnegative().default(0),
  environments: z.number().int().nonnegative().default(0),
  beforeStepHooks: z.number().int().nonnegative().default(0),
  afterTurnHooks: z.number().int().nonnegative().default(0),
});
export type PluginExtensionCounts = z.infer<typeof PluginExtensionCountsSchema>;

/**
 * 插件摘要：按插件维度记录其挂载的扩展点数量与名称。
 */
export const PluginSummarySchema = z.object({
  id: z.string(),
  version: z.string(),
  counts: PluginExtensionCountsSchema,
  toolNames: z.array(z.string()).default([]),
  commandNames: z.array(z.string()).default([]),
  channelIds: z.array(z.string()).default([]),
  environmentKinds: z.array(z.string()).default([]),
});
export type PluginSummary = z.infer<typeof PluginSummarySchema>;

/** 插件摘要列表响应。 */
export const PluginSummaryListResponseSchema = z.object({
  plugins: z.array(PluginSummarySchema),
});
export type PluginSummaryListResponse = z.infer<typeof PluginSummaryListResponseSchema>;
