import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

class ScriptedProvider implements LlmProvider {
  readonly id = 'scripted';
  private index = 0;

  constructor(private readonly script: LlmStreamChunk[][]) {}

  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    const chunks = this.script[this.index] ?? [{ type: 'text', text: '(done)' }];
    this.index += 1;
    for (const chunk of chunks) {
      if (signal.aborted) return;
      yield chunk;
    }
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startTestDaemon(
  provider: ScriptedProvider,
): Promise<{ daemon: RunningDaemon; workspace: string }> {
  const stateRoot = tempDir('nexus-srv-state-');
  const workspace = tempDir('nexus-srv-ws-');
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
  });
  host.config.writeSettings({
    defaultProviderId: 'scripted',
    defaultModelId: 'scripted-model',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'scripted',
    name: 'Scripted',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'scripted-model' }],
    enabled: true,
    headers: {},
  });

  const daemon = await startDaemon({ stateRoot, host, port: 0 });
  return { daemon, workspace };
}

describe('守护服务 HTTP + SSE 集成', () => {
  it('创建会话 -> 订阅 SSE -> 提交消息 -> 收到审批 -> 放行 -> 轮次完成', async () => {
    const provider = new ScriptedProvider([
      [
        { type: 'tool_call', id: 'c1', name: 'bash', args: { cmd: 'chmod 777 harmless.txt' } },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'text', text: '已完成' }, { type: 'done', stopReason: 'stop' }],
    ]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);

      // 无 token → 401
      const unauthorized = await fetch(`${base}/api/sessions`);
      expect(unauthorized.status).toBe(401);

      // 错误 Origin → 403
      const badOrigin = await fetch(`${base}/api/sessions`, {
        headers: { ...auth, Origin: 'http://evil.example.com' },
      });
      expect(badOrigin.status).toBe(403);

      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ mode: 'build', workspacePath: daemon.host.stateRoot }),
        })
      ).json()) as { sessionId: string };

      // 订阅 SSE
      const controller = new AbortController();
      const events: { type: string; [key: string]: unknown }[] = [];
      const streamDone = (async (): Promise<void> => {
        const res = await fetch(`${base}/api/sessions/${created.sessionId}/events`, {
          headers: { Authorization: `Bearer ${daemon.token}` },
          signal: controller.signal,
        });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of raw.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                events.push(JSON.parse(line.slice(5).trim()) as { type: string });
              } catch {
                /* 忽略心跳 */
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        }
      })();

      await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ content: '请执行 chmod' }),
      });

      // 等待审批卡出现
      const latestApproval = (): { approvalId: string } | null => {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const event = events[i];
          if (event?.['type'] !== 'runtime/session-state') continue;
          const view = event['view'] as { pendingApproval?: { approvalId: string } | null };
          if (view?.pendingApproval) return view.pendingApproval;
        }
        return null;
      };

      await waitFor(() => latestApproval() !== null);
      const view = { pendingApproval: latestApproval()! };
      const approvalId = view.pendingApproval.approvalId;

      const approve = await fetch(
        `${base}/api/sessions/${created.sessionId}/approvals/${approvalId}`,
        { method: 'POST', headers: auth, body: JSON.stringify({ decision: 'allowed-once' }) },
      );
      expect(approve.status).toBe(200);

      await waitFor(() =>
        events.some((e) => e['type'] === 'runtime/text-delta' && String(e['delta']).includes('已完成')),
      );
      expect(events.some((e) => e['type'] === 'runtime/tool-progress')).toBe(true);

      const session = (await (
        await fetch(`${base}/api/sessions/${created.sessionId}`, { headers: auth })
      ).json()) as { status: string; messages: { content: string }[] };
      expect(session.messages.some((m) => m.content.includes('已完成'))).toBe(true);
      expect(session.status).toBe('idle');

      controller.abort();
      await streamDone.catch(() => undefined);
    } finally {
      await daemon.close();
    }
  });

  it('P0-1 GET /api/mcp 不返回明文密钥，回传掩码值不会破坏真实密钥', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
    const mcpFile = path.join(daemon.host.stateRoot, 'config', 'mcp.json');

    try {
      const put = await fetch(`${base}/api/mcp`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          name: 'demo',
          transport: 'stdio',
          command: 'definitely-not-a-real-binary-xyz',
          args: [],
          env: { API_TOKEN: 'secret-token-9999' },
          headers: { Authorization: 'header-secret-8888' },
        }),
      });
      expect(put.status).toBe(200);

      // 响应体不得出现明文密钥
      const raw = await (await fetch(`${base}/api/mcp`, { headers: auth })).text();
      expect(raw).not.toContain('secret-token-9999');
      expect(raw).not.toContain('header-secret-8888');
      expect(raw).toContain('***9999');
      expect(raw).toContain('***8888');

      // 磁盘上必须是密文
      const onDisk = fs.readFileSync(mcpFile, 'utf8');
      expect(onDisk).not.toContain('secret-token-9999');
      expect(onDisk).toContain('nx1:');

      // 模拟 `nexus mcp remove`：把 GET 回来的掩码值原样 PUT 回去
      const listed = JSON.parse(raw) as {
        servers: { name: string; env: Record<string, string>; headers: Record<string, string> }[];
      };
      const server = listed.servers.find((s) => s.name === 'demo')!;
      expect(server.env['API_TOKEN']).toBe('***9999');
      const writeBack = await fetch(`${base}/api/mcp`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ ...server, enabled: false }),
      });
      expect(writeBack.status).toBe(200);

      // 真实密钥必须还在（没有被覆盖成掩码）
      const afterDisk = fs.readFileSync(mcpFile, 'utf8');
      expect(afterDisk).not.toContain('secret-token-9999');
      expect(afterDisk).not.toContain('***9999');
      expect(daemon.host.config.readMcp().mcpServers['demo']?.env['API_TOKEN']).toBe(
        'secret-token-9999',
      );
      expect(daemon.host.config.readMcp().mcpServers['demo']?.headers['Authorization']).toBe(
        'header-secret-8888',
      );
    } finally {
      await daemon.close();
    }
  });

  it('P0-6 守护进程启动时开启定时调度器，关闭时停止', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const stateRoot = tempDir('nexus-srv-state-');
    const workspace = tempDir('nexus-srv-ws-');
    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider,
    });

    let started = 0;
    let stopped = 0;
    const originalStart = host.cron.start.bind(host.cron);
    const originalStop = host.cron.stop.bind(host.cron);
    host.cron.start = () => {
      started += 1;
      originalStart();
    };
    host.cron.stop = () => {
      stopped += 1;
      originalStop();
    };

    const daemon = await startDaemon({ stateRoot, host, port: 0 });
    expect(started).toBe(1);
    await daemon.close();
    expect(stopped).toBe(1);
  });

  it('daemon.json 记录 pid/port/token 且权限为 0600', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    try {
      const file = path.join(daemon.host.stateRoot, 'daemon.json');
      const stat = fs.statSync(file);
      expect(stat.mode & 0o777).toBe(0o600);
      const info = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        pid: number;
        port: number;
        token: string;
      };
      expect(info.pid).toBe(process.pid);
      expect(info.port).toBe(daemon.port);
      expect(info.token).toBe(daemon.token);
    } finally {
      await daemon.close();
    }
  });

  it('CLI 入口可执行（--help）', async () => {
    const { execFile } = await import('node:child_process');
    const cliPath = path.resolve(__dirname, '../../../apps/cli/dist/index.js');
    if (!fs.existsSync(cliPath)) return; // CLI 尚未构建时跳过（构建后由门禁验证）
    const output = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [cliPath, '--help'], (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      });
    });
    expect(output).toContain('nexus');
    expect(output).toContain('run');
    expect(output).toContain('daemon');
  });
});
