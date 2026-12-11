import type { SlashCommandRegistry } from './types.js';

/**
 * V7：会话分支与导出斜杠命令。
 *
 * - `/fork [消息序号]`：按消息序号分叉当前会话（缺省 = 最新消息）。
 * - `/export`：把当前会话导出为脱敏 Markdown 复盘报告。
 */
export function registerSessionCommands(registry: SlashCommandRegistry): void {
  registry.register({
    name: 'fork',
    description: '从当前会话分叉出新的分支会话',
    usage: '/fork [消息序号]',
    async execute({ session, host, args }) {
      const trimmed = args.trim();
      let atMessageIndex: number | undefined;
      if (trimmed.length > 0) {
        const parsed = Number(trimmed);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return { message: '用法：/fork [消息序号]（非负整数）', handled: true };
        }
        atMessageIndex = parsed;
      }
      const forked = await host.forkSession(session.id, {
        ...(atMessageIndex !== undefined ? { atMessageIndex } : {}),
      });
      return {
        message: `已创建分支会话：${forked.id}（来源 ${session.id}）`,
        handled: true,
      };
    },
  });

  registry.register({
    name: 'export',
    description: '导出当前会话为脱敏 Markdown 复盘报告',
    usage: '/export',
    async execute({ session, host }) {
      const markdown = await host.exportSessionMarkdown(session.id);
      return { message: markdown, handled: true };
    },
  });
}
