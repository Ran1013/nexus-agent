import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V6 服务端集成测试：文档附件上传、下载安全响应头与提取文本读取。
 *
 * 全部使用 `os.tmpdir()` 隔离的 stateRoot，离线 Mock Provider，退出零孤儿进程。
 */

class DocProvider implements LlmProvider {
  readonly id = 'doc';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '已收到文档' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V6Daemon {
  daemon: RunningDaemon;
  stateRoot: string;
  workspace: string;
  base: string;
  auth: Record<string, string>;
}

async function startV6Daemon(): Promise<V6Daemon> {
  const stateRoot = tempDir('nexus-v6-srv-state-');
  const workspace = tempDir('nexus-v6-srv-ws-');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new DocProvider(),
  });
  host.config.writeSettings({
    defaultProviderId: 'p1',
    defaultModelId: 'gpt-4o',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'p1',
    name: 'P1',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'gpt-4o' }],
    enabled: true,
    headers: {},
  });

  const daemon = await startDaemon({ stateRoot, host, port: 0 });
  return {
    daemon,
    stateRoot,
    workspace,
    base: `http://127.0.0.1:${daemon.port}`,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  };
}

/** 以 base64 JSON 方式上传附件，返回附件 id。 */
async function upload(
  ctx: V6Daemon,
  name: string,
  mime: string,
  content: Buffer | string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const res = await fetch(`${ctx.base}/api/attachments`, {
    method: 'POST',
    headers: ctx.auth,
    body: JSON.stringify({
      name,
      mime,
      base64: payload.toString('base64'),
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('V6 服务端：文档附件 API', () => {
  it('未鉴权的上传请求被拒绝', async () => {
    const ctx = await startV6Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'a.txt', base64: 'aGk=' }),
      });
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('上传文档：返回 kind=document 与提取文本统计', async () => {
    const ctx = await startV6Daemon();
    try {
      const uploaded = await upload(ctx, 'notes.md', 'text/markdown', '# 标题\n\n正文内容');
      expect(uploaded.status).toBe(201);
      expect(uploaded.body['kind']).toBe('document');
      expect(uploaded.body['mime']).toBe('text/markdown');
      expect(Number(uploaded.body['textChars'])).toBeGreaterThan(0);
      expect(String(uploaded.body['id'])).toMatch(/^att_\d{6}_[a-f0-9]{12}$/);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('伪装文档（内容与声明类型不符）被 400 拦截', async () => {
    const ctx = await startV6Daemon();
    try {
      const fake = await upload(ctx, 'fake.pdf', 'application/pdf', '我其实不是 PDF');
      expect(fake.status).toBe(400);
      expect(String(fake.body['error'])).toMatch(/PDF/);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('下载文档：强制 Content-Disposition: attachment 与 nosniff', async () => {
    const ctx = await startV6Daemon();
    try {
      const uploaded = await upload(ctx, 'report.md', 'text/markdown', '安全下载内容');
      const id = String(uploaded.body['id']);
      const res = await fetch(`${ctx.base}/api/attachments/${id}`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const disposition = res.headers.get('content-disposition') ?? '';
      expect(disposition).toContain('attachment');
      expect(disposition).toContain("filename*=UTF-8''");
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/attachments/:id/text：分页读取并给出 nextOffset / hasMore', async () => {
    const ctx = await startV6Daemon();
    try {
      const body = Array.from({ length: 50 }, (_, i) => `第 ${i + 1} 行`).join('\n');
      const uploaded = await upload(ctx, 'long.txt', 'text/plain', body);
      const id = String(uploaded.body['id']);

      const res = await fetch(`${ctx.base}/api/attachments/${id}/text?offset=0&limit=20`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        kind: string;
        content: string;
        totalChars: number;
        offset: number;
        nextOffset: number | null;
        hasMore: boolean;
      };
      expect(json.kind).toBe('document');
      expect(json.content.length).toBe(20);
      expect(json.totalChars).toBe(body.length);
      expect(json.offset).toBe(0);
      expect(json.hasMore).toBe(true);
      expect(json.nextOffset).toBe(20);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/attachments/:id/text：query 检索返回命中行', async () => {
    const ctx = await startV6Daemon();
    try {
      const body = ['alpha', 'needle here', 'beta'].join('\n');
      const uploaded = await upload(ctx, 'notes.txt', 'text/plain', body);
      const id = String(uploaded.body['id']);

      const res = await fetch(`${ctx.base}/api/attachments/${id}/text?query=needle`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        content: string;
        matches: { line: number; text: string }[];
      };
      expect(json.matches.length).toBe(1);
      expect(json.matches[0]?.line).toBe(2);
      expect(json.content).toContain('needle here');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/attachments/:id/text 未鉴权时被拒绝', async () => {
    const ctx = await startV6Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/attachments/att_202601_abcdef012345/text`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });
});
