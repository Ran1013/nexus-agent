import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V7 服务端集成测试：会话分叉 / Markdown 导出 / 离线知识库 API。
 *
 * 全部使用 `os.tmpdir()` 隔离的 stateRoot，离线 Mock Provider，退出零孤儿进程。
 */

class ForkProvider implements LlmProvider {
  readonly id = 'fork';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '收到' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V7Daemon {
  daemon: RunningDaemon;
  stateRoot: string;
  workspace: string;
  source: string;
  base: string;
  auth: Record<string, string>;
}

async function startV7Daemon(): Promise<V7Daemon> {
  const stateRoot = tempDir('nexus-v7-srv-state-');
  const workspace = tempDir('nexus-v7-srv-ws-');
  const source = tempDir('nexus-v7-srv-src-');
  fs.writeFileSync(path.join(source, 'guide.md'), '离线知识库支持本地检索与增量同步。');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new ForkProvider(),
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
    source,
    base: `http://127.0.0.1:${daemon.port}`,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  };
}

/** 等待会话回到空闲状态（轮次结束）。 */
async function waitIdle(
  ctx: V7Daemon,
  sessionId: string,
  minMessages = 1,
): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const res = await fetch(`${ctx.base}/api/sessions/${sessionId}`, { headers: ctx.auth });
    const view = (await res.json()) as { status: string; messages: unknown[] };
    if (view.status === 'idle' && view.messages.length >= minMessages) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** 创建一个会话并写入两条消息。 */
async function createSession(ctx: V7Daemon): Promise<string> {
  const created = (await (
    await fetch(`${ctx.base}/api/sessions`, {
      method: 'POST',
      headers: ctx.auth,
      body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
    })
  ).json()) as { sessionId: string };
  let expected = 0;
  for (const content of ['第一条消息', '第二条消息']) {
    await fetch(`${ctx.base}/api/sessions/${created.sessionId}/submit`, {
      method: 'POST',
      headers: ctx.auth,
      body: JSON.stringify({ content }),
    });
    expected += 2;
    await waitIdle(ctx, created.sessionId, expected);
  }
  return created.sessionId;
}

describe('V7 服务端：会话分叉与导出', () => {
  it('未鉴权的分叉 / 导出 / 知识库请求被拒绝', async () => {
    const ctx = await startV7Daemon();
    try {
      for (const path of ['/api/kb', '/api/kb/search?q=x']) {
        const res = await fetch(`${ctx.base}${path}`);
        expect(res.status).toBe(401);
      }
      const fork = await fetch(`${ctx.base}/api/sessions/x/fork`, { method: 'POST' });
      expect(fork.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/sessions/:id/fork：返回 201 与新会话视图，原会话不变', async () => {
    const ctx = await startV7Daemon();
    try {
      const sessionId = await createSession(ctx);
      const before = fs.readFileSync(
        path.join(ctx.stateRoot, 'sessions', sessionId, 'log.jsonl'),
        'utf8',
      );
      const res = await fetch(`${ctx.base}/api/sessions/${sessionId}/fork`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(201);
      const forked = (await res.json()) as { sessionId: string; forkedFromSessionId: string | null };
      expect(forked.sessionId).not.toBe(sessionId);
      expect(forked.forkedFromSessionId).toBe(sessionId);

      const after = fs.readFileSync(
        path.join(ctx.stateRoot, 'sessions', sessionId, 'log.jsonl'),
        'utf8',
      );
      expect(after).toBe(before);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('分叉不存在的会话返回 404', async () => {
    const ctx = await startV7Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/sessions/nope/fork`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/sessions/:id/export：返回 Markdown 并带 attachment + nosniff', async () => {
    const ctx = await startV7Daemon();
    try {
      const sessionId = await createSession(ctx);
      const res = await fetch(`${ctx.base}/api/sessions/${sessionId}/export`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/markdown');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const disposition = res.headers.get('content-disposition') ?? '';
      expect(disposition).toContain('attachment');
      const body = await res.text();
      expect(body).toContain('# 会话复盘');
      expect(body).toContain(sessionId);
      expect(body).toContain('第一条消息');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('导出的 Markdown 对密钥脱敏', async () => {
    const ctx = await startV7Daemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'chat', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };
      await fetch(`${ctx.base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ content: '我的密钥 sk-abcdefghijklmnopqrstuvwx' }),
      });
      await waitIdle(ctx, created.sessionId, 2);
      const res = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/export`, {
        headers: ctx.auth,
      });
      const body = await res.text();
      expect(body).not.toContain('sk-abcdefghijklmnopqrstuvwx');
      expect(body).toContain('[REDACTED]');
    } finally {
      await ctx.daemon.close();
    }
  });
});

describe('V7 服务端：离线知识库 API', () => {
  it('创建 → 列表 → 同步 → 检索 → 删除全链路', async () => {
    const ctx = await startV7Daemon();
    try {
      const empty = (await (await fetch(`${ctx.base}/api/kb`, { headers: ctx.auth })).json()) as {
        collections: unknown[];
      };
      expect(empty.collections.length).toBe(0);

      const createdRes = await fetch(`${ctx.base}/api/kb`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: '指南', rootPath: ctx.source }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as {
        collection: { id: string; fileCount: number };
        sync?: { added: number; chunkCount: number };
      };
      expect(created.collection.fileCount).toBe(1);
      expect(created.sync?.added).toBe(1);

      const listed = (await (await fetch(`${ctx.base}/api/kb`, { headers: ctx.auth })).json()) as {
        collections: { id: string; name: string }[];
      };
      expect(listed.collections.length).toBe(1);
      expect(listed.collections[0]?.name).toBe('指南');

      const synced = await fetch(`${ctx.base}/api/kb/${created.collection.id}/sync`, {
        method: 'POST',
        headers: ctx.auth,
      });
      expect(synced.status).toBe(200);
      const syncBody = (await synced.json()) as { unchanged: number };
      expect(syncBody.unchanged).toBe(1);

      const searched = await fetch(`${ctx.base}/api/kb/search?q=${encodeURIComponent('离线检索')}`, {
        headers: ctx.auth,
      });
      expect(searched.status).toBe(200);
      const searchBody = (await searched.json()) as {
        hits: { relPath: string; snippet: string }[];
      };
      expect(searchBody.hits.length).toBeGreaterThan(0);
      expect(searchBody.hits[0]?.relPath).toBe('guide.md');

      const removed = await fetch(`${ctx.base}/api/kb/${created.collection.id}`, {
        method: 'DELETE',
        headers: ctx.auth,
      });
      expect(removed.status).toBe(200);
      const after = (await (await fetch(`${ctx.base}/api/kb`, { headers: ctx.auth })).json()) as {
        collections: unknown[];
      };
      expect(after.collections.length).toBe(0);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('同步 / 删除不存在的集合返回 404', async () => {
    const ctx = await startV7Daemon();
    try {
      const sync = await fetch(`${ctx.base}/api/kb/kb_missing/sync`, {
        method: 'POST',
        headers: ctx.auth,
      });
      expect(sync.status).toBe(404);
      const removed = await fetch(`${ctx.base}/api/kb/kb_missing`, {
        method: 'DELETE',
        headers: ctx.auth,
      });
      expect(removed.status).toBe(404);
    } finally {
      await ctx.daemon.close();
    }
  });
});
