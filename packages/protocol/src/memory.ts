import { z } from 'zod';

/** 单层记忆注入上限：8192 字节（8 KB）。 */
export const MEMORY_LIMIT_BYTES = 8192;

/* ------------------------------------------------------------------ */
/* 三层长期记忆                                                        */
/* ------------------------------------------------------------------ */

export const MemoryScopeSchema = z.enum(['user', 'global', 'project']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryDocumentSchema = z.object({
  scope: MemoryScopeSchema,
  /** 该层在磁盘上的绝对路径。 */
  path: z.string(),
  content: z.string().default(''),
  /** UTF-8 字节数。 */
  byteLength: z.number().int().default(0),
  limitBytes: z.number().int().default(MEMORY_LIMIT_BYTES),
  /** 是否超过 8 KB 上限（读取时未截断，写入前为真实长度）。 */
  exceeded: z.boolean().default(false),
  updatedAt: z.string().nullable().default(null),
  /** V10：该层记忆正文中解析出的全部 `#标签`。 */
  tags: z.array(z.string()).optional(),
});
export type MemoryDocument = z.infer<typeof MemoryDocumentSchema>;

export const MemoryVersionSchema = z.object({
  versionId: z.string(),
  scope: MemoryScopeSchema,
  /** 快照目录名：user / global / project-<hash>。 */
  scopeKey: z.string(),
  createdAt: z.string(),
  byteLength: z.number().int().default(0),
  /** 内容预览（截断到 400 字符）。 */
  preview: z.string().default(''),
});
export type MemoryVersion = z.infer<typeof MemoryVersionSchema>;

export const KnownProjectSchema = z.object({
  projectHash: z.string(),
  workspaceRoot: z.string(),
  updatedAt: z.string().nullable().default(null),
});
export type KnownProject = z.infer<typeof KnownProjectSchema>;

/* ------------------------------------------------------------------ */
/* 草稿提案（记忆 / 技能）                                             */
/* ------------------------------------------------------------------ */

export const DraftStatusSchema = z.enum(['pending', 'accepted', 'discarded']);
export type DraftStatus = z.infer<typeof DraftStatusSchema>;

export const DraftKindSchema = z.enum(['memory', 'skill']);
export type DraftKind = z.infer<typeof DraftKindSchema>;

export const DraftTargetScopeSchema = z.enum(['user', 'project']);
export type DraftTargetScope = z.infer<typeof DraftTargetScopeSchema>;

const draftBase = {
  id: z.string(),
  title: z.string().default(''),
  /** 提炼理由（为什么值得跨会话保留）。 */
  reason: z.string().default(''),
  status: DraftStatusSchema.default('pending'),
  sessionId: z.string().optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
  /** 用户采纳前的最后落盘位置（仅 skill 草稿）。 */
  targetPath: z.string().optional(),
  /** 草稿产生时的工作目录（project 作用域的记忆 / 技能落盘需要）。 */
  workspaceRoot: z.string().optional(),
};

export const MemoryDraftPayloadSchema = z.object({
  kind: z.literal('memory'),
  scope: MemoryScopeSchema,
  operation: z.enum(['append', 'replace']).default('append'),
  /** operation=append 时追加的文本块。 */
  proposedBlock: z.string().default(''),
  /** operation=replace 时的完整目标文本。 */
  proposedContent: z.string().optional(),
});
export type MemoryDraftPayload = z.infer<typeof MemoryDraftPayloadSchema>;

export const SkillDraftPayloadSchema = z.object({
  kind: z.literal('skill'),
  skillName: z.string(),
  targetScope: DraftTargetScopeSchema.default('user'),
  /** 完整 SKILL.md 正文（含 YAML Frontmatter）。 */
  proposedMarkdown: z.string().default(''),
  /** 是否是对已有同名技能的增量改进。 */
  isUpdate: z.boolean().default(false),
});
export type SkillDraftPayload = z.infer<typeof SkillDraftPayloadSchema>;

export const DraftPayloadSchema = z.discriminatedUnion('kind', [
  MemoryDraftPayloadSchema,
  SkillDraftPayloadSchema,
]);
export type DraftPayload = z.infer<typeof DraftPayloadSchema>;

export const DraftProposalSchema = z.discriminatedUnion('kind', [
  MemoryDraftPayloadSchema.extend(draftBase),
  SkillDraftPayloadSchema.extend(draftBase),
]);
export type DraftProposal = z.infer<typeof DraftProposalSchema>;

/** 行级 Diff 单行。 */
export const DiffLineSchema = z.object({
  type: z.enum(['context', 'add', 'del']),
  text: z.string(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

/** V10：记忆冲突类型。 */
export const MemoryConflictKindSchema = z.enum(['contradiction', 'duplicate']);
export type MemoryConflictKind = z.infer<typeof MemoryConflictKindSchema>;

/**
 * V10：记忆冲突检测结果。
 *
 * - `contradiction`：与既有记忆在同主题 / 同键名上取值冲突，或正反极性冲突；
 * - `duplicate`：与既有记忆的词元 Jaccard 相似度 >= 0.75。
 */
export const MemoryConflictSchema = z.object({
  kind: MemoryConflictKindSchema,
  /** 既有记忆命中的行（原文）。 */
  existingLine: z.string().default(''),
  /** 新提议的文本。 */
  proposedLine: z.string().default(''),
  /** 人类可读的判定理由。 */
  reason: z.string().default(''),
});
export type MemoryConflict = z.infer<typeof MemoryConflictSchema>;

/** 草稿详情（列表接口附加实时 Diff、目标路径与冲突检测结果）。 */
export type DraftDetail = DraftProposal & {
  diff: DiffLine[];
  targetPath?: string;
  /** V10：记忆草稿与既有记忆的冲突 / 重复检测结果。 */
  conflicts?: MemoryConflict[];
};

/* ------------------------------------------------------------------ */
/* 跨会话检索                                                          */
/* ------------------------------------------------------------------ */

export const SessionSearchHitSchema = z.object({
  sessionId: z.string(),
  title: z.string().default(''),
  workspacePath: z.string().default(''),
  role: z.enum(['user', 'assistant']),
  snippet: z.string().default(''),
  timestamp: z.string().default(''),
  matchedTerms: z.array(z.string()).default([]),
});
export type SessionSearchHit = z.infer<typeof SessionSearchHitSchema>;

/* ------------------------------------------------------------------ */
/* HTTP 请求体                                                          */
/* ------------------------------------------------------------------ */

export const MemorySaveRequestSchema = z.object({
  scope: MemoryScopeSchema,
  content: z.string(),
  workspacePath: z.string().optional(),
});
export type MemorySaveRequest = z.infer<typeof MemorySaveRequestSchema>;

export const MemoryRollbackRequestSchema = z.object({
  scope: MemoryScopeSchema,
  versionId: z.string().min(1),
  workspacePath: z.string().optional(),
});
export type MemoryRollbackRequest = z.infer<typeof MemoryRollbackRequestSchema>;

export const DraftAcceptRequestSchema = z.object({
  content: z.string().optional(),
  targetScope: DraftTargetScopeSchema.optional(),
});
export type DraftAcceptRequest = z.infer<typeof DraftAcceptRequestSchema>;
