import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V8 服务端集成测试：语音代理 API（/api/voice/*）。
 *
 * 离线策略：上游 OpenAI 兼容接口用本机 http mock server 顶替，
 * 绝不触达外网；守护进程跑在 os.tmpdir() 隔离的 stateRoot 上。
 */

class VoiceProvider implements LlmProvider {
  readonly id = 'voice';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '收到' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 本机 mock 上游：/v1/audio/transcriptions 与 /v1/audio/speech。 */
function startUpstream(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/audio/transcriptions')) {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: '今天天气不错' }));
      });
      return;
    }
    if (req.url?.endsWith('/audio/speech')) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

interface VoiceDaemon {
  daemon: RunningDaemon;
  base: string;
  auth: Record<string, string>;
}

async function startVoiceDaemon(options: { withApiKey?: boolean } = {}): Promise<VoiceDaemon> {
  const stateRoot = tempDir('nexus-v8-voice-state-');
  const workspace = tempDir('nexus-v8-voice-ws-');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new VoiceProvider(),
  });
  host.config.writeSettings({
    defaultProviderId: 'voice-provider',
    defaultModelId: 'gpt-4o',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'voice-provider',
    name: 'Voice',
    protocol: 'openai',
    baseUrl: upstream.baseUrl,
    models: [{ id: 'gpt-4o' }],
    enabled: true,
    ...(options.withApiKey === false ? {} : { apiKey: 'sk-local-test-key-123456' }),
    headers: {},
  });

  const daemon = await startDaemon({ stateRoot, host, port: 0 });
  return {
    daemon,
    base: `http://127.0.0.1:${daemon.port}`,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  };
}

let upstream: { baseUrl: string; close: () => Promise<void> };

beforeAll(async () => {
  upstream = await startUpstream();
});

afterAll(async () => {
  await upstream.close();
});

describe('V8 服务端：语音代理 API', () => {
  it('未鉴权的语音请求被拒绝', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const res = await fetch(`${ctx.base}/api/voice/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好' }),
      });
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('transcribe：JSON base64 音频转写成功', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const res = await fetch(`${ctx.base}/api/voice/transcribe`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          base64: Buffer.from('fake-audio').toString('base64'),
          mime: 'audio/webm',
          filename: 'clip.webm',
          lang: 'zh',
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { text: string; providerId: string; model: string };
      expect(body.text).toBe('今天天气不错');
      expect(body.providerId).toBe('voice-provider');
      expect(body.model).toBe('whisper-1');
      // 绝不回显任何 apiKey
      expect(JSON.stringify(body)).not.toContain('sk-local-test-key');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('transcribe：multipart 上传同样可用', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }), 'clip.webm');
      form.append('lang', 'zh');
      const res = await fetch(`${ctx.base}/api/voice/transcribe`, {
        method: 'POST',
        headers: { Authorization: ctx.auth.Authorization as string },
        body: form,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { text: string };
      expect(body.text).toBe('今天天气不错');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('transcribe：未配置 STT Provider 时返回 400 并给出中文提示', async () => {
    const ctx = await startVoiceDaemon({ withApiKey: false });
    try {
      const res = await fetch(`${ctx.base}/api/voice/transcribe`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ base64: Buffer.from('fake-audio').toString('base64') }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('语音识别');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('speak：返回音频二进制并带安全响应头', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const res = await fetch(`${ctx.base}/api/voice/speak`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ text: '你好世界', voice: 'nova', rate: 1.1 }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('audio/mpeg');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.length).toBe(5);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('submit 带 inputMode=voice 时会话消息带上语音标记', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'chat', title: '语音会话' }),
        })
      ).json()) as { sessionId: string };

      const submitted = await fetch(
        `${ctx.base}/api/sessions/${created.sessionId}/submit`,
        {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ content: '今天天气不错', attachmentIds: [], inputMode: 'voice' }),
        },
      );
      expect(submitted.status).toBe(200);

      await new Promise((r) => setTimeout(r, 800));
      const view = (await (
        await fetch(`${ctx.base}/api/sessions/${created.sessionId}`, { headers: ctx.auth })
      ).json()) as { messages: { role: string; inputMode?: string }[] };
      const userMessage = view.messages.find((m) => m.role === 'user');
      expect(userMessage?.content).toBe('今天天气不错');
      expect(userMessage?.inputMode).toBe('voice');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('speak：文本为空或超长时返回 400', async () => {
    const ctx = await startVoiceDaemon();
    try {
      const empty = await fetch(`${ctx.base}/api/voice/speak`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ text: '' }),
      });
      expect(empty.status).toBe(400);

      const tooLong = await fetch(`${ctx.base}/api/voice/speak`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ text: '啊'.repeat(4097) }),
      });
      expect(tooLong.status).toBe(400);
    } finally {
      await ctx.daemon.close();
    }
  });
});
