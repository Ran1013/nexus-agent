export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** 图片内容块（送入模型前的 Base64 载荷）。 */
export interface LlmImagePart {
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64: string;
  name?: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
  /** 仅 user 消息可携带图片。 */
  images?: LlmImagePart[];
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  /** JSON Schema（OpenAI function parameters 形态）。 */
  parameters: Record<string, unknown>;
}

export interface LlmStreamRequest {
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /** 开启思考模式（DeepSeek reasoning_content / Anthropic thinking）。 */
  reasoning?: boolean;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
}

export type LlmStreamChunk =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | {
      type: 'usage';
      usage: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        /** V5：缓存命中的输入 Token（Provider 层已从 inputTokens 中拆出）。 */
        cacheReadTokens?: number;
        /** V5：写入缓存的输入 Token。 */
        cacheWriteTokens?: number;
      };
    }
  | { type: 'done'; stopReason: 'stop' | 'tool_use' | 'length' | 'error' | 'aborted' };

export interface LlmProvider {
  readonly id: string;
  streamChat(req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk>;
  listModels?(): Promise<{ id: string; name?: string }[]>;
}

/** 一次 LLM 调用的用量与路由信息（写入用量账本）。 */
export interface LlmCallUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** 实际生效的 Provider。 */
  providerId?: string;
  /** 实际生效的模型。 */
  modelId?: string;
  /** 本次调用承担的角色槽位。 */
  role?: 'primary' | 'fast' | 'reasoning';
  /** 触发故障回退时的原目标模型标识。 */
  fallbackFrom?: string;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export class LlmAbortError extends Error {
  constructor() {
    super('LLM request aborted');
    this.name = 'LlmAbortError';
  }
}

export const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new LlmAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new LlmAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 解析 SSE 数据行：`data: {...}`。返回 null 表示该行不是有效负载。 */
export async function* parseSseLines(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload.length > 0 && payload !== '[DONE]') yield payload;
        }
        idx = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload.length > 0 && payload !== '[DONE]') yield payload;
    }
  } finally {
    reader.releaseLock();
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof LlmAbortError ||
    (err instanceof Error && (err.name === 'AbortError' || err.message === 'LLM request aborted'))
  );
}
