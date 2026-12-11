import { z } from 'zod';

/**
 * V3 多模态附件协议。
 *
 * 附件只以**轻量元数据**形式进入会话日志（log.jsonl），
 * 图片二进制保存在 `<stateRoot>/attachments/<YYYY-MM>/` 仓库中，
 * 送入模型前由内核按需水合为 Base64 内容块。
 */

/** 允许的图片 MIME 类型（image/jpg 归一为 image/jpeg）。 */
export const ImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type ImageMime = z.infer<typeof ImageMimeSchema>;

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

/** 附件元数据引用（落盘于会话日志与消息视图）。 */
export const AttachmentRefSchema = z.object({
  id: z.string(),
  name: z.string().default(''),
  mime: ImageMimeSchema,
  size: z.number().int().nonnegative().default(0),
  sha256: z.string().default(''),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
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
/** 单条消息最多携带的附件数量。 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
