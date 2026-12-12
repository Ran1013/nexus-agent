import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V10 服务端集成测试：Cron 运行历史、入站 HMAC Webhook、上下文水位与记忆标签。
 *
 * 全离线：守护进程跑在 os.tmpdir() 隔离的 stateRoot 上，
 * 模型走假实现，绝不访问公网、绝不触碰真实 ~/.nexus-agent。
 */

class DummyProvider implements LlmProvider {
  readonly id = 'dummy';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '已完成检查' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V10Daemon {
  daemon: RunningDaemon;
  base: string;
  auth: Record<string, string>;
  host: HarnessHost;
  stateRoot: string;
}

async function startV10Daemon(): Promise<V10Daemon> {
  const stateRoot = tempDir('nexus-v10-server-state-');
  const workspace = tempDir('nexus-v10-server-ws-');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new DummyProvider(),
  });
  host.config.writeSettings({
    defaultProviderId: 'dummy',
    defaultModelId: 'dummy-model',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'dummy',
    name: 'Dummy',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'dummy-model', contextWindow: 2000 }],
    enabled: true,
    headers: {},
  });
  const daemon = await startDaemon({ stateRoot, host, port: 0 });
  return {
    daemon,
    base: `http://127.0.0.1:${daemon.port}`,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    host,
    stateRoot,
  };
}

/** 计算入站签名（与内核同一套算法：sha256(timestamp + '.' + body)）。 */
function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`;
}

describe('V10 服务端：Cron 运行历史 API', () => {
  it('GET /api/cron/:id/runs 返回运行记录', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/cron`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '巡检任务',
          cronExpr: '0 9 * * *',
          prompt: '检查工作区状态',
        }),
      });
      expect(created.status).toBe(201);
      const task = (await created.json()) as { id: string };

      const run = await fetch(`${ctx.base}/api/cron/${task.id}/run`, {
        method: 'POST',
        headers: ctx.auth,
      });
      expect(run.status).toBe(200);

      const runs = await fetch(`${ctx.base}/api/cron/${task.id}/runs`, { headers: ctx.auth });
      expect(runs.status).toBe(200);
      const page = (await runs.json()) as {
        records: { status: string; triggerSource: string; attempts: number }[];
        total: number;
      };
      expect(page.total).toBe(1);
      expect(page.records[0]!.status).toBe('success');
      expect(page.records[0]!.triggerSource).toBe('manual');
      expect(page.records[0]!.attempts).toBe(1);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('运行记录落盘为 0600 的 JSONL 文件', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/cron`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: '落盘任务', cronExpr: '0 9 * * *', prompt: 'p' }),
      });
      const task = (await created.json()) as { id: string };
      await fetch(`${ctx.base}/api/cron/${task.id}/run`, { method: 'POST', headers: ctx.auth });

      const file = path.join(ctx.stateRoot, 'cron', 'runs', `${task.id}.jsonl`);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      expect(lines.length).toBe(1);
      expect(JSON.parse(lines[0] as string).taskId).toBe(task.id);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('未鉴权的运行历史请求被拒绝', async () => {
    const ctx = await startV10Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/cron/any/runs`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });
});

