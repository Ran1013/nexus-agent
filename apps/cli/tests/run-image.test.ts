import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');
const mockScript = path.resolve(__dirname, 'fixtures/mockVisionServer.mjs');

/** 构造一个 24 字节的合法 PNG（IHDR 宽高可读）。 */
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

describe('V3 一审 P0-3：CLI run --image 可重复指定（真实守护进程 + 视觉 mock 模型）', () => {
  let mockServer: ReturnType<typeof spawn>;
  let stateRoot: string;
  let workspace: string;
  let recordFile: string;
  let png1: string;
  let png2: string;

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
    recordFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-img-rec-')),
      'requests.jsonl',
    );
    mockServer = spawn(process.execPath, [mockScript], {
      env: { ...process.env, MOCK_PORT: '0', MOCK_RECORD: recordFile },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const mockPort = await new Promise<number>((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('mock 视觉模型服务启动超时')), 15_000);
      mockServer.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = /PORT=(\d+)/.exec(buffer);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });

    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-img-state-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-img-ws-'));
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
            models: [{ id: 'mock-model', name: 'Mock Model', supportsVision: true }],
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

    png1 = path.join(workspace, 'one.png');
    png2 = path.join(workspace, 'two.png');
    fs.writeFileSync(png1, pngBytes(12, 6));
    fs.writeFileSync(png2, pngBytes(20, 10));
  });

  afterAll(async () => {
    await runCli(['daemon', 'stop']);
    mockServer?.kill();
  });

  it('两个 -i 参数被正确收集为两张图片，模型收到 2 个 image_url 块', async () => {
    const result = await runCli(['run', '-i', png1, '-i', png2, '请描述这两张图']);
    expect(result.stderr).not.toContain('最多携带');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('两张图片。');

    // 读取 mock 模型收到的请求，断言用户消息里有 2 个 image_url 块
    const raw = fs.readFileSync(recordFile, 'utf8');
    const requests = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { messages?: { role: string; content: unknown }[] });
    expect(requests.length).toBeGreaterThan(0);

    const userMessage = requests
      .flatMap((r) => r.messages ?? [])
      .find((m) => m.role === 'user' && Array.isArray(m.content));
    expect(userMessage).toBeTruthy();
    const parts = userMessage?.content as { type: string; image_url?: { url: string } }[];
    const imageParts = parts.filter((p) => p.type === 'image_url');
    expect(imageParts).toHaveLength(2);
    for (const part of imageParts) {
      expect(String(part.image_url?.url ?? '')).toMatch(/^data:image\/png;base64,/);
    }
  });

  it('uploadLocalImages 传入单个字符串时被归一为单元素数组', async () => {
    const { uploadLocalImages } = await import('../dist/images.js');
    const uploaded: string[] = [];
    const client = {
      uploadAttachment: async (payload: { name: string; mime?: string; base64: string }) => {
        uploaded.push(payload.name);
        return {
          id: `att_202601_${String(uploaded.length).padStart(12, '0')}`,
          name: payload.name,
          mime: 'image/png',
          size: 1,
          sha256: '',
          createdAt: '',
          relPath: '',
        };
      },
    } as never;

    // 单个字符串：绝不能被当成「每个字符一张图」
    const ids = await uploadLocalImages(client, png1);
    expect(ids).toHaveLength(1);
    expect(uploaded).toEqual(['one.png']);

    // 路径字符串长度 > 4 时也绝不能报「最多携带 4 张图片」
    const longPath = path.join(workspace, 'a-very-long-image-file-name.png');
    fs.writeFileSync(longPath, pngBytes(8, 8));
    await expect(uploadLocalImages(client, longPath)).resolves.toHaveLength(1);
  });
});
