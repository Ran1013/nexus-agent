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

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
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

/**
 * 启动交互式 TUI，按顺序写入若干行输入，收集输出直到出现期望文本。
 */
function runInteractive(
  lines: { text: string; delayMs: number }[],
  expectText: string,
  timeoutMs = 30_000,
): Promise<{ stdout: string; matched: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, '--state-root', stateRoot], {
      env: { ...process.env, NEXUS_HOME: stateRoot },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let matched = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!matched && stdout.includes(expectText)) matched = true;
    });

    // 依次写入输入
    let index = 0;
    const writeNext = (): void => {
      if (index >= lines.length) return;
      const line = lines[index]!;
      index += 1;
      setTimeout(() => {
        child.stdin.write(`${line.text}\n`);
        writeNext();
      }, line.delayMs);
    };
    writeNext();

    const poll = setInterval(() => {
      if (matched) {
        clearInterval(poll);
        clearTimeout(timer);
        child.kill('SIGKILL');
        resolve({ stdout, matched: true });
      }
    }, 100);

    child.on('close', () => {
      clearInterval(poll);
      clearTimeout(timer);
      resolve({ stdout, matched });
    });
  });
}

describe('CLI 交互式 TUI：/new 后自动重连新会话 SSE', () => {
  beforeAll(async () => {
    mockServer = spawn(process.execPath, [mockScript], {
      env: { ...process.env, MOCK_PORT: '0' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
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

    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-tui-'));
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

  it('M0 /new 之后新会话仍能收到流式输出（无需重启）', async () => {
    const result = await runInteractive(
      [
        { text: '/new', delayMs: 1500 },
        { text: '你好', delayMs: 1500 },
      ],
      '我是本地 mock 模型。',
    );
    expect(result.matched).toBe(true);
    expect(result.stdout).toContain('已切换到新会话');
  });
});
