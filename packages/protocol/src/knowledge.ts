import { z } from 'zod';

/**
 * V7：纯 TS 离线本地知识库协议契约。
 *
 * 铁律：知识库的索引、检索与持久化**全部**由纯 TypeScript + Node 标准库实现，
 * 绝不引入任何原生 C++ 或外部数据库依赖。
 */

/** 单个入库文件的大小上限（20 MB）。 */
export const KB_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 单个集合最多扫描的文件数。 */
export const KB_MAX_FILES_PER_COLLECTION = 2000;
/** 切片字符数。 */
export const KB_CHUNK_SIZE = 1200;
/** 相邻切片的重叠字符数。 */
export const KB_CHUNK_OVERLAP = 200;
/** 默认返回的检索片段数。 */
export const KB_DEFAULT_TOP_K = 8;
/** 允许的最大检索片段数。 */
export const KB_MAX_TOP_K = 20;

/** 知识库集合（一个本地目录 / 文件的索引）。 */
export const KnowledgeCollectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** 集合根路径（本地绝对路径）。 */
  rootPath: z.string(),
  /** 已索引文件数。 */
  fileCount: z.number().int().nonnegative().default(0),
  /** 已索引切片数。 */
  chunkCount: z.number().int().nonnegative().default(0),
  /** 已索引总字节数。 */
  totalBytes: z.number().int().nonnegative().default(0),
  /** 最近一次同步时间。 */
  lastSyncedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  /** 同步过程中的告警（跳过文件、符号链接逃逸等）。 */
  warnings: z.array(z.string()).default([]),
});
export type KnowledgeCollection = z.infer<typeof KnowledgeCollectionSchema>;

/** 创建知识库集合请求。 */
export const CreateKnowledgeCollectionRequestSchema = z.object({
  name: z.string().min(1),
  /** 本地目录或文件路径。 */
  rootPath: z.string().min(1),
  /** 创建后是否立即同步（默认 true）。 */
  sync: z.boolean().default(true),
});
export type CreateKnowledgeCollectionRequest = z.infer<
  typeof CreateKnowledgeCollectionRequestSchema
>;

/** 增量同步结果。 */
export const KnowledgeSyncResultSchema = z.object({
  collectionId: z.string(),
  /** 本次新增的文件数。 */
  added: z.number().int().nonnegative().default(0),
  /** 本次变更的文件数。 */
  updated: z.number().int().nonnegative().default(0),
  /** 本次删除的文件数。 */
  removed: z.number().int().nonnegative().default(0),
  /** 未变更（复用旧索引）的文件数。 */
  unchanged: z.number().int().nonnegative().default(0),
  /** 跳过的文件数（超大 / 二进制 / 符号链接逃逸）。 */
  skipped: z.number().int().nonnegative().default(0),
  /** 当前集合的文件总数。 */
  fileCount: z.number().int().nonnegative().default(0),
  /** 当前集合的切片总数。 */
  chunkCount: z.number().int().nonnegative().default(0),
  warnings: z.array(z.string()).default([]),
});
export type KnowledgeSyncResult = z.infer<typeof KnowledgeSyncResultSchema>;

/** 单条检索命中。 */
export const KnowledgeSearchHitSchema = z.object({
  collectionId: z.string(),
  collectionName: z.string(),
  /** 相对集合根目录的路径。 */
  relPath: z.string(),
  /** 命中片段的起始行号（1 起）。 */
  startLine: z.number().int().positive(),
  /** 命中片段的结束行号（1 起）。 */
  endLine: z.number().int().positive(),
  /** BM25 得分。 */
  score: z.number(),
  /** 命中词附近的正文摘要。 */
  snippet: z.string(),
});
export type KnowledgeSearchHit = z.infer<typeof KnowledgeSearchHitSchema>;

/** 检索响应。 */
export const KnowledgeSearchResponseSchema = z.object({
  query: z.string(),
  hits: z.array(KnowledgeSearchHitSchema).default([]),
  /** 命中的集合 id 列表。 */
  collectionIds: z.array(z.string()).default([]),
  totalMs: z.number().nonnegative().default(0),
});
export type KnowledgeSearchResponse = z.infer<typeof KnowledgeSearchResponseSchema>;
