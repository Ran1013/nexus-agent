import type { ToolDefinition, ToolResult } from '../types.js';

export const planSubmitTool: ToolDefinition = {
  name: 'plan_submit',
  description:
    '在 /plan 模式下提交完整的 Markdown 执行计划并请求用户批准。仅当规划探索完成后调用一次。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '方案标题' },
      markdownPlan: { type: 'string', description: '完整的 Markdown 执行计划正文' },
    },
    required: ['title', 'markdownPlan'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const plan = ctx.plan;
    if (!plan) return { content: '当前会话未启用 /plan 模式。', isError: true };
    const title = String(args['title'] ?? '执行计划');
    const markdownPlan = String(args['markdownPlan'] ?? '');
    if (!markdownPlan.trim()) return { content: '缺少参数 markdownPlan。', isError: true };

    const decision = await plan.submitAndWait(ctx.session, { title, markdownPlan }, ctx.signal);
    if (decision.decision === 'approve') {
      return {
        content: '用户已批准你的方案，请立即按方案开始执行（方案要点见上文）。',
        metadata: { approved: true },
      };
    }
    return {
      content: `用户要求修改方案：${decision.feedback ?? '（未提供具体意见）'}\n请修订方案并再次调用 plan_submit。`,
      isError: true,
      metadata: { approved: false },
    };
  },
};
