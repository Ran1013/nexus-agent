import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost, PublicHttpClient } from '@nexus/core';
import type {
  LlmProvider,
  LlmStreamChunk,
  LlmStreamRequest,
  PublicHttpTransport,
  PublicHttpTransportRequest,
  PublicHttpTransportResponse,
  ResolvedAddress,
} from '@nexus/core';
import { startDaemon, isProcessAlive, requestDaemonStop, isDaemonStopRequested, clearDaemonStopRequest, type RunningDaemon } from '../src/index.js';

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

/** 离线 Mock 传输层：按 URL 返回预设状态码与响应体。 */
class MockHttpTransport implements PublicHttpTransport {
  readonly requests: PublicHttpTransportRequest[] = [];

  constructor(
    private readonly routes: Record<string, { status: number; body: string }>,
  ) {}

  async request(input: PublicHttpTransportRequest): Promise<PublicHttpTransportResponse> {
    this.requests.push(input);
    const spec = this.routes[input.url.toString()];
    const status = spec?.status ?? 404;
    const body = Buffer.from(spec?.body ?? '', 'utf8');
    return {
      statusCode: status,
      headers: { 'content-type': 'application/json' },
      body: (async function* () {
        yield new Uint8Array(body);
      })(),
      close: () => undefined,
    };
  }
}

