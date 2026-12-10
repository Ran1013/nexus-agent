import { describe, expect, it } from 'vitest';
import { OpenAiCompatibleProvider } from '../src/llm/OpenAiCompatibleProvider.js';
import { AnthropicProvider } from '../src/llm/AnthropicProvider.js';
import type { LlmStreamChunk } from '../src/llm/types.js';
import { startMockSseServer, writeSse } from './helpers/mockSseServer.js';

async function collect(
  iterable: AsyncIterable<LlmStreamChunk>,
): Promise<LlmStreamChunk[]> {
  const out: LlmStreamChunk[] = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}

describe('OpenAiCompatibleProvider', () => {
  it('解析流式文本、思考块与分片工具调用', async () => {
    const server = await startMockSseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ choices: [{ delta: { content: '你好' } }] }));
      writeSse(res, JSON.stringify({ choices: [{ delta: { reasoning_content: '我在思考' } }] }));
      writeSse(
        res,
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } },
                ],
              },
            },
          ],
        }),
      );
      writeSse(
        res,
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }],
              },
            },
          ],
        }),
      );
      writeSse(res, JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }));
      writeSse(res, JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } }));
      res.end('data: [DONE]\n\n');
    });

    try {
      const provider = new OpenAiCompatibleProvider({ id: 'mock', baseUrl: `${server.url}/v1` });
      const chunks = await collect(
        provider.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal),
      );
      const text = chunks.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('');
      const reasoning = chunks
        .filter((c) => c.type === 'reasoning')
        .map((c) => (c as { text: string }).text)
        .join('');
      const toolCall = chunks.find((c) => c.type === 'tool_call');
      expect(text).toBe('你好');
      expect(reasoning).toBe('我在思考');
      expect(toolCall).toMatchObject({ type: 'tool_call', id: 'call_1', name: 'read_file' });
      expect(toolCall && 'args' in toolCall ? toolCall.args : null).toEqual({ path: 'a.txt' });
      expect(chunks.some((c) => c.type === 'usage')).toBe(true);
      expect(chunks[chunks.length - 1]).toMatchObject({ type: 'done', stopReason: 'tool_use' });
    } finally {
      await server.close();
    }
  });

  it('AbortSignal 触发后立即中断且不重试', async () => {
    const controller = new AbortController();
    const server = await startMockSseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ choices: [{ delta: { content: 'a' } }] }));
      setTimeout(() => {
        writeSse(res, JSON.stringify({ choices: [{ delta: { content: 'b' } }] }));
      }, 500);
    });

    try {
      const provider = new OpenAiCompatibleProvider({ id: 'mock', baseUrl: `${server.url}/v1` });
      const chunks: LlmStreamChunk[] = [];
      const started = Date.now();
      for await (const chunk of provider.streamChat(
        { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
        controller.signal,
      )) {
        chunks.push(chunk);
        controller.abort();
      }
      expect(Date.now() - started).toBeLessThan(400);
      expect(chunks.length).toBe(1);
      expect(server.requestCount()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('503 触发指数退避重试', async () => {
    let attempts = 0;
    const server = await startMockSseServer((req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('busy');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }));
      res.end('data: [DONE]\n\n');
    });
    try {
      const provider = new OpenAiCompatibleProvider({
        id: 'mock',
        baseUrl: `${server.url}/v1`,
        retryBaseDelayMs: 10,
      });
      const chunks = await collect(
        provider.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal),
      );
      expect(attempts).toBe(2);
      expect(chunks.some((c) => c.type === 'text')).toBe(true);
    } finally {
      await server.close();
    }
  });
  it('P1-7 已产出内容后断连不重试，避免两段半截文本被拼接', async () => {
    const server = await startMockSseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ choices: [{ delta: { content: '前半段' } }] }));
      setTimeout(() => {
        res.socket?.destroy();
      }, 30);
    });
    try {
      const provider = new OpenAiCompatibleProvider({
        id: 'mock',
        baseUrl: `${server.url}/v1`,
        retryBaseDelayMs: 10,
        maxRetries: 3,
      });
      const chunks: LlmStreamChunk[] = [];
      await expect(
        (async () => {
          for await (const chunk of provider.streamChat(
            { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
            new AbortController().signal,
          )) {
            chunks.push(chunk);
          }
        })(),
      ).rejects.toThrow();
      // 只请求了一次，没有从头重试
      expect(server.requestCount()).toBe(1);
      expect(chunks.filter((c) => c.type === 'text')).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe('AnthropicProvider', () => {
  it('解析 text/thinking/tool_use 事件流', async () => {
    const server = await startMockSseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } }));
      writeSse(
        res,
        JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' },
        }),
      );
      writeSse(
        res,
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path"' },
        }),
      );
      writeSse(
        res,
        JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: ':"a.txt"}' },
        }),
      );
      writeSse(
        res,
        JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '思考中' } }),
      );
      writeSse(
        res,
        JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '好的' } }),
      );
      writeSse(
        res,
        JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }),
      );
      res.end('data: {"type":"message_stop"}\n\n');
    });

    try {
      const provider = new AnthropicProvider({ id: 'mock', baseUrl: server.url });
      const chunks = await collect(
        provider.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, new AbortController().signal),
      );
      const toolCall = chunks.find((c) => c.type === 'tool_call');
      expect(toolCall).toMatchObject({ type: 'tool_call', id: 'tu_1', name: 'read_file' });
      expect(toolCall && 'args' in toolCall ? toolCall.args : null).toEqual({ path: 'a.txt' });
      const reasoning = chunks.filter((c) => c.type === 'reasoning').map((c) => (c as { text: string }).text).join('');
      expect(reasoning).toBe('思考中');
      const text = chunks.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('');
      expect(text).toBe('好的');
    } finally {
      await server.close();
    }
  });

  it('中止后立即停止读取', async () => {
    const controller = new AbortController();
    const server = await startMockSseServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }));
      setTimeout(() => {
        writeSse(res, JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'y' } }));
      }, 800);
    });
    try {
      const provider = new AnthropicProvider({ id: 'mock', baseUrl: server.url });
      const chunks: LlmStreamChunk[] = [];
      const started = Date.now();
      for await (const chunk of provider.streamChat(
        { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
        controller.signal,
      )) {
        chunks.push(chunk);
        controller.abort();
      }
      expect(Date.now() - started).toBeLessThan(500);
      expect(chunks).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('P0-3 多个并行工具调用的 tool_result 合并进同一条 user 消息，角色严格交替', async () => {
    let captured: {
      messages?: { role: string; content: unknown }[];
      thinking?: unknown;
      temperature?: unknown;
      max_tokens?: number;
    } = {};

    const server = await startMockSseServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        captured = JSON.parse(body) as typeof captured;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSse(res, JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1 } } }));
        writeSse(res, JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });

    try {
      const provider = new AnthropicProvider({ id: 'mock', baseUrl: server.url });
      await collect(
        provider.streamChat(
          {
            model: 'm',
            messages: [
              { role: 'user', content: '帮我看看' },
              {
                role: 'assistant',
                content: '',
                toolCalls: [
                  { id: 't1', name: 'read_file', args: { path: 'a.txt' } },
                  { id: 't2', name: 'glob_search', args: { pattern: '**/*.ts' } },
                ],
              },
              { role: 'tool', toolCallId: 't1', content: '文件内容' },
              { role: 'tool', toolCallId: 't2', content: 'a.ts\nb.ts' },
              // AgentLoop 在工具结果之后可能追加一条系统提醒（重复调用检测），
              // 它也必须被合并进同一条 user 消息，而不是产生第二条 user 消息
              { role: 'user', content: '【系统提醒】你重复调用了完全相同的工具' },
            ],
          },
          new AbortController().signal,
        ),
      );

      const messages = captured.messages ?? [];
      expect(messages).toHaveLength(3);
      expect(messages[0]?.role).toBe('user');
      expect(messages[1]?.role).toBe('assistant');
      expect(messages[2]?.role).toBe('user');

      // 两条 tool_result 必须在同一条 user 消息里
      const blocks = messages[2]?.content as { type: string; tool_use_id?: string }[];
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      expect(toolResults).toHaveLength(2);
      expect(toolResults.map((b) => b.tool_use_id)).toEqual(['t1', 't2']);
      // tool_result 块排在前面
      expect(blocks[0]?.type).toBe('tool_result');
      expect(blocks.at(-1)?.type).toBe('text');

      // 角色严格交替，不能出现连续两条 user
      const roles = messages.map((m) => m.role);
      for (let i = 1; i < roles.length; i += 1) {
        expect(roles[i]).not.toBe(roles[i - 1]);
      }
    } finally {
      await server.close();
    }
  });

  it('P0-3 开启 thinking 时不发送 temperature，且 max_tokens 大于 budget_tokens', async () => {
    let captured: {
      thinking?: { budget_tokens?: number };
      temperature?: unknown;
      max_tokens?: number;
    } = {};

    const server = await startMockSseServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        captured = JSON.parse(body) as typeof captured;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        writeSse(res, JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
        res.end('data: {"type":"message_stop"}\n\n');
      });
    });

    try {
      const provider = new AnthropicProvider({ id: 'mock', baseUrl: server.url });
      await collect(
        provider.streamChat(
          {
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            reasoning: true,
            temperature: 0.7,
            maxTokens: 1024,
          },
          new AbortController().signal,
        ),
      );

      expect(captured.thinking?.budget_tokens).toBeGreaterThan(0);
      expect(captured.temperature).toBeUndefined();
      expect(captured.max_tokens ?? 0).toBeGreaterThan(captured.thinking?.budget_tokens ?? 0);
    } finally {
      await server.close();
    }
  });
});
