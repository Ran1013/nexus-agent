import {
  LlmError,
  RETRYABLE_STATUS,
  isAbortError,
  parseSseLines,
  sleep,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmStreamRequest,
  type LlmMessage,
} from './types.js';

export interface AnthropicOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string>;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  anthropicVersion?: string;
}

interface ToolBlock {
  id: string;
  name: string;
  json: string;
}

/** Anthropic thinking 的预算 token 数。 */
const THINKING_BUDGET_TOKENS = 2048;
/** 开启 thinking 时的 max_tokens 下限，必须大于 THINKING_BUDGET_TOKENS。 */
const MIN_MAX_TOKENS = 4096;

/** Anthropic usage 负载（缓存 Token 独立统计，不会重复计入 input_tokens）。 */
interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/**
 * 归一化 Anthropic usage。
 *
 * Anthropic 语义：`input_tokens` 只含**非缓存**输入，缓存命中与缓存写入分别
 * 记在 `cache_read_input_tokens` / `cache_creation_input_tokens`，
 * 因此这里直接拆分即可，不存在重复计费。
 */
function toUsagePayload(usage: AnthropicUsage): {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
} {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
  };
}

/**
 * Anthropic Messages 兼容协议适配器。
 * 覆盖官方 Claude 以及兼容该协议（/v1/messages + SSE）的国产模型端点。
 */