/** 构造一个把任意主机都解析到公网 IP 的离线 HTTP 客户端。 */
function mockPublicHttp(
  routes: Record<string, { status: number; body: string }>,
): { client: PublicHttpClient; transport: MockHttpTransport } {
  const transport = new MockHttpTransport(routes);
  const publicIp: ResolvedAddress[] = [{ address: '93.184.216.34', family: 4 }];
  const client = new PublicHttpClient({
    resolve: async () => publicIp,
    transport,
  });
  return { client, transport };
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
  webHttpClient?: PublicHttpClient,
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

  const daemon = await startDaemon({ stateRoot, host, port: 0, webHttpClient });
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

describe('V2 长期记忆 / 草稿 / 跨会话检索 API', () => {
  it('记忆 API：保存、读取、版本快照与回滚', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon, workspace } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      // 未鉴权 → 401
      expect((await fetch(`${base}/api/memory`)).status).toBe(401);

      const first = await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'global', content: '第一版记忆' }),
      });
      expect(first.status).toBe(200);

      const read = (await (await fetch(`${base}/api/memory`, { headers: auth })).json()) as {
        layers: { global: { content: string; byteLength: number; limitBytes: number } };
        knownProjects: unknown[];
      };
      expect(read.layers.global.content).toBe('第一版记忆');
      expect(read.layers.global.byteLength).toBeGreaterThan(0);
      expect(read.layers.global.limitBytes).toBe(8192);

      // 第二次保存 → 自动生成快照
      await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'global', content: '第二版记忆' }),
      });
      const versions = (await (
        await fetch(`${base}/api/memory/versions?scope=global`, { headers: auth })
      ).json()) as { versions: { versionId: string; preview: string }[] };
      expect(versions.versions.length).toBe(1);
      expect(versions.versions[0]?.preview).toContain('第一版记忆');

      // 回滚
      const rollback = await fetch(`${base}/api/memory/rollback`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ scope: 'global', versionId: versions.versions[0]!.versionId }),
      });
      expect(rollback.status).toBe(200);
      const after = (await (await fetch(`${base}/api/memory`, { headers: auth })).json()) as {
        layers: { global: { content: string } };
      };
      expect(after.layers.global.content).toBe('第一版记忆');
    } finally {
      await daemon.close();
    }
  });

  it('记忆 API 拒绝含密钥的内容（MemoryGuard 生效）', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const res = await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'global', content: 'sk-abcdefghijklmnopqrstuvwxyz012345' }),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      const read = (await (await fetch(`${base}/api/memory`, { headers: auth })).json()) as {
        layers: { global: { content: string } };
      };
      expect(read.layers.global.content).not.toContain('sk-');
    } finally {
      await daemon.close();
    }
  });

  it('草稿 API：列表带 Diff、采纳落盘、丢弃零痕迹', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon, workspace } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const draft = await daemon.host.draftStore.propose({
        payload: {
          kind: 'memory',
          scope: 'global',
          operation: 'append',
          proposedBlock: 'API 提交的草稿内容',
        },
        sessionId: 's-api',
        workspaceRoot: workspace,
      });

      const list = (await (
        await fetch(`${base}/api/drafts?status=pending`, { headers: auth })
      ).json()) as { drafts: { id: string; diff: { type: string; text: string }[]; targetPath: string }[] };
      expect(list.drafts.length).toBe(1);
      expect(list.drafts[0]?.id).toBe(draft.id);
      expect(list.drafts[0]?.diff.some((l) => l.type === 'add')).toBe(true);
      expect(list.drafts[0]?.targetPath).toContain('MEMORY.local.md');

      // 采纳前磁盘上不得有记忆文件
      expect(fs.existsSync(path.join(daemon.host.stateRoot, 'memory', 'MEMORY.local.md'))).toBe(false);

      const accept = await fetch(`${base}/api/drafts/${draft.id}/accept`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(accept.status).toBe(200);
      const accepted = (await accept.json()) as { path: string };
      expect(fs.readFileSync(accepted.path, 'utf8')).toContain('API 提交的草稿内容');

      // 丢弃另一份草稿：不得留下任何写入痕迹
      const discarded = await daemon.host.draftStore.propose({
        payload: {
          kind: 'skill',
          skillName: 'api-skill',
          targetScope: 'user',
          proposedMarkdown: '---\nname: api-skill\ndescription: 会被丢弃\n---\n\n正文',
        },
        workspaceRoot: workspace,
      });
      const discard = await fetch(`${base}/api/drafts/${discarded.id}/discard`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(discard.status).toBe(200);
      expect(fs.existsSync(path.join(daemon.host.stateRoot, 'skills', 'api-skill'))).toBe(false);
    } finally {
      await daemon.close();
    }
  });

  it('P1-3 状态码语义：MemoryGuard 拦截 400、草稿不存在 404、快照不存在 404、重复处理 400', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon, workspace } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      // MemoryGuard 拦截 -> 400（不是 500）
      const guarded = await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'global', content: 'sk-abcdefghijklmnopqrstuvwxyz012345' }),
      });
      expect(guarded.status).toBe(400);

      // 参数校验失败 -> 400
      const invalid = await fetch(`${base}/api/memory`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ scope: 'nope', content: 'x' }),
      });
      expect(invalid.status).toBe(400);

      // 草稿 ID 不存在 -> 404
      const missingAccept = await fetch(`${base}/api/drafts/does-not-exist/accept`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(missingAccept.status).toBe(404);

      const missingDiscard = await fetch(`${base}/api/drafts/does-not-exist/discard`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(missingDiscard.status).toBe(404);

      // 记忆快照版本不存在 -> 404
      const missingRollback = await fetch(`${base}/api/memory/rollback`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ scope: 'global', versionId: 'no-such-version' }),
      });
      expect(missingRollback.status).toBe(404);

      // 重复处理同一份草稿 -> 400
      const draft = await daemon.host.draftStore.propose({
        payload: {
          kind: 'memory',
          scope: 'global',
          operation: 'append',
          proposedBlock: '重复处理校验',
        },
        sessionId: 's-status',
        workspaceRoot: workspace,
      });
      const first = await fetch(`${base}/api/drafts/${draft.id}/accept`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(first.status).toBe(200);
      const second = await fetch(`${base}/api/drafts/${draft.id}/accept`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(second.status).toBe(400);
    } finally {
      await daemon.close();
    }
  });

  it('跨会话检索 API 返回历史片段', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ mode: 'chat', title: '检索用会话' }),
        })
      ).json()) as { sessionId: string };

      await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ content: '请记住 unicorn-关键词 这个词' }),
      });
      await waitFor(() =>
        daemon.host
          .getSession(created.sessionId)!
          .events.some((e) => e.type === 'assistant/message'),
      );

      const res = (await (
        await fetch(`${base}/api/sessions/search?q=unicorn-关键词`, { headers: auth })
      ).json()) as { hits: { sessionId: string; snippet: string }[] };
      expect(res.hits.length).toBeGreaterThan(0);
      expect(res.hits[0]?.sessionId).toBe(created.sessionId);
      expect(res.hits[0]?.snippet).toContain('unicorn-关键词');
    } finally {
      await daemon.close();
    }
  });
});

/* ------------------------- V3：附件 / 联网 / 通道 ------------------------- */

function pngBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt8(0x89, 0);
  buf.writeUInt8(0x50, 1);
  buf.writeUInt8(0x4e, 2);
  buf.writeUInt8(0x47, 3);
  buf.writeUInt8(0x0d, 4);
  buf.writeUInt8(0x0a, 5);
  buf.writeUInt8(0x1a, 6);
  buf.writeUInt8(0x0a, 7);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe('V3 守护服务：附件 / 联网 / 通道接口', () => {
  it('附件上传下载受 Bearer 鉴权保护，且未授权返回 401', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const upload = await fetch(`${base}/api/attachments`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          name: 'shot.png',
          mime: 'image/png',
          base64: pngBytes(10, 10).toString('base64'),
        }),
      });
      expect(upload.status).toBe(201);
      const ref = (await upload.json()) as { id: string; mime: string; width?: number };
      expect(ref.id).toMatch(/^att_\d{6}_[a-f0-9]{12}$/);
      expect(ref.mime).toBe('image/png');
      expect(ref.width).toBe(10);

      // 未授权读取必须被拦截
      const unauthorized = await fetch(`${base}/api/attachments/${ref.id}`);
      expect(unauthorized.status).toBe(401);

      // 带鉴权可读取原始二进制
      const download = await fetch(`${base}/api/attachments/${ref.id}`, { headers: auth });
      expect(download.status).toBe(200);
      expect(download.headers.get('content-type')).toBe('image/png');
      expect(download.headers.get('x-content-type-options')).toBe('nosniff');
      const buffer = Buffer.from(await download.arrayBuffer());
      expect(buffer.length).toBe(24);

      // 非图片内容返回 400
      const bad = await fetch(`${base}/api/attachments`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ name: 'x.png', base64: Buffer.from('not an image').toString('base64') }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await daemon.close();
    }
  });

  it('submit 支持纯图片提交，附件必须真实存在', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: '看到了' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ mode: 'chat' }),
        })
      ).json()) as { sessionId: string };

      const upload = await fetch(`${base}/api/attachments`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          name: 'shot.png',
          base64: pngBytes(8, 8).toString('base64'),
        }),
      });
      const ref = (await upload.json()) as { id: string };

      const ok = await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ content: '', attachmentIds: [ref.id] }),
      });
      expect(ok.status).toBe(200);

      await waitFor(() =>
        daemon.host
          .getSession(created.sessionId)!
          .events.some((e) => e.type === 'user/message' && e.attachments.length === 1),
      );

      // 不存在的附件 id 必须报错
      const missing = await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ content: 'x', attachmentIds: ['att_202601_abcdef012345'] }),
      });
      expect(missing.status).toBe(404);
    } finally {
      await daemon.close();
    }
  });

  it('联网配置掩码回传不覆盖磁盘上的真实密钥', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          providers: { tavily: { apiKey: 'super-secret-key' } },
        }),
      });

      const view = (await (await fetch(`${base}/api/web-tools`, { headers: auth })).json()) as {
        providers: { tavily: { hasApiKey: boolean; maskedApiKey: string | null } };
        effectiveSearchProvider: string;
      };
      expect(view.providers.tavily.hasApiKey).toBe(true);
      expect(view.providers.tavily.maskedApiKey).not.toContain('super-secret-key');
      expect(view.effectiveSearchProvider).toBe('tavily');

      // 掩码回传：真实密钥必须保留
      await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ providers: { tavily: { apiKey: view.providers.tavily.maskedApiKey } } }),
      });
      expect(daemon.host.config.readWebConfig().providers.tavily.apiKey).toBe('super-secret-key');

      // 磁盘上必须是密文
      const raw = fs.readFileSync(path.join(daemon.host.stateRoot, 'config', 'web.json'), 'utf8');
      expect(raw).not.toContain('super-secret-key');
      expect(raw).toContain('nx1:');
    } finally {
      await daemon.close();
    }
  });

  it('飞书通道配置：掩码保护 + 密文落盘 + 白名单回显', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/api/channels/feishu`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          enabled: false,
          appId: 'cli_x',
          appSecret: 'feishu-secret',
          allowedOpenIds: ['ou_a', 'ou_b'],
        }),
      });

      const overview = (await (await fetch(`${base}/api/channels`, { headers: auth })).json()) as {
        feishu: { appId: string; maskedAppSecret: string | null; hasAppSecret: boolean; allowedOpenIds: string[] };
      };
      expect(overview.feishu.appId).toBe('cli_x');
      expect(overview.feishu.hasAppSecret).toBe(true);
      expect(overview.feishu.maskedAppSecret).not.toContain('feishu-secret');
      expect(overview.feishu.allowedOpenIds).toEqual(['ou_a', 'ou_b']);

      // 掩码回传不丢真密钥
      await fetch(`${base}/api/channels/feishu`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ appSecret: overview.feishu.maskedAppSecret }),
      });
      expect(daemon.host.config.readChannelsConfig().appSecret).toBe('feishu-secret');

      // 磁盘上是密文
      const raw = fs.readFileSync(path.join(daemon.host.stateRoot, 'config', 'channels.json'), 'utf8');
      expect(raw).not.toContain('feishu-secret');
      expect(raw).toContain('nx1:');
    } finally {
      await daemon.close();
    }
  });

  it('PUT /api/models 保留 supportsVision 且掩码 apiKey 不覆盖真实密钥', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/api/models`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          id: 'scripted',
          name: 'Scripted',
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:0/v1',
          apiKey: 'model-secret',
          models: [{ id: 'scripted-model', supportsVision: true }],
        }),
      });

      const view = (await (await fetch(`${base}/api/models`, { headers: auth })).json()) as {
        providers: { id: string; maskedApiKey: string | null; models: { id: string; supportsVision?: boolean }[] }[];
      };
      const provider0 = view.providers.find((p) => p.id === 'scripted');
      expect(provider0?.models[0]?.supportsVision).toBe(true);
      expect(provider0?.maskedApiKey).not.toContain('model-secret');

      // 掩码回传
      await fetch(`${base}/api/models`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          id: 'scripted',
          name: 'Scripted',
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:0/v1',
          apiKey: provider0?.maskedApiKey,
          models: [{ id: 'scripted-model', supportsVision: true }],
        }),
      });
      expect(daemon.host.config.readProviders()['scripted']?.apiKey).toBe('model-secret');
    } finally {
      await daemon.close();
    }
  });
});

