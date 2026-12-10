import path from 'node:path';
import type { ToolDefinition, ToolResult } from '../types.js';

export const skillReadTool: ToolDefinition = {
  name: 'skill_read',
  description:
    '按技能名读取某个已发现 SKILL.md 的完整指令正文与同目录附属资源清单。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名（来自系统提示词中的技能清单）' },
    },
    required: ['name'],
  },
  readOnly: true,
  mutates: false,
  async execute(args, ctx): Promise<ToolResult> {
    const loader = ctx.skills;
    if (!loader) return { content: '技能加载器不可用。', isError: true };
    const name = String(args['name'] ?? '').trim();
    if (!name) return { content: '缺少参数 name。', isError: true };
    const found = await loader.readBody(name);
    if (!found) return { content: `未找到技能：${name}`, isError: true };
    const resources = found.resources.length > 0 ? found.resources.join(', ') : '（无）';
    return {
      content: `${found.content}\n\n---\n附属资源：${resources}`,
      metadata: { name },
    };
  },
};

export function skillResourcePath(skillPath: string, resource: string): string {
  return path.join(path.dirname(skillPath), resource);
}
