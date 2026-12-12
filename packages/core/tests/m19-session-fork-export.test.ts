import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { forkSessionEvents } from '../src/session/SessionForker.js';
import { exportSessionMarkdown, sanitizeExportText } from '../src/session/SessionExporter.js';
import { FakeLlmProvider, textChunk, doneChunk, toolChunk } from './helpers/FakeLlmProvider.js';
import type { SessionEvent } from '@nexus/protocol';

/**
 * V7 M1：会话分支（Fork）与脱敏 Markdown 导出。
 *
 * 红线覆盖：全量 Fork、指定消息节点 Fork、工具调用未闭合边界安全对齐、
 * 原会话零篡改、SSH 会话属性继承、Markdown 导出结构完整性与密钥脱敏。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeHost(script?: ReturnType<typeof textChunk>[] | unknown[][]): Promise<{
  host: HarnessHost;
  workspace: string;
  provider: FakeLlmProvider;
}> {
  const stateRoot = tempDir('nexus-v7-fork-state-');
  const workspace = tempDir('nexus-v7-fork-ws-');
  const provider = new FakeLlmProvider(
    (script as unknown[][]) ?? [[textChunk('好的'), doneChunk()]],
  );
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
  });
  host.config.writeProvider({
    id: 'fake',
    name: 'Fake',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'fake-model' }],
    enabled: true,
    headers: {},
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
  });
  return { host, workspace, provider };
}

/** 读取会话日志原文（用于校验原会话零篡改）。 */
function readLog(host: HarnessHost, sessionId: string): string {
  return fs.readFileSync(
    path.join(host.stateRoot, 'sessions', sessionId, 'log.jsonl'),
    'utf8',
  );
}

