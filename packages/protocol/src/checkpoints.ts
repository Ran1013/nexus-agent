import { z } from 'zod';

/**
 * V4：零侵入工作区快照（检查点）协议。
 *
 * 全部为**纯数据视图**：不含任何明文私钥或本地绝对路径的敏感信息，
 * 可安全通过 REST API 与 Web 前端传递。
 */

/** 检查点作用域。 */
export const CheckpointScopeSchema = z.enum(['workspace', 'touched-files', 'pre-rollback']);
export type CheckpointScope = z.infer<typeof CheckpointScopeSchema>;

/** 单个文件的差异行（与 memory 的 DiffLine 语义一致）。 */
export const CheckpointDiffLineSchema = z.object({
  type: z.enum(['context', 'add', 'del']),
  text: z.string(),
});
export type CheckpointDiffLine = z.infer<typeof CheckpointDiffLineSchema>;

/** 检查点摘要。 */
export const CheckpointSummarySchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  turnId: z.string(),
  createdAt: z.string(),
  triggerTool: z.string(),
  reason: z.string(),
  environmentKind: z.enum(['local', 'ssh']),
  scope: CheckpointScopeSchema,
  fileCount: z.number().int().nonnegative(),
  workspacePath: z.string(),
});
export type CheckpointSummary = z.infer<typeof CheckpointSummarySchema>;

/** 单个文件的差异条目。 */
export const FileDiffEntrySchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean().optional(),
  diffLines: z.array(CheckpointDiffLineSchema).default([]),
});
export type FileDiffEntry = z.infer<typeof FileDiffEntrySchema>;

/** 回滚前差异预览。 */
export const CheckpointDiffPreviewSchema = z.object({
  checkpoint: CheckpointSummarySchema,
  changes: z.array(FileDiffEntrySchema).default([]),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
});
export type CheckpointDiffPreview = z.infer<typeof CheckpointDiffPreviewSchema>;

/** 当前工作区变更（Git HEAD 优先，非 Git 回退会话基线检查点）。 */
export const WorkspaceDiffResponseSchema = z.object({
  basis: z.enum(['git-head', 'baseline-checkpoint', 'empty']),
  branch: z.string().nullable().optional(),
  changes: z.array(FileDiffEntrySchema).default([]),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
});
export type WorkspaceDiffResponse = z.infer<typeof WorkspaceDiffResponseSchema>;

/** 回滚请求：不传 paths 表示整轮全量还原。 */
export const RollbackRequestSchema = z.object({
  paths: z.array(z.string()).optional(),
});
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

/** 回滚执行结果。 */
export const RollbackResultSchema = z.object({
  ok: z.literal(true),
  backupCheckpointId: z.string(),
  restoredPaths: z.array(z.string()).default([]),
  deletedPaths: z.array(z.string()).default([]),
});
export type RollbackResult = z.infer<typeof RollbackResultSchema>;

/** 影子快照库容量状态。 */
export const CheckpointStoreStatusSchema = z.object({
  rootDir: z.string(),
  totalBytes: z.number().int().nonnegative(),
  blobCount: z.number().int().nonnegative(),
  checkpointCount: z.number().int().nonnegative(),
  projects: z
    .array(
      z.object({
        workspacePath: z.string(),
        checkpointCount: z.number().int().nonnegative(),
        lastTouchedAt: z.string(),
        exists: z.boolean(),
      }),
    )
    .default([]),
});
export type CheckpointStoreStatus = z.infer<typeof CheckpointStoreStatusSchema>;

/** 检查点列表响应。 */
export const CheckpointListResponseSchema = z.object({
  checkpoints: z.array(CheckpointSummarySchema).default([]),
});
export type CheckpointListResponse = z.infer<typeof CheckpointListResponseSchema>;
