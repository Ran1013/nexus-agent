import type { ToolDefinition, ToolResult } from '../types.js';

export const goalManageTool: ToolDefinition = {
  name: 'goal_manage',
  description:
    '读取或更新当前会话的 Goal 状态（complete / blocked，带 revision CAS 校验）。达到目标请调用 action=complete。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['read', 'complete', 'blocked'] },
      summary: { type: 'string', description: '完成或阻塞的说明' },
      revision: { type: 'number', description: '可选的 CAS 版本号校验' },
    },
    required: ['action'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const driver = ctx.goal;
    if (!driver) return { content: 'Goal 驱动未启用。', isError: true };
    const action = String(args['action'] ?? 'read');
    const state = driver.state(ctx.session);
    if (action === 'read') {
      return {
        content: `phase=${state.phase} goal=${state.goal} rounds=${state.roundsStarted}/${state.maxRounds} revision=${state.revision}`,
      };
    }
    const result = await driver.complete(
      ctx.session,
      action === 'blocked' ? 'blocked' : 'complete',
      String(args['summary'] ?? ''),
      args['revision'] !== undefined ? Number(args['revision']) : undefined,
    );
    if (!result.ok) {
      return { content: `更新失败：${result.reason ?? '未知原因'}`, isError: true };
    }
    return {
      content: `Goal 已更新为 ${result.state.phase}。`,
      metadata: { phase: result.state.phase, revision: result.state.revision },
    };
  },
};
