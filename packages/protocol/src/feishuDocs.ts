import { z } from 'zod';

/**
 * V8：飞书云文档互通协议契约。
 *
 * 铁律：
 * - 文档内容拉取后**必须**经 V6 `extractDocument` 魔数校验与解析；
 * - 下载 / 导入体积上限 20 MB，与文档附件上限一致；
 * - 绝不把 App Secret / Token 写进任何返回结构。
 */

/** 飞书云空间文件元信息。 */
export const FeishuDocMetaSchema = z.object({
  /** 文件 token（docx 为 document_id，file 为 file_token）。 */
  token: z.string(),
  /** 文件名。 */
  name: z.string(),
  /** 类型：云文档 / 普通文件。 */
  type: z.enum(['docx', 'file']),
  /** 字节数（未知时为 0）。 */
  size: z.number().int().nonnegative().default(0),
  /** 更新时间（ISO 字符串，未知时为空串）。 */
  updatedAt: z.string().default(''),
  /** 浏览器可访问链接（未知时缺省）。 */
  url: z.string().optional(),
});
export type FeishuDocMeta = z.infer<typeof FeishuDocMetaSchema>;

/** 云空间文件列表响应。 */
export const FeishuDocListResponseSchema = z.object({
  files: z.array(FeishuDocMetaSchema).default([]),
  hasMore: z.boolean().default(false),
  nextPageToken: z.string().optional(),
});
export type FeishuDocListResponse = z.infer<typeof FeishuDocListResponseSchema>;

/** 云文档正文（已解析为纯文本）。 */
export const FeishuDocContentSchema = z.object({
  token: z.string(),
  title: z.string(),
  /** 提取出的纯文本。 */
  text: z.string(),
  /** 文本字符数。 */
  chars: z.number().int().nonnegative().default(0),
});
export type FeishuDocContent = z.infer<typeof FeishuDocContentSchema>;

/** 导入飞书文档为本地附件请求。 */
export const FeishuDocImportRequestSchema = z.object({
  /** 文件 token。 */
  token: z.string().min(1),
  /** 落地时的显示文件名（缺省用云端文件名）。 */
  name: z.string().optional(),
});
export type FeishuDocImportRequest = z.infer<typeof FeishuDocImportRequestSchema>;

/** 导出本地附件为飞书云文档请求。 */
export const FeishuDocExportRequestSchema = z.object({
  /** 本地附件 id。 */
  attachmentId: z.string().min(1),
  /** 云端文档标题（缺省用附件名）。 */
  title: z.string().optional(),
});
export type FeishuDocExportRequest = z.infer<typeof FeishuDocExportRequestSchema>;
