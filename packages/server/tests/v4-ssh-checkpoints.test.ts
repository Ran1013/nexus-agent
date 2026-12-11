import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost, LoopbackSshTransport } from '@nexus/core';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '@nexus/core';
import { startDaemon, type RunningDaemon } from '../src/index.js';

/**
 * V4 服务端集成测试。
 *
 * 全部使用 `os.tmpdir()` 隔离的 stateRoot，并通过 `LoopbackSshTransport`
 * 在纯离线环境验证 SSH 会话、检查点与回滚接口。
 */

class SilentProvider implements LlmProvider {
  readonly id = 'silent';
  async *streamChat(_req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    if (signal.aborted) return;
    yield { type: 'text', text: '已完成' };
    yield { type: 'done', stopReason: 'stop' };
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface SshDaemon {
  daemon: RunningDaemon;
  stateRoot: string;
  workspace: string;
  fakeRemoteRoot: string;
  base: string;
  auth: Record<string, string>;
}

/**
 * 启动一个带「远程 SSH 主机档案 + 回环传输层」的测试守护进程。
 */
async function startSshDaemon(): Promise<SshDaemon> {
  const stateRoot = tempDir('nexus-v4-srv-state-');
  const workspace = tempDir('nexus-v4-srv-ws-');
  const fakeRemoteRoot = tempDir('nexus-v4-srv-fake-');

  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => new SilentProvider(),
    sshTransportFactory: (profile) =>
      new LoopbackSshTransport({
        profileId: profile.id,
        fakeRemoteRoot,
        remoteHome: path.join(fakeRemoteRoot, 'home', 'dev'),
      }),
  });
  host.config.writeSettings({
    defaultProviderId: 'silent',
    defaultModelId: 'silent-model',
    defaultPermissionPreset: 'workspace-write',
  });
  host.config.writeProvider({
    id: 'silent',
    name: 'Silent',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'silent-model' }],
    enabled: true,
    headers: {},
  });

  const daemon = await startDaemon({ stateRoot, host, port: 0 });
  const base = `http://127.0.0.1:${daemon.port}`;
  return {
    daemon,
    stateRoot,
    workspace,
    fakeRemoteRoot,
    base,
    auth: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
  };
}

