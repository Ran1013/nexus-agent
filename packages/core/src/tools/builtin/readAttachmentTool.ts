import type { ToolDefinition, ToolResult } from '../types.js';

/**
 * V6：内置只读工具 `read_attachment`。
 *
 * 用于按需翻页 / 检索文档附件的提取文本：
 * - `offset` + `limit`：按字符分页读取（默认 limit = 8000）；
 * - `query`：大小写不敏感的关键词检索（返回命中行号与片段）。
 *
 * 只读工具：`/plan` 模式、`read-only` 权限预设下都可直接使用。
 */
export const readAttachmentTool: ToolDefinition = {
  name: 'read_attachment',
  description:
    '读取文档附件的提取文本（PDF / DOCX / XLSX / CSV / Markdown / TXT / JSON）。' +
    '可按 offset + limit 分页翻阅，或用 query 做大小写不敏感的关键词检索。',
  parameters: {
    type: 'object',
    properties: {
      attachmentId: { type: 'string', description: '附件 id（形如 att_202601_0123456789ab）' },
      offset: { type: 'number', description: '分页起始字符偏移（默认 0）' },
      limit: { type: 'number', description: '分页窗口大小（默认 8000，最大 20000）' },
      query: { type: 'string', description: '关键词检索（大小写不敏感），命中时返回行号与片段' },
    },
    required: ['attachmentId'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const store = ctx.attachmentStore;
    if (!store) {
      return { content: '附件仓库不可用。', isError: true };
    }
    const attachmentId = String(args['attachmentId'] ?? '').trim();
    if (!attachmentId) {
      return { content: '缺少参数 attachmentId。', isError: true };
    }
    const rawQuery = args['query'];
    const query = typeof rawQuery === 'string' && rawQuery.trim() ? rawQuery.trim() : undefined;
    const offset = toNumber(args['offset']);
    const limit = toNumber(args['limit']);

    try {
      const result = await store.readExtractedText(attachmentId, {
        offset,
        limit,
        ...(query ? { query } : {}),
      });
      if (query) {
        const hits = result.matches?.length ?? 0;
        const header = `[附件 ${attachmentId}] 关键词「${query}」命中 ${hits} 行（共 ${result.totalChars} 字符）`;
        const body = result.content ? `\n${result.content}` : '\n（无命中行）';
        return {
          content: `${header}${body}`,
          metadata: {
            attachmentId,
            query,
            matches: hits,
            totalChars: result.totalChars,
          },
        };
      }
      const progress = result.hasMore
        ? `\n[还有后续内容：nextOffset=${result.nextOffset}，可继续用 offset=${result.nextOffset} 翻页]`
        : '\n[已到文末]';
      return {
        content: `[附件 ${attachmentId}] 片段 ${result.offset}-${result.offset + result.content.length} / 共 ${result.totalChars} 字符\n${result.content}${progress}`,
        metadata: {
          attachmentId,
          offset: result.offset,
          totalChars: result.totalChars,
          hasMore: result.hasMore,
          nextOffset: result.nextOffset,
        },
      };
    } catch (err) {
      return { content: `读取附件失败：${(err as Error).message}`, isError: true };
    }
  },
};

/** 把工具参数里的数字安全地转成 number（非法值返回 undefined）。 */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
