import type { ToolDefinition, ToolResult } from '../types.js';

export const askUserTool: ToolDefinition = {
  name: 'ask_user',
  description:
    '向用户发起澄清提问（支持单选/多选/自由文本），会挂起当前工具调用直到用户作答。',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '问题内容' },
      options: {
        type: 'array',
        description: '可选选项',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            value: { type: 'string' },
          },
          required: ['label'],
        },
      },
      multiple: { type: 'boolean', description: '是否允许多选' },
    },
    required: ['prompt'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const prompt = String(args['prompt'] ?? '').trim();
    if (!prompt) return { content: '缺少参数 prompt', isError: true };
    const rawOptions = Array.isArray(args['options']) ? (args['options'] as unknown[]) : [];
    const options = rawOptions.map((o) => {
      if (typeof o === 'string') return { label: o, value: o };
      const rec = (o ?? {}) as Record<string, unknown>;
      const label = String(rec['label'] ?? rec['value'] ?? '');
      return { label, value: String(rec['value'] ?? label) };
    });
    const answer = await ctx.questions.request({
      prompt,
      options,
      multiple: args['multiple'] === true,
    });
    const answerText = Array.isArray(answer) ? answer.join(', ') : answer;
    if (!answerText) {
      return { content: '用户未回答该问题（可能已超时或会话被中断）。', isError: true };
    }
    return { content: `用户回答：${answerText}` };
  },
};