describe('V10 服务端：入站 Webhook API', () => {
  it('新建 Webhook 只在本次响应回显明文密钥', async () => {
    const ctx = await startV10Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: 'CI 触发器',
          secret: 'my-super-secret-key',
          promptTemplate: '处理载荷：{{payload}}',
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { secret: string; hook: { id: string; maskedSecret: string } };
      expect(body.secret).toBe('my-super-secret-key');
      expect(body.hook.maskedSecret).toBe('***-key');

      // 列表接口零明文回显
      const list = await fetch(`${ctx.base}/api/webhooks`, { headers: ctx.auth });
      const listBody = await list.text();
      expect(listBody).not.toContain('my-super-secret-key');
      expect(listBody).toContain('***-key');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('webhooks.json 中密钥以 nx1: 密文落盘', async () => {
    const ctx = await startV10Daemon();
    try {
      await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '密文校验',
          secret: 'plaintext-secret-value',
          promptTemplate: 'x',
        }),
      });
      const raw = fs.readFileSync(path.join(ctx.stateRoot, 'webhooks.json'), 'utf8');
      expect(raw).toContain('nx1:');
      expect(raw).not.toContain('plaintext-secret-value');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('伪造签名返回 401', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H', secret: 'abcdefghijklmnop', promptTemplate: 'x' }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const body = JSON.stringify({ hello: 'world' });
      const timestamp = String(Date.now());
      const res = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('wrong-secret-value', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('过期时间戳返回 401', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H', secret: 'abcdefghijklmnop', promptTemplate: 'x' }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const body = JSON.stringify({ hello: 'world' });
      const stale = String(Date.now() - 10 * 60 * 1000);
      const res = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('abcdefghijklmnop', stale, body),
          'X-Nexus-Timestamp': stale,
        },
        body,
      });
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('合法签名触发成功，并写入 triggerSource=webhook 的运行记录', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: 'H',
          secret: 'abcdefghijklmnop',
          promptTemplate: '请处理：{{payload}}',
        }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const body = JSON.stringify({ hello: 'world' });
      const timestamp = String(Date.now());
      const res = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('abcdefghijklmnop', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(res.status).toBe(202);

      const runs = await fetch(`${ctx.base}/api/cron/${hook.id}/runs`, { headers: ctx.auth });
      const page = (await runs.json()) as {
        records: { triggerSource: string; status: string }[];
      };
      expect(page.records).toHaveLength(1);
      expect(page.records[0]!.triggerSource).toBe('webhook');
      expect(page.records[0]!.status).toBe('success');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('入站 Webhook 不要求 Bearer 令牌（只靠 HMAC 鉴权）', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H', secret: 'abcdefghijklmnop', promptTemplate: 'x' }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const body = JSON.stringify({ a: 1 });
      const timestamp = String(Date.now());
      // 注意：**不带** Authorization 头
      const res = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('abcdefghijklmnop', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(res.status).toBe(202);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('超过 256 KB 的请求体被拒绝', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H', secret: 'abcdefghijklmnop', promptTemplate: 'x' }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const body = 'x'.repeat(256 * 1024 + 10);
      const timestamp = String(Date.now());
      const res = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('abcdefghijklmnop', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(res.status).toBe(413);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('PATCH 更新 Webhook 且绝不回显明文密钥', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: 'H',
          secret: 'abcdefghijklmnop',
          promptTemplate: 'x',
        }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const res = await fetch(`${ctx.base}/api/webhooks/${hook.id}`, {
        method: 'PATCH',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H2', enabled: false }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain('abcdefghijklmnop');
      expect(raw).toContain('H2');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('PATCH 轮换密钥时响应同样不回显明文', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          name: 'H',
          secret: 'abcdefghijklmnop',
          promptTemplate: 'x',
        }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const res = await fetch(`${ctx.base}/api/webhooks/${hook.id}`, {
        method: 'PATCH',
        headers: ctx.auth,
        body: JSON.stringify({ secret: 'rotated-secret-value' }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain('rotated-secret-value');
      expect(raw).not.toContain('"secret"');

      // 新密钥确实生效：旧密钥签名失败，新密钥签名通过
      const body = JSON.stringify({ a: 1 });
      const timestamp = String(Date.now());
      const stale = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('abcdefghijklmnop', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(stale.status).toBe(401);

      const fresh = await fetch(`${ctx.base}/api/webhooks/inbound/${hook.id}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Signature': sign('rotated-secret-value', timestamp, body),
          'X-Nexus-Timestamp': timestamp,
        },
        body,
      });
      expect(fresh.status).toBe(202);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('DELETE 删除 Webhook', async () => {
    const ctx = await startV10Daemon();
    try {
      const created = await fetch(`${ctx.base}/api/webhooks`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ name: 'H', promptTemplate: 'x' }),
      });
      const { hook } = (await created.json()) as { hook: { id: string } };

      const res = await fetch(`${ctx.base}/api/webhooks/${hook.id}`, {
        method: 'DELETE',
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);

      const list = await fetch(`${ctx.base}/api/webhooks`, { headers: ctx.auth });
      const body = (await list.json()) as { webhooks: unknown[] };
      expect(body.webhooks).toHaveLength(0);
    } finally {
      await ctx.daemon.close();
    }
  });
});

describe('V10 服务端：上下文与记忆 API', () => {
  it('GET /api/sessions/:id/context 返回水位与分级', async () => {
    const ctx = await startV10Daemon();
    try {
      const session = await ctx.host.createSession({
        mode: 'chat',
        workspacePath: tempDir('nexus-v10-server-ctx-ws-'),
      });
      const res = await fetch(`${ctx.base}/api/sessions/${session.id}/context`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        snapshot: { warningLevel: string; estimatedTokens: number; contextWindow: number };
      };
      expect(body.snapshot.warningLevel).toBe('ok');
      expect(body.snapshot.estimatedTokens).toBeGreaterThanOrEqual(0);
      expect(body.snapshot.contextWindow).toBe(2000);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/sessions/:id/compact 压缩上下文并降低估算 Token', async () => {
    const ctx = await startV10Daemon();
    try {
      const session = await ctx.host.createSession({
        mode: 'chat',
        workspacePath: tempDir('nexus-v10-server-compact-ws-'),
      });
      for (let i = 0; i < 8; i += 1) {
        await session.append({
          type: 'user/message',
          content: `第 ${i} 条消息 ${'内容'.repeat(80)}`,
          source: 'user',
          attachments: [],
        });
      }
      const before = await fetch(`${ctx.base}/api/sessions/${session.id}/context`, {
        headers: ctx.auth,
      });
      const beforeBody = (await before.json()) as { snapshot: { estimatedTokens: number } };

      const compact = await fetch(`${ctx.base}/api/sessions/${session.id}/compact`, {
        method: 'POST',
        headers: ctx.auth,
      });
      expect(compact.status).toBe(200);
      const result = (await compact.json()) as {
        compacted: boolean;
        beforeTokens: number;
        afterTokens: number;
        savedTokens: number;
      };
      expect(result.compacted).toBe(true);
      expect(result.afterTokens).toBeLessThan(result.beforeTokens);

      const after = await fetch(`${ctx.base}/api/sessions/${session.id}/context`, {
        headers: ctx.auth,
      });
      const afterBody = (await after.json()) as { snapshot: { estimatedTokens: number; compactedCount: number } };
      expect(afterBody.snapshot.estimatedTokens).toBeLessThan(beforeBody.snapshot.estimatedTokens);
      expect(afterBody.snapshot.compactedCount).toBe(1);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/memory 支持 tag 过滤并返回标签列表', async () => {
    const ctx = await startV10Daemon();
    try {
      await ctx.host.memoryStore.write('global', '#preference 回答要简洁\n普通行\n#工作 用 pnpm 管理依赖\n');

      const all = await fetch(`${ctx.base}/api/memory`, { headers: ctx.auth });
      const allBody = (await all.json()) as { tags: string[] };
      expect(allBody.tags).toContain('preference');
      expect(allBody.tags).toContain('工作');

      const filtered = await fetch(`${ctx.base}/api/memory?tag=preference`, { headers: ctx.auth });
      const filteredBody = (await filtered.json()) as {
        layers: Record<string, { content: string }>;
        tag: string;
      };
      expect(filteredBody.tag).toBe('preference');
      expect(filteredBody.layers['global']!.content).toContain('回答要简洁');
      expect(filteredBody.layers['global']!.content).not.toContain('pnpm');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/drafts 返回记忆冲突检测结果', async () => {
    const ctx = await startV10Daemon();
    try {
      await ctx.host.memoryStore.write('global', '测试框架: jest\n');
      await ctx.host.draftStore.propose({
        payload: {
          kind: 'memory',
          scope: 'global',
          operation: 'append',
          proposedBlock: '测试框架: vitest',
        },
      });
      const res = await fetch(`${ctx.base}/api/drafts`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        drafts: { conflicts?: { kind: string; reason: string }[] }[];
      };
      expect(body.drafts.length).toBeGreaterThan(0);
      const conflicts = body.drafts[0]!.conflicts ?? [];
      expect(conflicts.length).toBeGreaterThan(0);
      expect(['contradiction', 'duplicate']).toContain(conflicts[0]!.kind);
    } finally {
      await ctx.daemon.close();
    }
  });
});
