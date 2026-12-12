import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost, MockFeishuDocApi } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V8 服务端集成测试：飞书云文档 REST API。
 *
 * 全部使用 `os.tmpdir()` 隔离的 stateRoot + 离线 Mock 文档 API，退出零孤儿进程。
 */

class DocProvider implements LlmProvider {
  readonly id = 'doc';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '收到' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V8Daemon {
  daemon: RunningDaemon;
  stateRoot: string;
  workspace: string;
  base: string;
  auth: Record<string, string>;
  api: MockFeishuDocApi;
}

async function startV8Daemon(options: { withCredentials?: boolean } = {}): Promise<V8Daemon> {
  const stateRoot = tempDir('nexus-v8-srv-state-');
  const workspace = tempDir('nexus-v8-srv-ws-');
  const api = new MockFeishuDocApi([
    { token: 'doc-token-1', name: '季度复盘', type: 'docx', content: '云端正文内容' },
  ]);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new DocProvider(),
    // V8：注入离线 Mock 云文档 API（绝不触网）
    feishuDocApiFactory: () => api,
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
    api,
    base: `http://127.0.0.1:${daemon.port}`,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  };
}

describe('V8 服务端：飞书云文档 API', () => {
  it('未鉴权的请求被拒绝', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/feishu/docs 返回云空间文件列表', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        files: { token: string; name: string; type: string }[];
        hasMore: boolean;
      };
      expect(body.files.length).toBe(1);
      expect(body.files[0]?.token).toBe('doc-token-1');
      expect(body.files[0]?.name).toBe('季度复盘');
      expect(body.hasMore).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/feishu/docs/:token 返回文档正文', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs/doc-token-1`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { title: string; text: string; chars: number };
      expect(body.title).toBe('季度复盘');
      expect(body.text).toContain('云端正文内容');
      expect(body.chars).toBe(body.text.length);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/feishu/docs/import 返回 201 与本地附件', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs/import`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ token: 'doc-token-1' }),
      });
      expect(res.status).toBe(201);
      const ref = (await res.json()) as { id: string; kind: string; textChars: number };
      expect(ref.id).toMatch(/^att_\d{6}_[a-f0-9]{12}$/);
      expect(ref.kind).toBe('document');
      expect(ref.textChars).toBeGreaterThan(0);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/feishu/docs/export 把本地附件导出为云文档', async () => {
    const ctx = await startV8Daemon();
    try {
      const imported = (await (
        await fetch(`${ctx.base}/api/feishu/docs/import`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ token: 'doc-token-1' }),
        })
      ).json()) as { id: string };

      const res = await fetch(`${ctx.base}/api/feishu/docs/export`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ attachmentId: imported.id, title: '导出标题' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { documentId: string; url?: string };
      expect(body.documentId).toBe('doc_1');
      const created = ctx.api.createdDocs[0];
      expect(created?.title).toBe('导出标题');
      expect(created?.content).toContain('云端正文内容');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('token 不符合白名单正则时返回 400（防路径穿越与注入）', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs/${encodeURIComponent('../etc/passwd')}`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(400);

      const short = await fetch(`${ctx.base}/api/feishu/docs/import`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ token: 'd1' }),
      });
      expect(short.status).toBe(400);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('参数缺失时返回 400', async () => {
    const ctx = await startV8Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/feishu/docs/import`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    } finally {
      await ctx.daemon.close();
    }
  });
});
