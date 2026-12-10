import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { deriveModelMessages } from '../src/session/SessionProjector.js';
import { FakeLlmProvider, doneChunk, textChunk, toolChunk } from './helpers/FakeLlmProvider.js';

function tempStateRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m2-state-'));
}

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-m2-ws-'));
}

async function makeHost(stateRoot: string, workspace: string, provider: FakeLlmProvider) {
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
    models: [{ id: 'fake-model', name: 'Fake Model' }],
    enabled: true,
    headers: {},
  });
  return host;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('AgentLoop 多步闭环', () => {
  it('用户提问 -> glob_search -> read_file -> edit_file -> 汇总回复', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();
    fs.writeFileSync(path.join(workspace, 'a.ts'), 'const x = 1;\n');

    const provider = new FakeLlmProvider([
      [textChunk('我先看看文件'), toolChunk('c1', 'glob_search', { pattern: '**/*.ts' }), doneChunk()],
      [toolChunk('c2', 'read_file', { path: 'a.ts' }), doneChunk()],
      [toolChunk('c3', 'edit_file', { path: 'a.ts', oldString: 'const x = 1;', newString: 'const x = 2;' }), doneChunk()],
      [textChunk('已完成修改'), doneChunk()],
    ]);

    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '帮我把 x 改成 2');

    await waitFor(() => {
      const events = session.events;
      const last = events[events.length - 1];
      return last?.type === 'turn/end';
    });

    expect(fs.readFileSync(path.join(workspace, 'a.ts'), 'utf8')).toBe('const x = 2;\n');
    const view = session.view();
    const assistantMessages = view.messages.filter((m) => m.role === 'assistant');
    expect(assistantMessages.length).toBeGreaterThanOrEqual(4);
    const toolNames = assistantMessages.flatMap((m) => m.toolSteps.map((s) => s.name));
    expect(toolNames).toContain('glob_search');
    expect(toolNames).toContain('read_file');
    expect(toolNames).toContain('edit_file');
    expect(assistantMessages.at(-1)?.content).toContain('已完成修改');
    expect(view.status).toBe('idle');
  });

  it('重启后从 log.jsonl 完整恢复会话并可继续对话', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();
    fs.writeFileSync(path.join(workspace, 'a.ts'), 'hello\n');

    const provider = new FakeLlmProvider([[textChunk('第一次回答'), doneChunk()]]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '第一次提问');
    await waitFor(() => session.events.at(-1)?.type === 'turn/end');

    // 重新构造宿主（模拟守护进程重启）
    const provider2 = new FakeLlmProvider([[textChunk('第二次回答'), doneChunk()]]);
    const restarted = await makeHost(stateRoot, workspace, provider2);
    const sessions = restarted.listSessions();
    expect(sessions).toHaveLength(1);
    const recovered = sessions[0]!;
    expect(recovered.messages.some((m) => m.content.includes('第一次回答'))).toBe(true);

    await restarted.submit(recovered.sessionId, '第二次提问');
    await waitFor(() => {
      const s = restarted.getSession(recovered.sessionId);
      return s?.events.filter((e) => e.type === 'turn/end').length === 2;
    });
    const view = restarted.getSession(recovered.sessionId)!.view();
    expect(view.messages.some((m) => m.content.includes('第二次回答'))).toBe(true);
    // 模型看到的上下文包含第一次的历史
    const msgs = deriveModelMessages(restarted.getSession(recovered.sessionId)!.events);
    expect(msgs.some((m) => m.content.includes('第一次回答'))).toBe(true);
  });

  it('/compact 压缩后历史被摘要替代，且新消息正常继续', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();
    const provider = new FakeLlmProvider([
      [textChunk('早期回答'), doneChunk()],
      [textChunk('这是压缩后的摘要'), doneChunk()],
      [textChunk('压缩后的新回答'), doneChunk()],
    ]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '早期问题');
    await waitFor(() => session.events.at(-1)?.type === 'turn/end');

    await host.submit(session.id, '/compact');
    await waitFor(() =>
      session.events.some((e) => e.type === 'context/compacted'),
    );

    const msgs = deriveModelMessages(session.events);
    const joined = msgs.map((m) => m.content).join('|');
    expect(joined).toContain('这是压缩后的摘要');
    expect(joined).not.toContain('早期回答');
  });

  it('斜杠命令 /permissions 与 /model 生效并落盘', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();
    const provider = new FakeLlmProvider([[textChunk('ok'), doneChunk()]]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await host.submit(session.id, '/permissions read-only');
    await waitFor(() => session.events.at(-1)?.type === 'turn/end');
    expect(session.permissionPreset).toBe('read-only');

    await host.submit(session.id, '/model fake/fake-model');
    await waitFor(
      () => session.events.filter((e) => e.type === 'turn/end').length >= 2,
    );
    expect(session.modelId).toBe('fake-model');
  });

  it('P0-5 轮次取消后不留下缺少 tool 结果的 toolCalls，且下一轮可正常执行', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();

    let hostRef: HarnessHost | null = null;
    let sessionId = '';
    let callCount = 0;

    // 模型先给出一个工具调用，随后立刻取消当前轮次
    const provider = {
      id: 'cancelling',
      async *streamChat(_req: { messages: { role: string; content: string }[] }) {
        callCount += 1;
        if (callCount === 1) {
          yield { type: 'tool_call' as const, id: 'c1', name: 'glob_search', args: { pattern: '*.ts' } };
          await hostRef?.stopSession(sessionId);
          yield { type: 'done' as const, stopReason: 'tool_use' as const };
          return;
        }
        yield { type: 'text' as const, text: '下一轮正常回复' };
        yield { type: 'done' as const, stopReason: 'stop' as const };
      },
    };

    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider as never,
    });
    hostRef = host;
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

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    sessionId = session.id;
    await host.submit(session.id, '先调用工具');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    // 不变量：每个 assistant.toolCalls[i].id 都有对应的 tool 结果消息
    const messages = deriveModelMessages(session.events);
    const toolIds = new Set(
      messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId),
    );
    const assistantToolCalls = messages.flatMap((m) => m.toolCalls ?? []);
    expect(assistantToolCalls.length).toBeGreaterThan(0);
    for (const call of assistantToolCalls) {
      expect(toolIds.has(call.id)).toBe(true);
    }

    // 紧接着发起下一轮必须能正常成功
    await host.submit(session.id, '继续');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 2);
    const lastTurn = [...session.events].reverse().find((e) => e.type === 'turn/end');
    expect(lastTurn && 'reason' in lastTurn ? lastTurn.reason : null).toBe('completed');
    expect(session.events.some((e) => e.type === 'assistant/message' && e.content === '下一轮正常回复')).toBe(
      true,
    );
  });

  it('步数预算耗尽时以 budget_exhausted 结束', async () => {
    const stateRoot = tempStateRoot();
    const workspace = tempWorkspace();
    const provider = new FakeLlmProvider([]);
    for (let i = 0; i < 30; i += 1) {
      provider.push([toolChunk(`c${i}`, 'glob_search', { pattern: '*.none' }), doneChunk()]);
    }
    const host = await makeHost(stateRoot, workspace, provider);
    host.config.writeSettings({ stepBudget: 3 });
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '一直调用');
    await waitFor(() => session.events.at(-1)?.type === 'turn/end');
    const last = session.events.at(-1);
    expect(last?.type === 'turn/end' ? last.reason : null).toBe('budget_exhausted');
  });
});
