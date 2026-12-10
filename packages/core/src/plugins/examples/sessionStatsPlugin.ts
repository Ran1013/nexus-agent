import type { NexusPlugin, PluginSetupApi, ChannelAdapter, EnvironmentFactory } from '../types.js';
import type { ToolDefinition } from '../../tools/types.js';
import type { ExecutionEnvironment } from '../../env/types.js';

/**
 * 内置示例插件：session-stats-plugin
 *
 * 覆盖全部六个扩展点，证明插件体系不是摆设：
 * - registerTool：注册 `session_stats` 工具
 * - registerSlashCommand：注册 `/session-stats` 命令
 * - registerEnvironment：注册 'memory' 扩展环境（v2 预留位）
 * - registerChannel：注册一个回声通道（v2 预留位）
 * - onBeforeStep：统计每一步的工具调用数量
 * - onAfterTurn：轮次结束时输出统计摘要
 */
export interface SessionStats {
  steps: number;
  toolCalls: number;
  turns: number;
}

export function createSessionStatsPlugin(): NexusPlugin & { stats: SessionStats } {
  const stats: SessionStats = { steps: 0, toolCalls: 0, turns: 0 };

  const statsTool: ToolDefinition = {
    name: 'session_stats',
    description: '返回当前会话的步骤数、工具调用次数与轮次数统计。',
    parameters: { type: 'object', properties: {} },
    readOnly: true,
    mutates: false,
    async execute() {
      return {
        content: `steps=${stats.steps} toolCalls=${stats.toolCalls} turns=${stats.turns}`,
      };
    },
  };

  const echoChannel: ChannelAdapter = {
    id: 'session-stats-echo',
    async send(sessionId, text) {
      // v1 的回声通道仅把消息写回会话日志，便于验证通道扩展点可用
      // eslint-disable-next-line no-console
      console.log(`[channel:session-stats-echo] ${sessionId}: ${text}`);
    },
  };

  const memoryEnvironment: EnvironmentFactory = () =>
    ({
      kind: 'memory',
      workspaceRoot: process.cwd(),
      async resolvePath(p: string) {
        return p;
      },
      async readFile() {
        return { content: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false, bytes: 0 };
      },
      async writeFile() {},
      async stat() {
        return null;
      },
      async glob() {
        return [];
      },
      async grep() {
        return [];
      },
      async execCommand() {
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, durationMs: 0 };
      },
    }) as unknown as ExecutionEnvironment;

  return {
    id: 'session-stats-plugin',
    version: '1.0.0',
    stats,
    setup(api: PluginSetupApi): void {
      api.registerTool(statsTool);
      api.registerSlashCommand({
        name: 'session-stats',
        description: '查看当前会话的步骤与工具调用统计',
        async execute() {
          return {
            message: `steps=${stats.steps} toolCalls=${stats.toolCalls} turns=${stats.turns}`,
            handled: true,
          };
        },
      });
      api.registerEnvironment('memory', memoryEnvironment);
      api.registerChannel(echoChannel);
      api.onBeforeStep(() => {
        stats.steps += 1;
      });
      api.onAfterTurn((ctx) => {
        stats.turns += 1;
        const toolCalls = ctx.session.events.filter((e) => e.type === 'tool/call').length;
        stats.toolCalls = toolCalls;
      });
    },
  };
}
