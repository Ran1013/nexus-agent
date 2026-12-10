import type { LlmProvider } from '../llm/types.js';
import { deriveModelMessages } from '../session/SessionProjector.js';
import type { Session } from '../host/Session.js';

const COMPACT_PROMPT = [
  '请把下面的对话历史压缩为一份结构化摘要，供后续继续对话使用。',
  '必须保留：用户的目标与明确要求、已确认的事实与结论、涉及的文件路径与关键代码片段、尚未完成的事项、下一步行动。',
  '不要保留寒暄与重复内容，不要编造未出现的信息。直接输出摘要正文，不要加额外说明。',
].join('\n');

/**
 * 上下文压缩：调用当前模型把历史对话压缩为结构化摘要，并写入 context/compacted 事件。
 * 投影器在压缩点之后重建上下文，历史不会被真正删除（仍在日志中可追溯）。
 */
export async function compactSession(
  session: Session,
  provider: LlmProvider,
  model: string,
  maxTokens = 1200,
): Promise<string> {
  const messages = deriveModelMessages(session.events);
  const transcript = messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      const toolCalls = m.toolCalls?.map((c) => `[tool_call ${c.name} ${JSON.stringify(c.args)}]`).join(' ');
      return `${m.role.toUpperCase()}: ${m.content}${toolCalls ? `\n${toolCalls}` : ''}`;
    })
    .join('\n\n');

  if (!transcript.trim()) return '当前没有可压缩的历史对话。';

  let summary = '';
  const controller = new AbortController();
  const stream = provider.streamChat(
    {
      model,
      messages: [
        { role: 'system', content: COMPACT_PROMPT },
        { role: 'user', content: transcript },
      ],
      maxTokens,
    },
    controller.signal,
  );
  for await (const chunk of stream) {
    if (chunk.type === 'text') summary += chunk.text;
  }
  summary = summary.trim();
  if (!summary) return '压缩失败：模型未返回摘要。';

  const replaced = messages.filter((m) => m.role !== 'system').length;
  await session.append({ type: 'context/compacted', summary, replacedMessages: replaced });
  return summary;
}
