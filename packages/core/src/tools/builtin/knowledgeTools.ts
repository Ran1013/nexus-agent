import type { ToolDefinition, ToolResult } from '../types.js';

/**
 * V7：知识库内置工具。
 *
 * - `kb_list`：列出全部知识库集合及文件 / 切片统计（只读，无需审批）。
 * - `kb_search`：BM25 检索（只读，无需审批），返回集合名、相对路径、行号范围、得分与正文片段。
 */

/** 列出全部知识库集合。 */
export const kbListTool: ToolDefinition = {
  name: 'kb_list',
  description:
    '列出本机全部离线知识库集合（名称、路径、文件数、切片数、最近同步时间与告警）。' +
    '检索前先用它确认集合 id。',
  parameters: {
    type: 'object',
    properties: {},
  },
  readOnly: true,
  mutates: false,
  async execute(_args, ctx): Promise<ToolResult> {
    const store = ctx.knowledgeStore;
    if (!store) {
      return { content: '知识库不可用（尚未初始化知识库目录）。', isError: true };
    }
    const collections = await store.list();
    if (collections.length === 0) {
      return {
        content: '当前还没有任何知识库集合。可提示用户用 /kb add <名称> <路径> 新建。',
        metadata: { count: 0 },
      };
    }
    const lines = collections.map((collection) => {
      const parts = [
        `- [${collection.id}] ${collection.name}`,
        `路径: ${collection.rootPath}`,
        `文件: ${collection.fileCount}`,
        `切片: ${collection.chunkCount}`,
        `最近同步: ${collection.lastSyncedAt ?? '从未同步'}`,
      ];
      if (collection.warnings.length > 0) {
        parts.push(`告警: ${collection.warnings.join('；')}`);
      }
      return parts.join(' | ');
    });
    return {
      content: `知识库集合（${collections.length} 个）：\n${lines.join('\n')}`,
      metadata: { count: collections.length },
    };
  },
};

/** BM25 检索知识库。 */
export const kbSearchTool: ToolDefinition = {
  name: 'kb_search',
  description:
    '在离线知识库中做 BM25 全文检索（支持中英文）。' +
    '返回命中片段的集合名、相对路径、行号范围、得分与正文摘要。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索关键词或问题' },
      collectionId: { type: 'string', description: '限定检索的集合 id（缺省检索全部集合）' },
      topK: { type: 'number', description: '返回片段数（1..20，默认 8）' },
    },
    required: ['query'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const store = ctx.knowledgeStore;
    if (!store) {
      return { content: '知识库不可用（尚未初始化知识库目录）。', isError: true };
    }
    const query = String(args['query'] ?? '').trim();
    if (!query) {
      return { content: '缺少参数 query。', isError: true };
    }
    const collectionId = args['collectionId'];
    const topK = args['topK'];
    const result = await store.search(query, {
      ...(typeof collectionId === 'string' && collectionId.trim()
        ? { collectionIds: [collectionId.trim()] }
        : {}),
      ...(typeof topK === 'number' && Number.isFinite(topK) ? { topK } : {}),
    });
    if (result.hits.length === 0) {
      return {
        content: `知识库中未检索到与「${query}」相关的内容。`,
        metadata: { hits: 0, query },
      };
    }
    const lines = result.hits.map(
      (hit, index) =>
        `${index + 1}. [${hit.collectionName}] ${hit.relPath}（第 ${hit.startLine}-${hit.endLine} 行，得分 ${hit.score}）\n${hit.snippet}`,
    );
    return {
      content: `检索「${query}」命中 ${result.hits.length} 个片段：\n${lines.join('\n\n')}`,
      metadata: { hits: result.hits.length, query },
    };
  },
};
