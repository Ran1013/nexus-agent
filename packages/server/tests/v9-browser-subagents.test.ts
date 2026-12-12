import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V9 服务端集成测试：浏览器配置 API 与子任务看板 API。
 *
 * 全离线：守护进程跑在 os.tmpdir() 隔离的 stateRoot 上，
 * 浏览器探测走注入的假实现，绝不启动真实 Chrome、绝不访问公网。
 */

class DummyProvider implements LlmProvider {
  readonly id = 'dummy';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '好' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface V9Daemon {
  daemon: RunningDaemon;
  base: string;
  auth: Record<string, string>;
  host: HarnessHost;
  stateRoot: string;
}

async function startV9Daemon(): Promise<V9Daemon> {
  const stateRoot = tempDir('nexus-v9-server-state-');
  const workspace = tempDir('nexus-v9-server-ws-');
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
    models: [{ id: 'dummy-model' }],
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

describe('V9 服务端：浏览器配置 API', () => {
  it('未鉴权的浏览器配置请求被拒绝', async () => {
    const ctx = await startV9Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/browser/config`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET 返回浏览器配置与运行态', async () => {
    const ctx = await startV9Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/browser/config`, { headers: ctx.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        config: { enabled: boolean; mode: string };
        status: { running: boolean };
      };
      expect(body.config.enabled).toBe(false);
      expect(body.config.mode).toBe('isolated');
      expect(body.status.running).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('PUT 可开启浏览器并切换连接模式', async () => {
    const ctx = await startV9Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/browser/config`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({ enabled: true, mode: 'attach', allowLocalhost: true }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { config: { enabled: boolean; allowLocalhost: boolean } };
      expect(body.config.enabled).toBe(true);
      expect(body.config.allowLocalhost).toBe(true);

      const read = await fetch(`${ctx.base}/api/browser/config`, { headers: ctx.auth });
      const readBody = (await read.json()) as { config: { mode: string } };
      expect(readBody.config.mode).toBe('attach');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('PUT 拒绝非回环的 cdpUrl', async () => {
    const ctx = await startV9Daemon();
    try {
      const res = await fetch(`${ctx.base}/api/browser/config`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({ mode: 'attach', cdpUrl: 'http://192.168.1.9:9222' }),
      });
      expect(res.status).toBe(400);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('probe 与 stop 接口可用且不启动真实浏览器', async () => {
    const ctx = await startV9Daemon();
    try {
      const probe = await fetch(`${ctx.base}/api/browser/probe`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(probe.status).toBe(200);
      const probeBody = (await probe.json()) as { ok: boolean; detail: string };
      expect(typeof probeBody.ok).toBe('boolean');
      expect(probeBody.detail.length).toBeGreaterThan(0);

      const stop = await fetch(`${ctx.base}/api/browser/stop`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(stop.status).toBe(200);
      const stopBody = (await stop.json()) as { ok: boolean; status: { running: boolean } };
      expect(stopBody.ok).toBe(true);
      expect(stopBody.status.running).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });
});

describe('V9 服务端：子任务看板 API', () => {
  it('列出子任务、读取事件、取消与清理 worktree', async () => {
    const ctx = await startV9Daemon();
    try {
      const session = await ctx.host.createSession({
        mode: 'build',
        workspacePath: tempDir('nexus-v9-server-session-ws-'),
      });

      // 手工写入一条子任务索引记录（模拟后台派发结果）
      const indexFile = path.join(
        ctx.stateRoot,
        'sessions',
        session.id,
        'subagents',
        'index.json',
      );
      fs.mkdirSync(path.dirname(indexFile), { recursive: true });
      fs.writeFileSync(
        indexFile,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          records: [
            {
              subSessionId: 'sub-1',
              parentSessionId: session.id,
              role: '调研',
              mode: 'read-only',
              status: 'completed',
              background: true,
              prompt: 'x',
              summary: '结论',
              error: null,
              worktreePath: null,
              diffStat: null,
              worktreeCleaned: false,
              latestStep: '已完成',
              stepCount: 2,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
            },
          ],
        }),
        { mode: 0o600 },
      );

      const list = await fetch(`${ctx.base}/api/sessions/${session.id}/subagents`, {
        headers: ctx.auth,
      });
      expect(list.status).toBe(200);
      const listBody = (await list.json()) as {
        subagents: { subSessionId: string; role: string }[];
      };
      expect(listBody.subagents.length).toBe(1);
      expect(listBody.subagents[0]?.role).toBe('调研');

      const events = await fetch(
        `${ctx.base}/api/sessions/${session.id}/subagents/sub-1/events`,
        { headers: ctx.auth },
      );
      expect(events.status).toBe(200);
      const eventsBody = (await events.json()) as { subSessionId: string; events: unknown[] };
      expect(eventsBody.subSessionId).toBe('sub-1');
      expect(Array.isArray(eventsBody.events)).toBe(true);

      const cancel = await fetch(
        `${ctx.base}/api/sessions/${session.id}/subagents/sub-1/cancel`,
        { method: 'POST', headers: ctx.auth, body: JSON.stringify({}) },
      );
      expect(cancel.status).toBe(200);
      const cancelBody = (await cancel.json()) as { ok: boolean };
      expect(cancelBody.ok).toBe(false);

      const cleanup = await fetch(
        `${ctx.base}/api/sessions/${session.id}/subagents/sub-1/worktree`,
        { method: 'DELETE', headers: ctx.auth },
      );
      expect(cleanup.status).toBe(400);
      const cleanupBody = (await cleanup.json()) as { ok: boolean; message: string };
      expect(cleanupBody.ok).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('取消不存在的子任务返回 ok=false', async () => {
    const ctx = await startV9Daemon();
    try {
      const session = await ctx.host.createSession({
        mode: 'build',
        workspacePath: tempDir('nexus-v9-server-session-ws2-'),
      });
      const cancel = await fetch(
        `${ctx.base}/api/sessions/${session.id}/subagents/missing/cancel`,
        { method: 'POST', headers: ctx.auth, body: JSON.stringify({}) },
      );
      expect(cancel.status).toBe(200);
      const body = (await cancel.json()) as { ok: boolean };
      expect(body.ok).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });
});