export class AnthropicProvider implements LlmProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly anthropicVersion: string;

  constructor(options: AnthropicOptions) {
    this.id = options.id;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.anthropicVersion = options.anthropicVersion ?? '2023-06-01';
  }

  private endpoint(): string {
    return this.baseUrl.endsWith('/v1') ? `${this.baseUrl}/messages` : `${this.baseUrl}/v1/messages`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': this.anthropicVersion,
      ...this.defaultHeaders,
      ...(extra ?? {}),
    };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;
    return headers;
  }

  async *streamChat(req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    let attempt = 0;
    for (;;) {
      if (signal.aborted) return;
      let produced = false;
      try {
        for await (const chunk of this.attempt(req, signal)) {
          if (chunk.type === 'text' || chunk.type === 'reasoning' || chunk.type === 'tool_call') {
            produced = true;
          }
          yield chunk;
        }
        return;
      } catch (err) {
        if (isAbortError(err) || signal.aborted) return;
        // 已经产出过内容再重试会把两段半截文本拼在一起，直接向上抛错
        if (produced) throw err;
        const retryable =
          err instanceof LlmError && err.status !== undefined && RETRYABLE_STATUS.has(err.status);
        if (!retryable || attempt >= this.maxRetries) throw err;
        attempt += 1;
        await sleep(this.retryBaseDelayMs * 2 ** (attempt - 1), signal);
      }
    }
  }

  private async *attempt(
    req: LlmStreamRequest,
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamChunk> {
    const systemText = req.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const conversation = req.messages.filter((m) => m.role !== 'system');

    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? 4096,
      messages: toAnthropicMessages(conversation),
      stream: true,
    };
    if (systemText) body['system'] = systemText;
    if (req.tools && req.tools.length > 0) {
      body['tools'] = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    if (req.reasoning) {
      // Anthropic 开启 thinking 后不允许再传非 1 的 temperature，否则直接 400
      body['thinking'] = { type: 'enabled', budget_tokens: THINKING_BUDGET_TOKENS };
      delete body['temperature'];
      // max_tokens 必须严格大于 budget_tokens
      body['max_tokens'] = Math.max(Number(req.maxTokens ?? 0), MIN_MAX_TOKENS);
    } else if (req.temperature !== undefined) {
      body['temperature'] = req.temperature;
    }

    const res = await fetch(this.endpoint(), {
      method: 'POST',
      headers: this.headers({ ...req.extraHeaders }),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LlmError(`LLM request failed: ${res.status}`, res.status, text);
    }
    if (!res.body) throw new LlmError('LLM response has no body', res.status);

    const toolBlocks = new Map<number, ToolBlock>();
    let stopReason: 'stop' | 'tool_use' | 'length' | 'error' | 'aborted' = 'stop';

    for await (const payload of parseSseLines(res.body)) {
      if (signal.aborted) return;
      let event: {
        type?: string;
        index?: number;
        content_block?: { type?: string; id?: string; name?: string };
        delta?: {
          type?: string;
          text?: string;
          thinking?: string;
          partial_json?: string;
          stop_reason?: string | null;
        };
        message?: { usage?: AnthropicUsage };
        usage?: AnthropicUsage;
        error?: { message?: string };
      };
      try {
        event = JSON.parse(payload) as typeof event;
      } catch {
        continue;
      }

      switch (event.type) {
        case 'message_start': {
          const usage = event.message?.usage;
          if (usage) {
            yield { type: 'usage', usage: toUsagePayload(usage) };
          }
          break;
        }
        case 'content_block_start': {
          const block = event.content_block;
          if (block?.type === 'tool_use' && typeof event.index === 'number') {
            toolBlocks.set(event.index, { id: block.id ?? '', name: block.name ?? '', json: '' });
          }
          break;
        }
        case 'content_block_delta': {
          const delta = event.delta;
          if (!delta) break;
          if (delta.type === 'text_delta' && delta.text) {
            yield { type: 'text', text: delta.text };
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            yield { type: 'reasoning', text: delta.thinking };
          } else if (delta.type === 'input_json_delta' && typeof event.index === 'number') {
            const block = toolBlocks.get(event.index);
            if (block) block.json += delta.partial_json ?? '';
          }
          break;
        }
        case 'message_delta': {
          const reason = event.delta?.stop_reason;
          if (reason === 'tool_use') stopReason = 'tool_use';
          else if (reason === 'max_tokens') stopReason = 'length';
          const usage = event.usage;
          if (usage) {
            yield { type: 'usage', usage: toUsagePayload(usage) };
          }
          break;
        }
        case 'error': {
          throw new LlmError(event.error?.message ?? 'Anthropic stream error');
        }
        default:
          break;
      }
    }

    for (const block of toolBlocks.values()) {
      let args: Record<string, unknown> = {};
      const raw = block.json.trim();
      if (raw.length > 0) {
        try {
          args = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          args = { __raw: raw };
        }
      }
      yield {
        type: 'tool_call',
        id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: block.name,
        args,
      };
      stopReason = 'tool_use';
    }

    yield { type: 'done', stopReason };
  }
}

/**
 * 把内部消息序列转换为 Anthropic Messages 协议的消息数组。
 *
 * Anthropic 的硬性协议要求：
 * 1. user / assistant 必须严格交替，不能出现连续两条 user 消息；
 * 2. 同一次工具调用的多个 `tool_result` 必须合并进**同一条** user 消息的 content 数组里。
 *
 * 因此这里按「连续分组」合并：连续的 tool / user 合并为一条 user 消息
 * （tool_result 块排在前面），连续的 assistant 合并为一条 assistant 消息。
 */
export function toAnthropicMessages(conversation: LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let i = 0;

  while (i < conversation.length) {
    const current = conversation[i];
    if (!current) break;

    if (current.role === 'tool' || current.role === 'user') {
      const toolResults: Record<string, unknown>[] = [];
      const userBlocks: Record<string, unknown>[] = [];
      while (i < conversation.length) {
        const m = conversation[i];
        if (!m || (m.role !== 'tool' && m.role !== 'user')) break;
        if (m.role === 'tool') {
          toolResults.push({
            type: 'tool_result',
            tool_use_id: m.toolCallId ?? '',
            content: m.content,
          });
        } else {
          // 同一条 user 消息内：图片块在前、文本块在后
          for (const img of m.images ?? []) {
            userBlocks.push({
              type: 'image',
              source: { type: 'base64', media_type: img.mime, data: img.base64 },
            });
          }
          if (m.content || (m.images ?? []).length === 0) {
            userBlocks.push({ type: 'text', text: m.content });
          }
        }
        i += 1;
      }
      // tool_result 必须排在同组 user 消息内容块的最前面
      out.push({ role: 'user', content: [...toolResults, ...userBlocks] });
      continue;
    }

    if (current.role === 'assistant') {
      const blocks: Record<string, unknown>[] = [];
      while (i < conversation.length) {
        const m = conversation[i];
        if (!m || m.role !== 'assistant') break;
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const call of m.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
        }
        i += 1;
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }

    out.push({ role: current.role, content: [{ type: 'text', text: current.content }] });
    i += 1;
  }

  return out;
}
