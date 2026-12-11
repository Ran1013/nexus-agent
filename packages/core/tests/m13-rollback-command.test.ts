import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { FakeLlmProvider } from './helpers/FakeLlmProvider.js';

/**
 * V4 `/rollback` 斜杠命令端到端测试。
 *
 * 全部在 `os.tmpdir()` 隔离的 stateRoot 上运行，测试退出后零残留。
 */
function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeHost(): Promise<{ host: HarnessHost; workspace: string }> {
  const stateRoot = tempDir('nexus-v4-rollback-state-');
  const workspace = tempDir('nexus-v4-rollback-ws-');
  const provider = new FakeLlmProvider([[{ type: 'text', text: '好的' }, { type: 'done', stopReason: 'stop' }]]);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
  });
  host.config.writeSettings({
    defaultProviderId: 'fake',
    defaultModelId: 'fake-model',
    defaultPermissionPreset: 'workspace-write',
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
  return { host, workspace };
}

describe('V4 /rollback 斜杠命令', () => {
  it('内核注册了 /rollback 命令', async () => {
    const { host } = await makeHost();
    expect(host.commands.get('rollback')).toBeTruthy();
  });

  it('无检查点时给出友好提示', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const command = host.commands.get('rollback');
    const result = await command!.execute({ session, host, args: '' });
    expect(result.handled).toBe(true);
    expect(result.message).toContain('还没有任何检查点');
  });

  it('列出检查点并支持 diff 预览与整轮回滚', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    fs.writeFileSync(path.join(workspace, 'a.txt'), 'v1\n');
    const checkpointId = await host.checkpoints.ensureLocalTurnCheckpoint({
      session,
      turnId: 'turn-cmd',
      triggerTool: 'write_file',
      reason: '/rollback 命令测试',
      workspaceRoot: workspace,
    });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'v2\n');

    const command = host.commands.get('rollback');

    // 列表
    const listed = await command!.execute({ session, host, args: '' });
    expect(listed.message).toContain('1 个检查点');
    expect(listed.message).toContain('write_file');

    // diff 预览
    const diffed = await command!.execute({ session, host, args: `diff ${checkpointId}` });
    expect(diffed.message).toContain('回滚预览');
    expect(diffed.message).toContain('a.txt');

    // 整轮回滚
    const rolled = await command!.execute({ session, host, args: checkpointId as string });
    expect(rolled.message).toContain('已回滚到检查点');
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('v1\n');
  });

  it('支持按序号回滚与单文件回滚', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a-original');
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'b-original');
    await host.checkpoints.ensureLocalTurnCheckpoint({
      session,
      turnId: 'turn-cmd2',
      triggerTool: 'write_file',
      reason: '/rollback 单文件测试',
      workspaceRoot: workspace,
    });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a-changed');
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'b-changed');

    const command = host.commands.get('rollback');
    // 序号 1 = 最早的检查点
    const rolled = await command!.execute({ session, host, args: '1 a.txt' });
    expect(rolled.message).toContain('已回滚到检查点');
    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('a-original');
    expect(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8')).toBe('b-changed');
  });

  it('回滚后历史对话不被删除，且模型上下文收到系统通知', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await session.append({ type: 'user/message', content: '帮我改一下', source: 'user' });

    fs.writeFileSync(path.join(workspace, 'a.txt'), 'v1\n');
    await host.checkpoints.ensureLocalTurnCheckpoint({
      session,
      turnId: 'turn-cmd3',
      triggerTool: 'write_file',
      reason: '/rollback 对话保留测试',
      workspaceRoot: workspace,
    });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'v2\n');

    const command = host.commands.get('rollback');
    const list = await host.checkpoints.listCheckpoints(session.id);
    await command!.execute({ session, host, args: list[0]?.id as string });

    // 历史对话仍在
    const userMessages = session.events.filter((e) => e.type === 'user/message');
    expect(userMessages.length).toBeGreaterThan(0);

    // 模型上下文收到系统通知
    const { deriveModelMessages } = await import('../src/session/SessionProjector.js');
    const messages = deriveModelMessages(session.events);
    expect(messages.some((m) => m.content.includes('[系统通知]'))).toBe(true);
  });
});
