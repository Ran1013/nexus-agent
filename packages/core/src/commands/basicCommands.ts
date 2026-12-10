import type { PermissionPreset } from '@nexus/protocol';
import type { SlashCommandRegistry } from './types.js';

const PRESETS: PermissionPreset[] = ['read-only', 'workspace-write', 'danger-full-access'];

export function registerBasicCommands(registry: SlashCommandRegistry): void {
  registry.register({
    name: 'new',
    description: '新建会话（可继续使用当前绑定目录）',
    usage: '/new [名称]',
    async execute({ session, host, args }) {
      const next = await host.createSession({
        mode: session.mode,
        workspacePath: session.workspaceRoot,
        title: args || undefined,
      });
      return { message: `已创建新会话：${next.id}`, handled: true };
    },
  });

  registry.register({
    name: 'model',
    description: '查看或切换当前模型',
    usage: '/model [provider/model]',
    async execute({ session, host, args }) {
      if (!args) {
        return {
          message: `当前模型：${session.providerId ?? '未设置'}/${session.modelId ?? '未设置'}`,
          handled: true,
        };
      }
      // 按第一个 `/` 切分，兼容 `openrouter/anthropic/claude-sonnet-4` 这类多斜杠模型 ID
      const idx = args.indexOf('/');
      const providerId = idx > 0 ? args.slice(0, idx) : '';
      const modelId = idx > 0 ? args.slice(idx + 1) : '';
      if (!providerId || !modelId) {
        return { message: '用法：/model <providerId>/<modelId>', handled: true };
      }
      await host.setModel(session, providerId, modelId);
      return { message: `已切换模型：${providerId}/${modelId}`, handled: true };
    },
  });

  registry.register({
    name: 'permissions',
    description: '查看或切换权限预设',
    usage: `/permissions <${PRESETS.join('|')}>`,
    async execute({ session, host, args }) {
      if (!args) {
        return { message: `当前权限预设：${session.permissionPreset}`, handled: true };
      }
      const preset = args as PermissionPreset;
      if (!PRESETS.includes(preset)) {
        return { message: `未知权限预设：${args}`, handled: true };
      }
      await host.setPermissionPreset(session, preset);
      return { message: `权限预设已切换为 ${preset}`, handled: true };
    },
  });

  registry.register({
    name: 'stop',
    description: '中止当前活跃轮次',
    async execute({ session, host }) {
      const stopped = await host.stopSession(session.id);
      return {
        message: stopped ? '已请求中止当前轮次。' : '当前没有正在运行的轮次。',
        handled: true,
      };
    },
  });

  registry.register({
    name: 'compact',
    description: '把历史对话压缩为结构化摘要',
    async execute({ session, host }) {
      const summary = await host.compact(session);
      return { message: `对话已压缩：\n${summary.slice(0, 2000)}`, handled: true };
    },
  });
}
