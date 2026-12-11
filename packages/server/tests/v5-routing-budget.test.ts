import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V5 服务端集成测试：模型路由配置、用量看板与预算熔断 API。
 *
 * 全部使用 `os.tmpdir()` 隔离的 stateRoot，离线 Mock Provider，退出零孤儿进程。
 */

class UsageProvider implements LlmProvider {
  readonly id = 'usage';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '已完成' };
    yield {
      type: 'usage',
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
    };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V5Daemon {
  daemon: RunningDaemon;
  stateRoot: string;
  workspace: string;
  base: string;
  auth: Record<string, string>;
}

async function startV5Daemon(): Promise<V5Daemon> {
  const stateRoot = tempDir('nexus-v5-srv-state-');
  const workspace = tempDir('nexus-v5-srv-ws-');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new UsageProvider(),
  });
  host.config.writeSettings({
    defaultProviderId: 'p1',
    defaultModelId: 'gpt-4o',
    defaultPermissionPreset: 'workspace-write',
    budget: {
      sessionCostLimitUsd: null,
      sessionTokenLimit: 1500,
      dailyCostLimitUsd: null,
      warningThreshold: 0.8,
    },
  });
  host.config.writeProvider({
    id: 'p1',
    name: 'P1',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'gpt-4o', inputPricePer1M: 2.5, outputPricePer1M: 10 }],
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