/* ------------------------- V3 一审 P0-1：明文密钥泄漏 ------------------------- */

describe('V3 一审 P0-1：PUT /api/web-tools 绝不回显明文 apiKey', () => {
  it('写入明文密钥后，PUT 响应体不含明文且 maskedApiKey 为掩码', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      const put = await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ providers: { tavily: { apiKey: 'tvly-secret-123456' } } }),
      });
      expect(put.status).toBe(200);

      // 响应体（序列化文本）里绝不能出现明文密钥
      const raw = await put.text();
      expect(raw).not.toContain('tvly-secret-123456');
      expect(raw).not.toContain('"apiKey"');

      const body = JSON.parse(raw) as {
        ok: boolean;
        config: { providers: { tavily: { hasApiKey: boolean; maskedApiKey: string | null } } };
      };
      expect(body.ok).toBe(true);
      expect(body.config.providers.tavily.hasApiKey).toBe(true);
      expect(body.config.providers.tavily.maskedApiKey).toBeTruthy();
      expect(body.config.providers.tavily.maskedApiKey).not.toContain('tvly-secret-123456');
      // 掩码必须与 GET 返回的一致
      const getBody = (await (
        await fetch(`${base}/api/web-tools`, { headers: auth })
      ).json()) as { providers: { tavily: { maskedApiKey: string | null } } };
      expect(body.config.providers.tavily.maskedApiKey).toBe(
        getBody.providers.tavily.maskedApiKey,
      );
    } finally {
      await daemon.close();
    }
  });

  it('仅修改 fetchEnabled 的 PUT 同样不回显明文，且磁盘密钥不丢失', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ providers: { tavily: { apiKey: 'tvly-secret-123456' } } }),
      });

      // 只改一个布尔开关，绝不携带密钥
      const put = await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({ fetchEnabled: false }),
      });
      const raw = await put.text();
      expect(raw).not.toContain('tvly-secret-123456');
      expect(raw).not.toContain('"apiKey"');
      const body = JSON.parse(raw) as {
        ok: boolean;
        config: { fetchEnabled: boolean; providers: { tavily: { hasApiKey: boolean } } };
      };
      expect(body.config.fetchEnabled).toBe(false);
      expect(body.config.providers.tavily.hasApiKey).toBe(true);

      // 磁盘上的真实密钥没有丢失
      expect(daemon.host.config.readWebConfig().providers.tavily.apiKey).toBe('tvly-secret-123456');
    } finally {
      await daemon.close();
    }
  });
});

