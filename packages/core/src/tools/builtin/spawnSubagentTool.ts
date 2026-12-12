import type { ToolDefinition, ToolResult } from '../types.js';
import type { SubagentTask } from '../../subagent/SubagentManager.js';

/**
 * `spawn_subagent`：派发一个或多个并行子 Agent。
 *
 * V9：新增 `background` 参数：
 * - `false`（默认）：保持 V1–V8 的同步语义，等待全部子任务结束；
 * - `true`：立即返回已派发的子任务 id，子任务在后台并发推进。
 */
export const spawnSubagentTool: ToolDefinition = {
  name: 'spawn_subagent',
  description:
    '启动一个或多个并行子 Agent 执行独立子任务并收集结构化结论。子 Agent 拥有独立上下文，审批策略固定为 never。' +
    'background=true 时立即返回子任务 id 并在后台推进，可用 subagent_status 查询进度、subagent_cancel 取消。',
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        description: '子任务列表（单次最多 4 个）',
        items: {
          type: 'object',
          properties: {
            role: { type: 'string', description: '子 Agent 职责，如「前端调研」「测试编写」' },
            prompt: { type: 'string', description: '交给子 Agent 的完整任务描述' },
            mode: {
              type: 'string',
              enum: ['read-only', 'inherit', 'worktree'],
              description: 'read-only 只读；inherit 继承父工作区；worktree 使用 Git worktree 隔离修改',
            },
            model: { type: 'string', description: '可选的模型覆盖' },
          },
          required: ['role', 'prompt'],
        },
      },
      background: {
        type: 'boolean',
        description: '是否后台非阻塞派发（默认 false，保持同步等待语义）',
      },
    },
    required: ['tasks'],
  },
  readOnly: false,
  mutates: true,
  async execute(args, ctx): Promise<ToolResult> {
    const manager = ctx.subagents;
    if (!manager) return { content: '子 Agent 管理器不可用。', isError: true };
    const raw = Array.isArray(args['tasks']) ? (args['tasks'] as unknown[]) : [];
    const tasks: SubagentTask[] = raw
      .map((t) => {
        const rec = (t ?? {}) as Record<string, unknown>;
        const role = String(rec['role'] ?? '').trim();
        const prompt = String(rec['prompt'] ?? '').trim();
        if (!role || !prompt) return null;
        const task: SubagentTask = {
          role,
          prompt,
          mode: (rec['mode'] as SubagentTask['mode']) ?? 'read-only',
        };
        if (rec['model']) task.model = String(rec['model']);
        return task;
      })
      .filter((t): t is SubagentTask => t !== null);

    if (tasks.length === 0) return { content: '缺少有效的 tasks 参数。', isError: true };

    const background = args['background'] === true;
    if (background) {
      const dispatches = await manager.spawnBackground(ctx.session, tasks, ctx.depth);
      const text = dispatches
        .map(
          (d) =>
            `### ${d.role}（${d.status}，后台运行）\n子任务 id：${d.subSessionId}\n` +
            '可用 subagent_status 查询进度，subagent_cancel 取消该任务。',
        )
        .join('\n\n');
      return {
        content: `已后台派发 ${dispatches.length} 个子任务：\n\n${text}`,
        metadata: {
          count: dispatches.length,
          background: true,
          subSessionIds: dispatches.map((d) => d.subSessionId),
        },
      };
    }

    const results = await manager.spawn(ctx.session, tasks, ctx.depth);
    const text = results
      .map(
        (r) =>
          `### ${r.role}（${r.status}）\n${r.summary}${
            r.worktreePath ? `\n[worktree] ${r.worktreePath}` : ''
          }${r.diffStat ? `\n[变更统计]\n${r.diffStat}` : ''}`,
      )
      .join('\n\n');
    return {
      content: text,
      metadata: {
        count: results.length,
        failed: results.filter((r) => r.status !== 'completed').length,
      },
    };
  },
};
