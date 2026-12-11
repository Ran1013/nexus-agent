import {
  LlmError,
  RETRYABLE_STATUS,
  isAbortError,
  parseSseLines,
  sleep,
  type LlmProvider,
  type LlmStreamChunk,
  type LlmStreamRequest,
} from './types.js';

export interface OpenAiCompatibleOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string>;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  args: string;
}

/**
 * OpenAI Chat Completions 兼容协议适配器。
 * 覆盖 OpenAI / DeepSeek / MiniMax / OpenRouter / Kimi / Ollama 等。
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options: OpenAiCompatibleOptions) {
    this.id = options.id;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
  }

  async listModels(): Promise<{ id: string; name?: string }[]> {
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new LlmError(`Failed to list models: ${res.status}`, res.status, await res.text());
    const json = (await res.json()) as { data?: { id: string }[] };
    return (json.data ?? []).map((m) => ({ id: m.id }));
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.defaultHeaders,
      ...(extra ?? {}),
    };
    const key = this.apiKey;
    if (key) headers['Authorization'] = `Bearer ${key}`;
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
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map((m) => toOpenAiMessage(m)),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools && req.tools.length > 0) {
      body['tools'] = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
    if (req.temperature !== undefined) body['temperature'] = req.temperature;

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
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

    const toolCalls = new Map<number, ToolCallAccumulator>();
    let stopReason: 'stop' | 'tool_use' | 'length' | 'error' | 'aborted' = 'stop';

    for await (const payload of parseSseLines(res.body)) {
      if (signal.aborted) return;
      let json: {
        choices?: {
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: {
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }[];
          };
          finish_reason?: string | null;
        }[];
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
        error?: { message?: string };
      };
      try {
        json = JSON.parse(payload) as typeof json;
      } catch {
        continue;
      }
      if (json.error?.message) throw new LlmError(json.error.message);
      const choice = json.choices?.[0];
      const delta = choice?.delta;
      if (delta) {
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (reasoning) yield { type: 'reasoning', text: reasoning };
        if (delta.content) yield { type: 'text', text: delta.content };
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const acc = toolCalls.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name += tc.function.name;
          if (tc.function?.arguments) acc.args += tc.function.arguments;
          toolCalls.set(idx, acc);
        }
      }
      if (choice?.finish_reason) {
        stopReason =
          choice.finish_reason === 'tool_calls'
            ? 'tool_use'
            : choice.finish_reason === 'length'
              ? 'length'
              : 'stop';
      }
      if (json.usage) {
        // OpenAI 语义：prompt_tokens **包含**缓存命中部分，
        // 这里拆成「非缓存输入 + 缓存命中」，避免后续费用计算重复计费。
        const cachedTokens = json.usage.prompt_tokens_details?.cached_tokens ?? 0;
        const promptTokens = json.usage.prompt_tokens;
        yield {
          type: 'usage',
          usage: {
            inputTokens:
              promptTokens === undefined ? undefined : Math.max(0, promptTokens - cachedTokens),
            outputTokens: json.usage.completion_tokens,
            totalTokens: json.usage.total_tokens,
            cacheReadTokens: cachedTokens > 0 ? cachedTokens : undefined,
          },
        };
      }
    }

    for (const acc of toolCalls.values()) {
      let args: Record<string, unknown> = {};
      const raw = acc.args.trim();
      if (raw.length > 0) {
        try {
          args = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          args = { __raw: raw };
        }
      }
      yield {
        type: 'tool_call',
        id: acc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: acc.name,
        args,
      };
      stopReason = 'tool_use';
    }

    yield { type: 'done', stopReason };
  }
}

/** 导出给测试使用：把一条内部消息编码为 OpenAI 请求体片段。 */
export function toOpenAiMessageForTest(m: LlmStreamRequest['messages'][number]): Record<string, unknown> {
  return toOpenAiMessage(m);
}

function toOpenAiMessage(m: LlmStreamRequest['messages'][number]): Record<string, unknown> {
  if (m.role === 'assistant') {
    const out: Record<string, unknown> = { role: 'assistant', content: m.content || null };
    if (m.toolCalls && m.toolCalls.length > 0) {
      out['tool_calls'] = m.toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      }));
    }
    return out;
  }
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
  }
  // 多模态：仅当 user 消息确实携带图片时才编码成内容块数组；
  // 纯文本端点必须保持 content 为字符串，否则会被判为非法参数。
  if (m.role === 'user' && m.images && m.images.length > 0) {
    const parts: Record<string, unknown>[] = [];
    if (m.content) parts.push({ type: 'text', text: m.content });
    for (const img of m.images) {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${img.mime};base64,${img.base64}` },
      });
    }
    return { role: 'user', content: parts };
  }
  return { role: m.role, content: m.content };
}
