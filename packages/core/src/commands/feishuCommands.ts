import type { SlashCommandRegistry } from './types.js';

/**
 * V8：飞书云文档斜杠命令。
 *
 * - `/feishu`：列出云空间文件
 * - `/feishu read <token>`：读取云文档正文
 * - `/feishu import <token>`：导入为本地附件
 * - `/feishu export <attachmentId>`：把本地附件导出为飞书云文档
 */
export function registerFeishuDocCommand(
  registry: SlashCommandRegistry,
  handlers: {
    list: () => Promise<{ files: { token: string; name: string; type: string; size: number; updatedAt: string }[]; hasMore: boolean }>;
    read: (token: string) => Promise<{ title: string; text: string; chars: number }>;
    import: (token: string) => Promise<{ id: string; name: string; textChars?: number }>;
    export: (attachmentId: string, title?: string) => Promise<{ documentId: string; url?: string }>;
  },
): void {
  registry.register({
    name: 'feishu',
    description: '飞书云文档互通（列表 / 读取 / 导入 / 导出）',
    usage: '/feishu [read <token> | import <token> | export <attachmentId>]',
    async execute({ args }) {
      const trimmed = args.trim();
      if (trimmed.length === 0) {
        const listed = await handlers.list();
        if (listed.files.length === 0) {
          return {
            message: '飞书云空间里没有可访问的文件（请先在通道设置里配置 appId / appSecret）。',
            handled: true,
          };
        }
        const lines = listed.files.map(
          (file) =>
            `- ${file.name} | token=${file.token} | 类型=${file.type} | 大小=${file.size} 字节`,
        );
        return {
          message: `飞书云空间文件（${listed.files.length} 个）：\n${lines.join('\n')}`,
          handled: true,
        };
      }

      const [head, ...rest] = trimmed.split(/\s+/);
      if (head === 'read') {
        const token = rest[0] ?? '';
        if (!token) return { message: '用法：/feishu read <token>', handled: true };
        const content = await handlers.read(token);
        const preview = content.text.length > 2000 ? `${content.text.slice(0, 2000)}\n…（已截断）` : content.text;
        return { message: `【${content.title}】（${content.chars} 字符）\n${preview}`, handled: true };
      }
      if (head === 'import') {
        const token = rest[0] ?? '';
        if (!token) return { message: '用法：/feishu import <token>', handled: true };
        const ref = await handlers.import(token);
        return {
          message: `已导入为本地附件：${ref.name}（${ref.textChars ?? 0} 字符，附件 id=${ref.id}）`,
          handled: true,
        };
      }
      if (head === 'export') {
        const attachmentId = rest[0] ?? '';
        if (!attachmentId) return { message: '用法：/feishu export <attachmentId>', handled: true };
        const result = await handlers.export(attachmentId);
        return {
          message: `已导出为飞书云文档：${result.documentId}${result.url ? `（${result.url}）` : ''}`,
          handled: true,
        };
      }

      return { message: '用法：/feishu [read <token> | import <token> | export <attachmentId>]', handled: true };
    },
  });
}
