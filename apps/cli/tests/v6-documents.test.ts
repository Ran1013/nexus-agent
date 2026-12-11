import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const cliPath = path.resolve(__dirname, '../dist/index.js');
const mockScript = path.resolve(__dirname, 'fixtures/mockVisionServer.mjs');

/** 构造一个最小可用的 PDF（真实 `%PDF-` 魔数 + 未压缩内容流）。 */
function pdfBytes(text: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const pdf =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n' +
    `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n` +
    'trailer\n<< /Root 1 0 R >>\n%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

describe('V6：CLI run -f/--file 传入文档附件（真实守护进程 + mock 模型）', () => {
  let mockServer: ReturnType<typeof spawn>;
  let stateRoot: string;
  let workspace: string;
  let recordFile: string;
  let sampleMd: string;
  let samplePdf: string;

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
      fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-doc-rec-')),
      'requests.jsonl',
    );
    mockServer = spawn(process.execPath, [mockScript], {
      env: { ...process.env, MOCK_PORT: '0', MOCK_RECORD: recordFile },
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

    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-doc-state-'));
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cli-doc-ws-'));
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

    sampleMd = path.join(workspace, 'sample.md');
    samplePdf = path.join(workspace, 'sample.pdf');
    fs.writeFileSync(sampleMd, '# 季度总结\n\n营收同比增长 12%。\n', 'utf8');
    fs.writeFileSync(samplePdf, pdfBytes('PDF body line'));
  });

  afterAll(async () => {
    await runCli(['daemon', 'stop']);
    mockServer?.kill();
  });

  it('run -f 传入两个文档：退出码 0，模型收到文档正文', async () => {
    const result = await runCli(['run', '-f', sampleMd, '-f', samplePdf, '总结这两份文件']);
    expect(result.stderr).not.toContain('最多携带');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('收到');

    const raw = fs.readFileSync(recordFile, 'utf8');
    const requests = raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { messages?: { role: string; content: unknown }[] });
    expect(requests.length).toBeGreaterThan(0);

    const userMessage = requests
      .flatMap((r) => r.messages ?? [])
      .find((m) => m.role === 'user');
    const content = String(userMessage?.content ?? '');
    expect(content).toContain('<nexus_attachment');
    expect(content).toContain('营收同比增长 12%');
    expect(content).toContain('PDF body line');
  });

  it('上传的文档落在附件仓库里，且提取文本权限为 0600', async () => {
    const attachmentsDir = path.join(stateRoot, 'attachments');
    expect(fs.existsSync(attachmentsDir)).toBe(true);
    const months = fs.readdirSync(attachmentsDir);
    expect(months.length).toBeGreaterThan(0);
    const monthDir = path.join(attachmentsDir, months[0] as string);
    const txtFiles = fs.readdirSync(monthDir).filter((f) => f.endsWith('.txt'));
    expect(txtFiles.length).toBeGreaterThan(0);
    for (const file of txtFiles) {
      const mode = fs.statSync(path.join(monthDir, file)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('daemon stop 后守护进程彻底退出（零残留）', async () => {
    const result = await runCli(['daemon', 'stop']);
    expect(result.code).toBe(0);
    const connectionFile = path.join(stateRoot, 'daemon.json');
    if (fs.existsSync(connectionFile)) {
      const info = JSON.parse(fs.readFileSync(connectionFile, 'utf8')) as { pid?: number };
      if (info.pid) {
        expect(() => process.kill(info.pid, 0)).toThrow();
      }
    }
  });

  it('uploadLocalFiles：文件不存在时给出明确错误', async () => {
    const { uploadLocalFiles } = await import('../dist/files.js');
    const client = { uploadAttachment: async () => ({ id: 'x' }) } as never;
    await expect(
      uploadLocalFiles(client, path.join(workspace, 'not-exists.md')),
    ).rejects.toThrow(/文件不存在或不可读/);
  });

  it('uploadLocalFiles：按扩展名推断文档 MIME', async () => {
    const { guessDocumentMime } = await import('../dist/files.js');
    expect(guessDocumentMime('a.pdf')).toBe('application/pdf');
    expect(guessDocumentMime('a.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(guessDocumentMime('a.xlsx')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(guessDocumentMime('a.csv')).toBe('text/csv');
    expect(guessDocumentMime('a.md')).toBe('text/markdown');
    expect(guessDocumentMime('a.json')).toBe('application/json');
    expect(guessDocumentMime('a.txt')).toBe('text/plain');
    expect(guessDocumentMime('a.unknown')).toBe('text/plain');
  });
});
