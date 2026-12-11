import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');
const mockScript = path.resolve(__dirname, 'fixtures/mockOpenAiServer.mjs');

/**
 * V7 CLI 端到端测试：会话分叉 / 导出 + 离线知识库命令（真实守护进程）。
 */
describe('V7 CLI：session fork/export 与 kb 命令', () => {
  let mockServer: ReturnType<typeof spawn>;
  let stateRoot: string;
  let workspace: string;
  let source: string;
  let base = '';
  let auth = '';

  function runCli(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [cliPath, ...args],
        {
          env: { ...process.env, NEXUS_HOME: stateRoot },
          timeout: 60_000,
        },
        (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: number }).code === 'number'
              ? (err as { code: number }).code
              : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }

  beforeAll(async () => {
    mockServer = spawn(process.execPath, [mockScript], {
      env: { ...process.env, MOCK_PORT: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const mockPort = await new Promise<number>((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('mock 模型服务启动超时')), 15_000);
      mockServer.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = /PORT=(\d+)/.exec(buffer);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });

    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v7-state-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v7-ws-'));
    source = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-v7-src-'));
    fs.writeFileSync(path.join(source, 'guide.md'), '离线知识库支持本地检索与增量同步。');
    fs.mkdirSync(path.join(stateRoot, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, 'config', 'models.json'),
      JSON.stringify({
        providers: {
          mock: {
            id: 'mock',
            name: 'Mock',
            protocol: 'openai',
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            apiKey: 'sk-mock',
            models: [{ id: 'mock-model', name: 'Mock Model' }],
            enabled: true,
            headers: {},
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(stateRoot, 'config', 'settings.json'),
      JSON.stringify({
        defaultProviderId: 'mock',
        defaultModelId: 'mock-model',
        defaultPermissionPreset: 'workspace-write',
        stepBudget: 8,
        seatbeltEnabled: false,
        defaultMaxRounds: 50,
      }),
    );

    // 先拉起守护进程，随后读取连接信息
    await runCli(['daemon', 'status']);
    await runCli(['kb', 'list']);
    const connection = JSON.parse(
      fs.readFileSync(path.join(stateRoot, 'daemon.json'), 'utf8'),
    ) as { port: number; token: string };
    base = `http://127.0.0.1:${connection.port}`;
    auth = `Bearer ${connection.token}`;
  });

  afterAll(async () => {
    await runCli(['daemon', 'stop']);
    mockServer?.kill();
  });

  /** 通过 HTTP 建会话并提交一条消息。 */
  async function makeSession(): Promise<string> {
    const created = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'build', workspacePath: workspace }),
      })
    ).json()) as { sessionId: string };
    await fetch(`${base}/api/sessions/${created.sessionId}/submit`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '你好，帮我看看知识库' }),
    });
    for (let i = 0; i < 60; i += 1) {
      const view = (await (
        await fetch(`${base}/api/sessions/${created.sessionId}`, { headers: { Authorization: auth } })
      ).json()) as { status: string; messages: unknown[] };
      if (view.status === 'idle' && view.messages.length >= 2) return created.sessionId;
      await new Promise((r) => setTimeout(r, 100));
    }
    return created.sessionId;
  }

  it('nexus kb add / list / search / sync / remove 全链路可用', async () => {
    const added = await runCli(['kb', 'add', '指南', source]);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain('已创建知识库集合');

    const listed = await runCli(['kb', 'list']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('指南');

    const searched = await runCli(['kb', 'search', '离线检索']);
    expect(searched.code).toBe(0);
    expect(searched.stdout).toContain('guide.md');

    const synced = await runCli(['kb', 'sync']);
    expect(synced.code).toBe(0);
    expect(synced.stdout).toContain('新增');
    expect(synced.stdout).toMatch(/\[kb_[a-f0-9]{12}\]/);

    const idMatch = /\[(kb_[a-f0-9]{12})\]/.exec(listed.stdout);
    expect(idMatch).toBeTruthy();
    const removed = await runCli(['kb', 'remove', idMatch?.[1] as string]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain('已删除知识库集合');
  });

  it('nexus session export 输出脱敏 Markdown，session fork 创建分支会话', async () => {
    const sessionId = await makeSession();

    const exported = await runCli(['session', 'export', sessionId]);
    expect(exported.code).toBe(0);
    expect(exported.stdout).toContain('# 会话复盘');
    expect(exported.stdout).toContain(sessionId);

    const forked = await runCli(['session', 'fork', sessionId]);
    expect(forked.code).toBe(0);
    expect(forked.stdout).toContain('已创建分支会话');
    expect(forked.stdout).toContain(sessionId);
  });

  it('nexus session export -o 写入文件', async () => {
    const sessionId = await makeSession();
    const target = path.join(workspace, 'export.md');
    const exported = await runCli(['session', 'export', sessionId, '-o', target]);
    expect(exported.code).toBe(0);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toContain('# 会话复盘');
  });
});