/* ------------------------- V3 一审 P1-1：搜索源错误上报 ------------------------- */
describe('V3 一审 P1-1：POST /api/web-tools/test 在搜索源失败时返回 ok:false', () => {
  it('搜索源未配置密钥时返回 { ok: false, error }', async () => {
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      // 显式指定一个没有密钥的源 → 服务层抛错 → 接口必须回 ok:false
      const res = await fetch(`${base}/api/web-tools/test`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ provider: 'tavily', query: 'nexus' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBeTruthy();
      expect(body.error).toContain('Tavily');
    } finally {
      await daemon.close();
    }
  });

  it('搜索源返回 HTTP 401 / 500 时接口回 { ok: false, error }，绝不误报成功', async () => {
    const { client } = mockPublicHttp({
      'https://api.tavily.com/search': {
        status: 401,
        body: JSON.stringify({ error: 'invalid api key' }),
      },
      'https://api.search.brave.com/res/v1/web/search?q=nexus&count=5': {
        status: 500,
        body: 'internal server error',
      },
    });
    const provider = new ScriptedProvider([[{ type: 'text', text: 'ok' }]]);
    const { daemon } = await startTestDaemon(provider, client);
    const base = `http://127.0.0.1:${daemon.port}`;
    const auth = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

    try {
      // 先配置 tavily / brave 的密钥（否则会在「未配置 Key」处提前返回）
      await fetch(`${base}/api/web-tools`, {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          providers: { tavily: { apiKey: 'tvly-key' }, brave: { apiKey: 'brave-key' } },
        }),
      });

      // Tavily 401
      const tavily = await fetch(`${base}/api/web-tools/test`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ provider: 'tavily', query: 'nexus' }),
      });
      const tavilyBody = (await tavily.json()) as { ok: boolean; error?: string };
      expect(tavilyBody.ok).toBe(false);
      expect(tavilyBody.error).toContain('401');

      // Brave 500
      const brave = await fetch(`${base}/api/web-tools/test`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ provider: 'brave', query: 'nexus' }),
      });
      const braveBody = (await brave.json()) as { ok: boolean; error?: string };
      expect(braveBody.ok).toBe(false);
      expect(braveBody.error).toContain('500');
    } finally {
      await daemon.close();
    }
  });
});

/* ------------------------- 守护进程存活判定 ------------------------- */

describe('守护进程存活判定', () => {
  it('isProcessAlive 对当前进程返回 true，对不存在的 pid 返回 false', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    // 极大概率不存在的 pid（pid 上限 + 一个大数）
    expect(isProcessAlive(0x7ffffffe)).toBe(false);
  });

  it('isProcessAlive 把 EPERM（进程存在但无权发信号）判定为存活', () => {
    // 用一个当前用户无权发信号、但确实存在的 pid 验证：
    // pid=1（init/launchd）在容器与受限沙箱下必然触发 EPERM。
    let eppermSeen = false;
    try {
      process.kill(1, 0);
    } catch (err) {
      eppermSeen = (err as NodeJS.ErrnoException).code === 'EPERM';
    }
    if (eppermSeen) {
      expect(isProcessAlive(1)).toBe(true);
    } else {
      // 当前环境允许对 pid=1 发信号，则退化为常规断言
      expect(isProcessAlive(1)).toBe(true);
    }
  });
});

/* ------------------ 守护进程停止协议：文件级停止请求 ------------------ */

describe('守护进程停止协议：文件级停止请求', () => {
  it('写入停止标记后可被感知，清除后恢复为未请求状态', () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-stopfile-'));
    const stopFile = path.join(stateRoot, 'daemon.stop');

    expect(isDaemonStopRequested(stateRoot)).toBe(false);
    expect(requestDaemonStop(stateRoot)).toBe(true);
    expect(isDaemonStopRequested(stateRoot)).toBe(true);
    expect(fs.existsSync(stopFile)).toBe(true);

    clearDaemonStopRequest(stateRoot);
    expect(isDaemonStopRequested(stateRoot)).toBe(false);
    expect(fs.existsSync(stopFile)).toBe(false);
  });

  it('停止标记写在状态根目录内，不会触碰宿主真实 ~/.nexus-agent', () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-stopfile-iso-'));
    requestDaemonStop(stateRoot);
    expect(fs.existsSync(path.join(stateRoot, 'daemon.stop'))).toBe(true);
    // 宿主目录不得出现停止标记
    const hostStop = path.join(os.homedir(), '.nexus-agent', 'daemon.stop');
    expect(fs.existsSync(hostStop)).toBe(false);
  });
});
