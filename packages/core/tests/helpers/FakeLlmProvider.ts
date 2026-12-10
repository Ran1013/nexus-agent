import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '../src/llm/types.js';

/**
 * 可编排的假模型：按预设脚本依次返回流式分片，用于驱动 AgentLoop 的多步闭环测试。
 */
export class FakeLlmProvider implements LlmProvider {
  readonly id = 'fake';
  readonly requests: LlmStreamRequest[] = [];
  private readonly script: LlmStreamChunk[][];
  private index = 0;

  constructor(script: LlmStreamChunk[][]) {
    this.script = script;
  }

  push(chunks: LlmStreamChunk[]): void {
    this.script.push(chunks);
  }

  async *streamChat(req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req);
    const chunks = this.script[this.index] ?? [{ type: 'text', text: '(no more scripted output)' }];
    this.index += 1;
    for (const chunk of chunks) {
      if (signal.aborted) return;
      yield chunk;
    }
  }
}

/**
 * 基于请求内容路由的假模型：适合子 Agent 等并发场景，
 * 依据最后一条用户消息决定返回内容，避免依赖调用顺序。
 */
export class RoutingLlmProvider implements LlmProvider {
  readonly id = 'routing';
  readonly requests: LlmStreamRequest[] = [];

  constructor(
    private readonly router: (req: LlmStreamRequest) => LlmStreamChunk[],
  ) {}

  async *streamChat(req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req);
    for (const chunk of this.router(req)) {
      if (signal.aborted) return;
      yield chunk;
    }
  }
}

export function lastUserText(req: LlmStreamRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const m = req.messages[i];
    if (m && m.role === 'user') return m.content;
  }
  return '';
}

export function textChunk(text: string): LlmStreamChunk {
  return { type: 'text', text };
}

export function toolChunk(
  id: string,
  name: string,
  args: Record<string, unknown>,
): LlmStreamChunk {
  return { type: 'tool_call', id, name, args };
}

export function doneChunk(): LlmStreamChunk {
  return { type: 'done', stopReason: 'stop' };
}