const PEM_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACDRmockkeymaterialforTestingOnly0000000000000000000000
-----END OPENSSH PRIVATE KEY-----`;

describe('V4 服务端：SSH 主机档案 API', () => {
  it('PUT 保存 pastedKey 私钥后，GET 与 PUT 响应均无明文私钥回显', async () => {
    const ctx = await startSshDaemon();
    try {
      const put = await fetch(`${ctx.base}/api/ssh/profiles/prod`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '生产机',
          host: '10.0.1.8',
          port: 22,
          username: 'ubuntu',
          authMode: 'pastedKey',
          privateKey: PEM_KEY,
          defaultWorkspacePath: '~/app',
          connectTimeoutSec: 15,
        }),
      });
      expect(put.status).toBe(200);
      const putBody = (await put.json()) as Record<string, unknown>;
      expect(JSON.stringify(putBody)).not.toContain('BEGIN OPENSSH PRIVATE KEY');
      expect(putBody['hasPrivateKey']).toBe(true);
      expect(putBody['privateKey']).toBeUndefined();
      expect(typeof putBody['maskedPrivateKey']).toBe('string');

      const list = await fetch(`${ctx.base}/api/ssh/profiles`, { headers: ctx.auth });
      const listBody = (await list.json()) as { profiles: Record<string, unknown>[] };
      expect(listBody.profiles).toHaveLength(1);
      expect(JSON.stringify(listBody)).not.toContain('BEGIN OPENSSH PRIVATE KEY');

      // 磁盘上的 ssh.json 也必须是密文
      const raw = fs.readFileSync(path.join(ctx.stateRoot, 'config', 'ssh.json'), 'utf8');
      expect(raw).toContain('nx1:');
      expect(raw).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('-oProxyCommand 开头的主机名被 400 拦截', async () => {
    const ctx = await startSshDaemon();
    try {
      const res = await fetch(`${ctx.base}/api/ssh/profiles/evil`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          name: 'evil',
          host: '-oProxyCommand=touch /tmp/pwned',
          port: 22,
          authMode: 'agent',
          defaultWorkspacePath: '~',
          connectTimeoutSec: 15,
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain('-');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('未鉴权访问 SSH 档案接口返回 401', async () => {
    const ctx = await startSshDaemon();
    try {
      const res = await fetch(`${ctx.base}/api/ssh/profiles`);
      expect(res.status).toBe(401);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('POST /api/ssh/profiles/:id/test 通过回环传输层返回远端信息', async () => {
    const ctx = await startSshDaemon();
    try {
      await fetch(`${ctx.base}/api/ssh/profiles/prod`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '生产机',
          host: '10.0.1.8',
          port: 22,
          username: 'ubuntu',
          authMode: 'agent',
          defaultWorkspacePath: '~/app',
          connectTimeoutSec: 15,
        }),
      });
      const res = await fetch(`${ctx.base}/api/ssh/profiles/prod/test`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; uname?: string };
      expect(body.ok).toBe(true);
      expect(body.uname).toBeTruthy();
    } finally {
      await ctx.daemon.close();
    }
  });

  it('DELETE 档案后同时清理物化的 .pem 文件', async () => {
    const ctx = await startSshDaemon();
    try {
      await fetch(`${ctx.base}/api/ssh/profiles/prod`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '生产机',
          host: '10.0.1.8',
          port: 22,
          username: 'ubuntu',
          authMode: 'pastedKey',
          privateKey: PEM_KEY,
          defaultWorkspacePath: '~/app',
          connectTimeoutSec: 15,
        }),
      });
      const pemPath = path.join(ctx.stateRoot, 'secrets', 'ssh-keys', 'prod.pem');
      expect(fs.existsSync(pemPath)).toBe(true);
      expect(fs.statSync(pemPath).mode & 0o777).toBe(0o600);

      const res = await fetch(`${ctx.base}/api/ssh/profiles/prod`, {
        method: 'DELETE',
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      expect(fs.existsSync(pemPath)).toBe(false);
    } finally {
      await ctx.daemon.close();
    }
  });
});

describe('V4 服务端：SSH 会话与检查点 API', () => {
  it('创建 SSH 会话绑定远程主机档案，未知 profileId 返回 404', async () => {
    const ctx = await startSshDaemon();
    try {
      const missing = await fetch(`${ctx.base}/api/sessions`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          mode: 'build',
          environment: { kind: 'ssh', profileId: 'nope' },
        }),
      });
      expect(missing.status).toBe(404);

      await fetch(`${ctx.base}/api/ssh/profiles/prod`, {
        method: 'PUT',
        headers: ctx.auth,
        body: JSON.stringify({
          name: '生产机',
          host: '10.0.1.8',
          port: 22,
          username: 'ubuntu',
          authMode: 'agent',
          defaultWorkspacePath: '~/app',
          connectTimeoutSec: 15,
        }),
      });

      const created = await fetch(`${ctx.base}/api/sessions`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({
          mode: 'build',
          environment: { kind: 'ssh', profileId: 'prod' },
        }),
      });
      expect(created.status).toBe(201);
      const view = (await created.json()) as { environment: { kind: string; profileId: string } };
      expect(view.environment.kind).toBe('ssh');
      expect(view.environment.profileId).toBe('prod');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('本地会话的检查点列表 / Diff 预览 / 回滚接口闭环可用', async () => {
    const ctx = await startSshDaemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };

      fs.writeFileSync(path.join(ctx.workspace, 'a.txt'), 'v1\n');

      // 借助内核的检查点管理器拍一个快照
      const host = ctx.daemon.host;
      const session = host.getSession(created.sessionId);
      expect(session).toBeDefined();
      const checkpointId = await host.checkpoints.ensureLocalTurnCheckpoint({
        session: session!,
        turnId: 'turn-api',
        triggerTool: 'write_file',
        reason: 'API 测试快照',
        workspaceRoot: ctx.workspace,
      });
      expect(checkpointId).toBeTruthy();

      fs.writeFileSync(path.join(ctx.workspace, 'a.txt'), 'v2\n');

      const list = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/checkpoints`, {
        headers: ctx.auth,
      });
      const listBody = (await list.json()) as { checkpoints: { id: string }[] };
      expect(listBody.checkpoints.length).toBeGreaterThan(0);

      const preview = await fetch(
        `${ctx.base}/api/sessions/${created.sessionId}/checkpoints/${checkpointId}/diff`,
        { headers: ctx.auth },
      );
      expect(preview.status).toBe(200);
      const previewBody = (await preview.json()) as {
        changes: { path: string; status: string }[];
        totalAdditions: number;
      };
      expect(previewBody.changes.some((c) => c.path === 'a.txt')).toBe(true);
      expect(previewBody.totalAdditions).toBeGreaterThan(0);

      const rollback = await fetch(
        `${ctx.base}/api/sessions/${created.sessionId}/checkpoints/${checkpointId}/rollback`,
        { method: 'POST', headers: ctx.auth, body: JSON.stringify({}) },
      );
      expect(rollback.status).toBe(200);
      const rollbackBody = (await rollback.json()) as {
        ok: boolean;
        restoredPaths: string[];
        backupCheckpointId: string;
      };
      expect(rollbackBody.ok).toBe(true);
      expect(rollbackBody.restoredPaths).toContain('a.txt');
      expect(rollbackBody.backupCheckpointId).toBeTruthy();
      expect(fs.readFileSync(path.join(ctx.workspace, 'a.txt'), 'utf8')).toBe('v1\n');
    } finally {
      await ctx.daemon.close();
    }
  });

  it('GET /api/sessions/:id/diff 在非 Git 工作区回退到会话基线检查点', async () => {
    const ctx = await startSshDaemon();
    try {
      const created = (await (
        await fetch(`${ctx.base}/api/sessions`, {
          method: 'POST',
          headers: ctx.auth,
          body: JSON.stringify({ mode: 'build', workspacePath: ctx.workspace }),
        })
      ).json()) as { sessionId: string };
      const host = ctx.daemon.host;
      const session = host.getSession(created.sessionId);
      await host.checkpoints.ensureLocalTurnCheckpoint({
        session: session!,
        turnId: 'turn-diff',
        triggerTool: 'write_file',
        reason: 'Diff 测试快照',
        workspaceRoot: ctx.workspace,
      });
      fs.writeFileSync(path.join(ctx.workspace, 'a.txt'), 'changed\n');

      const res = await fetch(`${ctx.base}/api/sessions/${created.sessionId}/diff`, {
        headers: ctx.auth,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { basis: string; changes: { path: string }[] };
      expect(body.basis).toBe('baseline-checkpoint');
      expect(body.changes.some((c) => c.path === 'a.txt')).toBe(true);
    } finally {
      await ctx.daemon.close();
    }
  });

  it('全局检查点状态 / prune / clear 接口可用', async () => {
    const ctx = await startSshDaemon();
    try {
      const status = await fetch(`${ctx.base}/api/checkpoints/status`, { headers: ctx.auth });
      expect(status.status).toBe(200);
      const body = (await status.json()) as { rootDir: string; checkpointCount: number };
      expect(body.rootDir).toContain('checkpoints');

      const prune = await fetch(`${ctx.base}/api/checkpoints/prune`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(prune.status).toBe(200);

      const clear = await fetch(`${ctx.base}/api/checkpoints/clear`, {
        method: 'POST',
        headers: ctx.auth,
        body: JSON.stringify({}),
      });
      expect(clear.status).toBe(200);
      const cleared = (await clear.json()) as { checkpointCount: number };
      expect(cleared.checkpointCount).toBe(0);
    } finally {
      await ctx.daemon.close();
    }
  });
});
