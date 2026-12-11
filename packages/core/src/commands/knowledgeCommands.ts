import type { KnowledgeCollection, KnowledgeSearchResponse, KnowledgeSyncResult } from '@nexus/protocol';
import type { SlashCommandRegistry } from './types.js';

/**
 * V7：知识库斜杠命令。
 *
 * - `/kb`：列出全部集合
 * - `/kb search <query>`：检索
 * - `/kb sync [id]`：增量同步（缺省同步全部集合）
 */
export function registerKnowledgeCommand(
  registry: SlashCommandRegistry,
  handlers: {
    list: () => Promise<KnowledgeCollection[]>;
    search: (query: string, collectionId?: string) => Promise<KnowledgeSearchResponse>;
    sync: (id?: string) => Promise<KnowledgeSyncResult[]>;
  },
): void {
  registry.register({
    name: 'kb',
    description: '离线知识库管理（列表 / 检索 / 同步）',
    usage: '/kb [search <query> | sync [id]]',
    async execute({ args }) {
      const trimmed = args.trim();
      if (trimmed.length === 0) {
        const collections = await handlers.list();
        if (collections.length === 0) {
          return {
            message: '当前还没有任何知识库集合。用法：/kb add <名称> <路径>',
            handled: true,
          };
        }
        const lines = collections.map(
          (collection) =>
            `- [${collection.id}] ${collection.name} | ${collection.rootPath} | 文件 ${collection.fileCount} | 切片 ${collection.chunkCount} | 最近同步 ${collection.lastSyncedAt ?? '从未'}`,
        );
        return { message: `知识库集合（${collections.length} 个）：\n${lines.join('\n')}`, handled: true };
      }

      const [head, ...rest] = trimmed.split(/\s+/);
      if (head === 'search') {
        const query = rest.join(' ').trim();
        if (!query) {
          return { message: '用法：/kb search <关键词>', handled: true };
        }
        const collectionId = rest.length > 1 ? rest[rest.length - 1] : undefined;
        const result = await handlers.search(query, collectionId);
        if (result.hits.length === 0) {
          return { message: `知识库中未检索到与「${query}」相关的内容。`, handled: true };
        }
        const lines = result.hits.map(
          (hit, index) =>
            `${index + 1}. [${hit.collectionName}] ${hit.relPath}（第 ${hit.startLine}-${hit.endLine} 行，得分 ${hit.score}）\n${hit.snippet}`,
        );
        return {
          message: `检索「${query}」命中 ${result.hits.length} 个片段：\n${lines.join('\n\n')}`,
          handled: true,
        };
      }

      if (head === 'sync') {
        const id = rest[0];
        const results = await handlers.sync(id);
        const lines = results.map(
          (result) =>
            `- ${result.collectionId}：新增 ${result.added} / 变更 ${result.updated} / 删除 ${result.removed} / 未变 ${result.unchanged} / 跳过 ${result.skipped}`,
        );
        return { message: `知识库同步完成：\n${lines.join('\n')}`, handled: true };
      }

      return { message: '用法：/kb [search <关键词> | sync [集合 id]]', handled: true };
    },
  });
}
