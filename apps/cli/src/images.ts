import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { NexusClient } from './client.js';

/** 单条消息最多携带的图片数量（与服务端限制一致）。 */
export const MAX_IMAGES_PER_MESSAGE = 4;

/** 按扩展名猜测图片 MIME。 */
export function guessImageMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    default:
      return 'application/octet-stream';
  }
}

/**
 * 上传本地图片，返回附件 id 列表。
 * 超过 4 张直接报错（与服务端限制一致）。
 *
 * 防御（P0-3）：调用方若误传单个字符串（例如 commander 未启用累加器时），
 * 必须归一为单元素数组，绝不能把路径字符串的字符长度当成图片张数。
 */
export async function uploadLocalImages(
  client: NexusClient,
  filePaths: string[] | string,
): Promise<string[]> {
  const paths = Array.isArray(filePaths) ? filePaths : [filePaths];
  if (paths.length === 0) return [];
  if (paths.length > MAX_IMAGES_PER_MESSAGE) {
    throw new Error(
      `单条消息最多携带 ${MAX_IMAGES_PER_MESSAGE} 张图片（当前 ${paths.length} 张）`,
    );
  }
  const ids: string[] = [];
  for (const filePath of paths) {
    const resolved = path.resolve(filePath);
    const buffer = await readFile(resolved);
    const ref = await client.uploadAttachment({
      name: path.basename(resolved),
      mime: guessImageMime(resolved),
      base64: buffer.toString('base64'),
    });
    ids.push(ref.id);
  }
  return ids;
}