describe('V7 M1：会话分叉与 Markdown 导出', () => {
  it('全量 Fork：复制全部历史，原会话日志零改动', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(session.id, '第一条消息', 'user');
    await host.runTurn(session.id, '第二条消息', 'user');

    const before = readLog(host, session.id);
    const forked = await host.forkSession(session.id);
    const after = readLog(host, session.id);

    expect(after).toBe(before);
    expect(forked.id).not.toBe(session.id);
    expect(forked.view().forkedFromSessionId).toBe(session.id);
    expect(forked.view().messages.length).toBeGreaterThanOrEqual(4);
    expect(forked.view().title).toContain('(分支)');
  });

  it('按消息序号 Fork：只保留该消息之前的历史', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(session.id, '第一轮', 'user');
    await host.runTurn(session.id, '第二轮', 'user');
    await host.runTurn(session.id, '第三轮', 'user');

    const view = session.view();
    const forked = await host.forkSession(session.id, { atMessageIndex: 2 });
    const forkedText = forked.view()
      .messages.map((m) => m.content)
      .join('\n');
    expect(forkedText).toContain('第一轮');
    expect(forkedText).not.toContain('第三轮');
    expect(forked.view().messages.length).toBeLessThan(view.messages.length);
  });

  it('分叉点越界时给出明确错误', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(session.id, '唯一一条', 'user');
    await expect(host.forkSession(session.id, { atMessageIndex: 99 })).rejects.toThrow(
      /分叉消息序号越界/,
    );
    await expect(host.forkSession(session.id, { atEventSeq: 9999 })).rejects.toThrow(
      /分叉点事件不存在/,
    );
  });

  it('工具调用未闭合时自动向后对齐到安全边界（不留悬空 toolCalls）', async () => {
    const { host, workspace } = await makeHost([
      [
        toolChunk('call_1', 'read_file', { path: 'a.txt' }),
        doneChunk(),
      ],
      [textChunk('读完了'), doneChunk()],
    ]);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(session.id, '读个文件', 'user');
    await host.runTurn(session.id, '继续', 'user');

    const forked = await host.forkSession(session.id);
    const events = forked.events;
    // 每个 assistant.toolCalls 都必须有对应的 tool/result
    const resultIds = new Set(
      events.filter((e) => e.type === 'tool/result').map((e) => (e as { callId: string }).callId),
    );
    for (const event of events) {
      if (event.type !== 'assistant/message') continue;
      for (const call of event.toolCalls) {
        expect(resultIds.has(call.id)).toBe(true);
      }
    }
  });

  it('源事件里存在悬空工具调用时，分叉结果自动剥离未完成尾部', () => {
    const base = {
      seq: 1,
      timestamp: '2026-01-01T00:00:00.000Z',
      id: 'e1',
    };
    const events = [
      { ...base, type: 'session/created', mode: 'chat', workspacePath: '/tmp/ws' },
      {
        ...base,
        seq: 2,
        id: 'e2',
        type: 'user/message',
        content: '你好',
        source: 'user',
        attachments: [],
      },
      {
        ...base,
        seq: 3,
        id: 'e3',
        type: 'assistant/message',
        content: '',
        toolCalls: [{ id: 'call_x', name: 'read_file', args: {} }],
      },
    ] as unknown as SessionEvent[];

    const forked = forkSessionEvents(events, { sourceSessionId: 'src-1' });
    const assistant = forked.events.find((e) => e.type === 'assistant/message');
    expect(assistant && assistant.type === 'assistant/message' ? assistant.toolCalls.length : -1).toBe(0);
    expect(forked.strippedToolCalls).toBe(1);
    // seq 重新连续编号
    expect(forked.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('分叉保留 SSH 会话属性（工作区与执行环境）', async () => {
    const { host, workspace } = await makeHost();
    host.config.upsertSshProfile({
      id: 'prod',
      name: 'Prod',
      host: 'example.com',
      port: 22,
      username: 'deploy',
      authMode: 'agent',
      defaultWorkspacePath: '/srv/app',
    });
    const session = await host.createSession({
      mode: 'build',
      workspacePath: '/srv/app',
      title: 'SSH 主机',
      environment: { kind: 'ssh', profileId: 'prod' },
    });
    const forked = await host.forkSession(session.id);
    expect(forked.view().environment.kind).toBe('ssh');
    expect(forked.view().workspacePath).toBe('/srv/app');
    expect(forked.view().mode).toBe(session.view().mode);
    expect(workspace).toBeTruthy();
  });

  it('/fork 与 /export 斜杠命令可用', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(session.id, '聊两句', 'user');

    const forkCommand = host.commands.get('fork');
    expect(forkCommand).toBeTruthy();
    const forked = await forkCommand!.execute({ session, host, args: '' });
    expect(forked.message).toContain('已创建分支会话');

    const exportCommand = host.commands.get('export');
    expect(exportCommand).toBeTruthy();
    const exported = await exportCommand!.execute({ session, host, args: '' });
    expect(exported.message).toContain('# 会话复盘');
    expect(exported.message).toContain(session.id);
  });

  it('Markdown 导出结构完整：标题 / ID / 工作区 / 模型 / 对话 / 工具折叠', async () => {
    const { host, workspace } = await makeHost([
      [toolChunk('call_1', 'read_file', { path: 'a.txt' }), doneChunk()],
      [textChunk('读完了'), doneChunk()],
    ]);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '请读文件', 'user');

    const markdown = await host.exportSessionMarkdown(session.id);
    expect(markdown).toContain('# 会话复盘');
    expect(markdown).toContain(`会话 ID：\`${session.id}\``);
    expect(markdown).toContain('工作区');
    expect(markdown).toContain('模型');
    expect(markdown).toContain('导出时间');
    expect(markdown).toContain('### 👤 用户');
    expect(markdown).toContain('### 🤖 助手');
    expect(markdown).toContain('<details><summary>🔧 工具调用：read_file');
    expect(markdown).toContain('</details>');
  });

  it('导出内容脱敏：API Key / Bearer 令牌 / nx1 密文 / PEM 私钥全部屏蔽', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.runTurn(
      session.id,
      '我的密钥是 sk-abcdefghijklmnopqrstuvwx，token 是 Bearer abcdefghijklmnop，密文 nx1:aGVsbG8gd29ybGQ=',
      'user',
    );

    const markdown = await host.exportSessionMarkdown(session.id);
    expect(markdown).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(markdown).not.toContain('Bearer abcdefghijklmnop');
    expect(markdown).not.toContain('nx1:aGVsbG8gd29ybGQ=');
    expect(markdown).toContain('[REDACTED]');
  });

  it('导出脱敏：工具调用参数里的密钥同样被屏蔽', async () => {
    const { host, workspace } = await makeHost([
      [
        toolChunk('call_1', 'bash_tool', {
          cmd: 'curl -H "Authorization: Bearer abcdefghijklmnop" https://api.example.com',
          key: 'sk-abcdefghijklmnopqrstuvwx',
          secret: 'nx1:aGVsbG8gd29ybGQ=',
        }),
        doneChunk(),
      ],
      [textChunk('执行完了'), doneChunk()],
    ]);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '跑个命令', 'user');

    const markdown = await host.exportSessionMarkdown(session.id);
    expect(markdown).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(markdown).not.toContain('Bearer abcdefghijklmnop');
    expect(markdown).not.toContain('nx1:aGVsbG8gd29ybGQ=');
    expect(markdown).toContain('[REDACTED]');
  });

  it('sanitizeExportText：PEM 私钥块整体屏蔽', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAsecretkeymaterial',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const sanitized = sanitizeExportText(`前面\n${pem}\n后面`);
    expect(sanitized).not.toContain('MIIEowIBAAKCAQEAsecretkeymaterial');
    expect(sanitized).toContain('[REDACTED]');
    expect(sanitized).toContain('前面');
    expect(sanitized).toContain('后面');
  });
});