describe('V5 服务端：用量看板与预算 API', () => {
  it('未鉴权的请求被拒绝', async () => {
    const ctx = await startV5Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/usage/summary`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/usage/summary 返回按日 / 按模型 / 按角色聚合', async () => {
    const ctx = await startV5Daemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };
      await fetch(`${ctx.base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ content: '你好' }),
      });
      // 等待轮次结束（用量落盘）
      for (let i = 0; i < 50; i += 1) {
        const res = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/usage`, {
          headers: ctx.auth,
        });
        const body = (await res.json()) as { records: unknown[] };
        if (body.records.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const res = await fetch(`${ctx.base}/api/usage/summary?days=7`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        days: number;
        totalCalls: number;
        totalTokens: number;
        byDay: { date: string; calls: number }[];
        byModel: { providerId: string; modelId: string; calls: number }[];
        byRole: { role: string; calls: number }[];
        totalCostUsd: number;
      };
      expect(body.days).toBe(7);
      expect(body.totalCalls).toBeGreaterThan(0);
      expect(body.byDay.length).toBe(7);
      expect(body.byModel[0]?.modelId).toBe('gpt-4o');
      expect(body.byRole.length).toBeGreaterThan(0);
      expect(body.totalCostUsd).toBeGreaterThan(0);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/sessions/:id/usage 返回会话预算快照与调用明细', async () => {
    const ctx = await startV5Daemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };

      const res = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/usage`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        budget: { effectiveSessionTokenLimit: number | null; totalTokens: number };
        records: unknown[];
      };
      expect(body.budget.effectiveSessionTokenLimit).toBe(1500);
      expect(body.budget.totalTokens).toBe(0);
      expect(Array.isArray(body.records)).toBe(true);

      const missing = await fetch(`${ctx.base}/api/sessions/nope/usage`, { headers: ctx.auth });
      expect(missing.status).toBe(404);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/sessions/:id/budget/extend：非法参数 400，合法参数写入并返回新快照', async () => {
    const ctx = await startV5Daemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };

      const bad = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/budget/extend`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ extraCostUsd: 0 }),
      });
      expect(bad.status).toBe(400);

      const bad2 = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/budget/extend`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(bad2.status).toBe(400);

      const ok = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/budget/extend`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ extraTokens: 50_000, note: '继续跑' }),
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as {
        ok: boolean;
        budget: { effectiveSessionTokenLimit: number; extraTokens: number };
        view: { sessionId: string };
      };
      expect(body.ok).toBe(true);
      expect(body.budget.extraTokens).toBe(50_000);
      expect(body.budget.effectiveSessionTokenLimit).toBe(51_500);
      expect(body.view.sessionId).toBe(created.sessionId);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('熔断 → 加额 → 续跑 全链路：加额后可以继续对话', async () => {
    const ctx = await startV5Daemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };

      const submit = async (content: string): Promise<void> => {
        await fetch(`${ctx.base}/api/sessions/${created.sessionId}/submit`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ content }),
        });
        for (let i = 0; i < 50; i += 1) {
          const res = await fetch(`${ctx.base}/api/sessions/${created.sessionId}`, {
            headers: ctx.auth,
          });
          const view = (await res.json()) as { status: string };
          if (view.status !== 'running') return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      };

      await submit('第一轮');
      await submit('第二轮'); // 累计 2400 tokens > 1500 → 下一次调用被拦截
      await submit('第三轮');

      const usageRes = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/usage`, {
        headers: ctx.auth,
      });
      const usageBody = (await usageRes.json()) as {
        budget: { warningLevel: string; exceededDimension?: string };
      };
      expect(usageBody.budget.warningLevel).toBe('exceeded');
      expect(usageBody.budget.exceededDimension).toBe('session_token');

      // 加额后恢复
      const extended = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/budget/extend`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({ extraTokens: 50_000 }),
      });
      expect(extended.status).toBe(200);

      await submit('第四轮');
      const afterRes = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/usage`, {
        headers: ctx.auth,
      });
      const afterBody = (await afterRes.json()) as { budget: { warningLevel: string } };
      expect(afterBody.budget.warningLevel).not.toBe('exceeded');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('Provider 单价保存生效且响应零明文密钥回显', async () => {
    const ctx = await startV5Daemon();
    try {
      const put = await fetch(`${ctx.base}/api/models`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          id: 'p2',
          name: 'P2',
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:0/v1',
          apiKey: 'sk-super-secret-value',
          models: [
            {
              id: 'my-model',
              inputPricePer1M: 1.5,
              outputPricePer1M: 6,
              cacheReadPricePer1M: 0.15,
            },
          ],
        }),
      });
      expect(put.status).toBe(200);
      expect(await put.text()).not.toContain('sk-super-secret-value');

      const list = await fetch(`${ctx.base}/api/models`, { headers: ctx.auth });
      const raw = await list.text();
      expect(raw).not.toContain('sk-super-secret-value');
      const body = JSON.parse(raw) as {
        providers: {
          id: string;
          models: { id: string; inputPricePer1M?: number; outputPricePer1M?: number }[];
          maskedApiKey: string | null;
          hasApiKey: boolean;
        }[];
      };
      const p2 = body.providers.find((p) => p.id === 'p2');
      expect(p2?.hasApiKey).toBe(true);
      expect(p2?.maskedApiKey).not.toBe('sk-super-secret-value');
      expect(p2?.models[0]?.inputPricePer1M).toBe(1.5);
      expect(p2?.models[0]?.outputPricePer1M).toBe(6);

      // 磁盘上的密钥仍是密文
      const rawModels = fs.readFileSync(path.join(ctx.stateRoot, 'config', 'models.json'), 'utf8');
      expect(rawModels).not.toContain('sk-super-secret-value');
      expect(rawModels).toContain('nx1:');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('PUT /api/settings 支持 modelRouting 与 budget 持久化', async () => {
    const ctx = await startV5Daemon();
    try {
      const put = await fetch(`${ctx.base}/api/settings`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          modelRouting: {
            fast: { providerId: 'p1', modelId: 'gpt-4o' },
            reasoning: { providerId: 'p1', modelId: 'gpt-4o' },
            fallback: { providerId: 'p2', modelId: 'my-model' },
          },
          budget: {
            sessionCostLimitUsd: 5,
            sessionTokenLimit: 100000,
            dailyCostLimitUsd: 20,
            warningThreshold: 0.7,
          },
        }),
      });
      expect(put.status).toBe(200);
      const body = (await put.json()) as {
        modelRouting: { fast: { providerId: string } };
        budget: { sessionCostLimitUsd: number; warningThreshold: number };
      };
      expect(body.modelRouting.fast.providerId).toBe('p1');
      expect(body.budget.sessionCostLimitUsd).toBe(5);
      expect(body.budget.warningThreshold).toBe(0.7);

      const get = await fetch(`${ctx.base}/api/settings`, { headers: ctx.auth });
      const settingsBody = (await get.json()) as {
        modelRouting: { fallback: { modelId: string } };
        budget: { dailyCostLimitUsd: number };
      };
      expect(settingsBody.modelRouting.fallback.modelId).toBe('my-model');
      expect(settingsBody.budget.dailyCostLimitUsd).toBe(20);
    } finally {
      await ctx.daemon.close();
    }
  });
});
