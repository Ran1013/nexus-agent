import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import type { NexusClient } from './client.js';

/**
 * V6：本地文件（文档）上传辅助。
 *
 * 与图片上传共用同一套「累加 → 上传 → 提交 attachmentIds」链路，
 * 但走的是文档分支：本地先校验存在性与大小（<= 20 MB），再交给服务端做魔数校验。
 */

/** 单个文档最大字节数（20 MB，与服务端一致）。 */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

/** 单条消息最多携带的附件数量（与服务端限制一致）。 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

/** 扩展名 → 文档 MIME（仅作候选类型，最终以服务端魔数校验为准）。 */
const DOCUMENT_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
};

/** 按扩展名猜测文档 MIME；未知扩展名按纯文本处理。 */
export function guessDocumentMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return DOCUMENT_MIME_BY_EXT[ext] ?? 'text/plain';
}

/**
 * 上传本地文档，返回附件 id 列表。
 *
 * 本地预校验（红线）：文件必须存在，且大小不超过 20 MB。
 */
export async function uploadLocalFiles(
  client: NexusClient,
  filePaths: string[] | string,
): Promise<string[]> {
  const paths = Array.isArray(filePaths) ? filePaths : [filePaths];
  if (paths.length === 0) return [];
  const ids: string[] = [];
  for (const filePath of paths) {
    const resolved = path.resolve(filePath);
    let size: number;
    try {
      const info = await stat(resolved);
      if (!info.isFile()) {
        throw new Error(`不是文件：${resolved}`);
      }
      size = info.size;
    } catch {
      throw new Error(`文件不存在或不可读：${resolved}`);
    }
    if (size > MAX_DOCUMENT_BYTES) {
      throw new Error(
        `文档超过单文件上限 ${Math.floor(MAX_DOCUMENT_BYTES / 1024 / 1024)} MB：${resolved}`,
      );
    }
    const buffer = await readFile(resolved);
    const ref = await client.uploadAttachment({
      name: path.basename(resolved),
      mime: guessDocumentMime(resolved),
      base64: buffer.toString('base64'),
    });
    ids.push(ref.id);
  }
  return ids;
}
