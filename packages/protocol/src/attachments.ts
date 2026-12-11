import { z } from 'zod';

/**
 * V3 多模态附件协议 + V6 多格式文档附件协议。
 *
 * 附件只以**轻量元数据**形式进入会话日志（log.jsonl），
 * 图片二进制保存在 `<stateRoot>/attachments/<YYYY-MM>/` 仓库中，
 * 文档原件与提取出的纯文本同样落盘（`<id>.<ext>` 与 `<id>.txt`，权限 0600），
 * 送入模型前由内核按需水合（图片转 Base64，文档转分级文本注入）。
 */

/** 允许的图片 MIME 类型（image/jpg 归一为 image/jpeg）。 */
export const ImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type ImageMime = z.infer<typeof ImageMimeSchema>;

/**
 * V6：允许的文档 MIME 类型。
 *
 * 覆盖 PDF / DOCX / XLSX / CSV / Markdown / TXT / JSON 七类纯 TS 可解析格式；
 * 老旧二进制 Office 格式（.doc / .xls / .ppt）与音视频一律不在支持范围内。
 */
export const DocumentMimeSchema = z.enum([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'text/markdown',
  'text/plain',
  'application/json',
]);
export type DocumentMime = z.infer<typeof DocumentMimeSchema>;

/** 附件类别：图片（V3）或文档（V6）。 */
export const AttachmentKindSchema = z.enum(['image', 'document']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

/** 图片与文档的统一 MIME 枚举。 */
export const AttachmentMimeSchema = z.union([ImageMimeSchema, DocumentMimeSchema]);
export type AttachmentMime = z.infer<typeof AttachmentMimeSchema>;

/** 归一化前端传来的 MIME（image/jpg -> image/jpeg）。 */
export function normalizeImageMime(mime: string | undefined | null): ImageMime | null {
  if (!mime) return null;
  const lower = mime.trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  if (lower === 'image/png') return 'image/png';
  if (lower === 'image/webp') return 'image/webp';
  if (lower === 'image/gif') return 'image/gif';
  return null;
}

/** 判断某个 MIME 是否属于受支持的文档类型。 */
export function isDocumentMime(mime: string | undefined | null): mime is DocumentMime {
  if (!mime) return false;
  const lower = mime.trim().toLowerCase();
  return (DocumentMimeSchema.options as readonly string[]).includes(lower);
}

/**
 * 扩展名 → 文档 MIME 的映射（仅用于区分纯文本子类型与 docx / xlsx）。
 */
const EXTENSION_TO_DOCUMENT_MIME: Record<string, DocumentMime> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
};

/**
 * V6：按扩展名推断文档 MIME；无法识别时返回 null（由调用方按魔数兜底）。
 *
 * 注意：扩展名只用于**区分候选类型**，最终是否接受一律以魔数与内容结构为准。
 */
export function documentMimeFromExtension(filename?: string | null): DocumentMime | null {
  const lowerName = (filename ?? '').trim().toLowerCase();
  const dot = lowerName.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lowerName.slice(dot);
    return EXTENSION_TO_DOCUMENT_MIME[ext] ?? null;
  }
  return null;
}

/**
 * V6：推断文档 MIME。
 *
 * 优先级：显式声明且受支持 > 文件扩展名 > `text/plain` 兜底。
 *
 * 注意：这只是**候选类型**，真正的落盘与解析仍以魔数校验与 ZIP 内部结构为准，
 * 扩展名绝不作为「内容可信」的依据。
 */
export function inferDocumentMime(
  filename?: string | null,
  declaredMime?: string | null,
): DocumentMime {
  if (declaredMime && isDocumentMime(declaredMime)) {
    return declaredMime.trim().toLowerCase() as DocumentMime;
  }
  return documentMimeFromExtension(filename) ?? 'text/plain';
}

/** 附件元数据引用（落盘于会话日志与消息视图）。 */
export const AttachmentRefSchema = z.object({
  id: z.string(),
  name: z.string().default(''),
  /**
   * V6：附件类别。历史 V3 记录没有这个字段，
   * `.default('image')` 保证旧 log.jsonl 100% 无缝兼容。
   */
  kind: AttachmentKindSchema.default('image'),
  mime: AttachmentMimeSchema,
  size: z.number().int().nonnegative().default(0),
  sha256: z.string().default(''),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** V6：PDF 估算页数。 */
  pageCount: z.number().int().positive().optional(),
  /** V6：XLSX 工作表数量。 */
  sheetCount: z.number().int().positive().optional(),
  /** V6：提取出的纯文本字符数。 */
  textChars: z.number().int().nonnegative().optional(),
  /** V6：提取文本相对 `<stateRoot>/attachments` 的落盘路径。 */
  extractedTextRelPath: z.string().optional(),
  /** V6：提取告警（例如纯扫描件 PDF 无可提取文本）。 */
  extractionWarning: z.string().optional(),
  createdAt: z.string().default(''),
  /** 相对 `<stateRoot>/attachments` 的落盘路径（仅供内核定位，不对外暴露绝对路径）。 */
  relPath: z.string().default(''),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** 消息来源通道（用于 Web / CLI 侧标注来源）。 */
export const MessageOriginSchema = z.object({
  /** 通道 id，如 `feishu`。 */
  channel: z.string(),
  chatId: z.string().optional(),
  senderId: z.string().optional(),
  messageId: z.string().optional(),
});
export type MessageOrigin = z.infer<typeof MessageOriginSchema>;

/** 单张图片最大字节数（10 MB）。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** V6：单个文档最大字节数（20 MB）。 */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
/** V6：可整段注入模型上下文的文档字符上限（超过则只给预览 + 工具引导）。 */
export const DOCUMENT_INLINE_CHAR_LIMIT = 12_000;
/** V6：长文档注入上下文时给出的预览字符数。 */
export const DOCUMENT_PREVIEW_CHARS = 2_000;
/** 单条消息最多携带的附件数量。 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
