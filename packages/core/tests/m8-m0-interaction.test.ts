import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '../src/llm/types.js';
import { doneChunk, textChunk } from './helpers/FakeLlmProvider.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

class RecordingProvider implements LlmProvider {
  readonly id = 'recording';
  readonly requests: LlmStreamRequest[] = [];
  async *streamChat(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req);
    yield textChunk('好的，我先只读探索');
    yield doneChunk();
  }
}

describe('M0 交互瑕疵修复：/plan 只产生一条用户消息气泡', () => {
  it('/plan <任务> 在日志里只留一条用户消息，且规划模式约束生效', async () => {
    const stateRoot = tempDir('nexus-m0-state-');
    const workspace = tempDir('nexus-m0-ws-');
    const provider = new RecordingProvider();
    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider,
    });
    host.config.writeSettings({
      defaultProviderId: 'recording',
      defaultModelId: 'recording-model',
      defaultPermissionPreset: 'workspace-write',
      defaultMaxRounds: 5,
    });
    host.config.writeProvider({
      id: 'recording',
      name: 'Recording',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'recording-model' }],
      enabled: true,
      headers: {},
    });

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '/plan 修复登录超时问题');
    await waitFor(() => session.events.some((e) => e.type === 'assistant/message'));

    const userMessages = session.events.filter((e) => e.type === 'user/message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]?.content).toContain('修复登录超时问题');

    // 规划模式约束必须 100% 生效（写操作被网关拦截 + 系统提示词声明）
    expect(session.planMode).toBe('plan');
    const system = provider.requests[0]?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(system).toContain('/plan 规划模式');
    expect(system).toContain('plan_submit');
  });
});
