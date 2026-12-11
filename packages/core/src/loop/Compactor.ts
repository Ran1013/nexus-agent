import type { LlmProvider } from '../llm/types.js';
import type { LlmCallUsage } from '../llm/types.js';
import type { ModelRouter } from '../llm/ModelRouter.js';
import { deriveModelMessages } from '../session/SessionProjector.js';
import type { Session } from '../host/Session.js';

const COMPACT_PROMPT = [
  '请把下面的对话历史压缩为一份结构化摘要，供后续继续对话使用。',
  '必须保留：用户的目标与明确要求、已确认的事实与结论、涉及的文件路径与关键代码片段、尚未完成的事项、下一步行动。',
  '不要保留寒暄与重复内容，不要编造未出现的信息。直接输出摘要正文，不要加额外说明。',
].join('\n');

/** 上下文压缩的路由与记账参数（V5）。 */
export interface CompactOptions {
  maxTokens?: number;
  /** V5：模型路由器（压缩统一走 fast 槽位）。 */
  router?: ModelRouter;
  /** V5：会话主模型（primary 兜底来源）。 */
  sessionPrimary?: { providerId: string | null; modelId: string | null };
  /** V5：用量回调。 */
  onUsage?: (usage: LlmCallUsage) => void;
}

/**
 * 上下文压缩：调用当前模型把历史对话压缩为结构化摘要，并写入 context/compacted 事件。
 * 投影器在压缩点之后重建上下文，历史不会被真正删除（仍在日志中可追溯）。
 */
export async function compactSession(
  session: Session,
  provider: LlmProvider,
  model: string,
  options: CompactOptions = {},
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

  const request = {
    messages: [
      { role: 'system' as const, content: COMPACT_PROMPT },
      { role: 'user' as const, content: transcript },
    ],
    maxTokens: options.maxTokens ?? 1200,
  };

  let summary = '';
  const controller = new AbortController();
  let usage: LlmCallUsage = {};

  if (options.router) {
    // V5：压缩走 fast 槽位（便宜快速模型），并支持 429/5xx 故障自动回退。
    const stream = options.router.streamWithFallback({
      role: 'fast',
      sessionPrimary: options.sessionPrimary ?? null,
      request,
      signal: controller.signal,
      onTarget: (info) => {
        usage.providerId = info.providerId;
        usage.modelId = info.modelId;
        usage.role = info.role;
        usage.fallbackFrom = info.fallbackFrom;
      },
    });
    for await (const chunk of stream) {
      if (chunk.type === 'text') summary += chunk.text;
      if (chunk.type === 'usage') {
        // V5：多段 usage 按字段做非 undefined 合并，避免后一段把输入 / 缓存 Token 冲掉。
        usage.inputTokens = chunk.usage.inputTokens ?? usage.inputTokens;
        usage.outputTokens = chunk.usage.outputTokens ?? usage.outputTokens;
        usage.totalTokens = chunk.usage.totalTokens ?? usage.totalTokens;
        usage.cacheReadTokens = chunk.usage.cacheReadTokens ?? usage.cacheReadTokens;
        usage.cacheWriteTokens = chunk.usage.cacheWriteTokens ?? usage.cacheWriteTokens;
      }
    }
  } else {
    const stream = provider.streamChat({ model, ...request }, controller.signal);
    for await (const chunk of stream) {
      if (chunk.type === 'text') summary += chunk.text;
      if (chunk.type === 'usage') {
        // V5：多段 usage 按字段做非 undefined 合并，避免后一段把输入 / 缓存 Token 冲掉。
        usage.inputTokens = chunk.usage.inputTokens ?? usage.inputTokens;
        usage.outputTokens = chunk.usage.outputTokens ?? usage.outputTokens;
        usage.totalTokens = chunk.usage.totalTokens ?? usage.totalTokens;
        usage.cacheReadTokens = chunk.usage.cacheReadTokens ?? usage.cacheReadTokens;
        usage.cacheWriteTokens = chunk.usage.cacheWriteTokens ?? usage.cacheWriteTokens;
      }
    }
  }
  options.onUsage?.(usage);

  summary = summary.trim();
  if (!summary) return '压缩失败：模型未返回摘要。';

  const replaced = messages.filter((m) => m.role !== 'system').length;
  await session.append({ type: 'context/compacted', summary, replacedMessages: replaced });
  return summary;
}
