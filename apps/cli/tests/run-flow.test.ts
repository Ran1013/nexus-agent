import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');
const mockScript = path.resolve(__dirname, 'fixtures/mockOpenAiServer.mjs');
let mockServer: ReturnType<typeof spawn>;
let mockPort = 0;
let stateRoot: string;

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        env: { ...process.env, NEXUS_HOME: stateRoot, ...env },
        timeout: 60_000,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: number }).code === 'number' ? (err as { code: number }).code : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

describe('CLI 单次执行（真实守护进程 + mock 模型）', () => {
  beforeAll(async () => {
    mockServer = spawn(process.execPath, [mockScript], {
      env: { ...process.env, MOCK_PORT: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // 读取 mock 服务实际监听端口（随机端口，避免与其它进程冲突）
    mockPort = await new Promise<number>((resolve, reject) => {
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

    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-run-'));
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
  });

  afterAll(async () => {
    await runCli(['daemon', 'stop']);
    mockServer?.kill();
  });

  it('nexus run 自动拉起守护进程并流式输出模型回复', async () => {
    const result = await runCli(['run', '你好']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('你好，');
    expect(result.stdout).toContain('我是本地 mock 模型。');
  });

  it('守护进程运行状态可查询，且 daemon.json 权限为 0600', async () => {
    const status = await runCli(['daemon', 'status']);
    expect(status.stdout).toContain('守护进程运行中');
    const info = JSON.parse(fs.readFileSync(path.join(stateRoot, 'daemon.json'), 'utf8')) as {
      port: number;
      token: string;
    };
    expect(info.port).toBeGreaterThan(0);
    expect(info.token).toHaveLength(48);
    const stat = fs.statSync(path.join(stateRoot, 'daemon.json'));
    expect(stat.mode & 0o777).toBe(0o600);
  });
});
