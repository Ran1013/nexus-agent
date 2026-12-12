import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { spawnSubagentTool } from '../src/tools/builtin/spawnSubagentTool.js';
import { subagentControlTools } from '../src/tools/builtin/subagentControlTools.js';
import {
  RoutingLlmProvider,
  doneChunk,
  lastUserText,
  textChunk,
  toolChunk,
} from './helpers/FakeLlmProvider.js';
import type { LlmProvider, LlmStreamChunk, LlmStreamRequest } from '../src/llm/types.js';

/**
 * V9 M2：后台并行子任务与子任务看板内核。
 *
 * 全部离线：模型走假 Provider，绝不访问公网。
 */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeHost(
  stateRoot: string,
  workspace: string,
  provider: RoutingLlmProvider,
): Promise<HarnessHost> {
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
  return host;
}

/**
 * 慢速假模型：子 Agent 场景下持续输出文本，
 * 便于在流式过程中触发单任务取消。
 */
class SlowProvider implements LlmProvider {
  readonly id = 'slow';

  async *streamChat(req: LlmStreamRequest, signal: AbortSignal): AsyncIterable<LlmStreamChunk> {
    const role = lastUserText(req);
    if (role.includes('职责：')) {
      for (let i = 0; i < 200; i += 1) {
        if (signal.aborted) return;
        yield textChunk(`进度 ${i}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      yield textChunk('慢任务结论');
      yield doneChunk();
      return;
    }
    yield textChunk('快任务结论');
    yield doneChunk();
  }
}

/** 构造一个「先调工具再总结」的假模型。 */
function scriptedProvider(
  onCall: (role: string) => void = () => undefined,
): RoutingLlmProvider {
  return new RoutingLlmProvider((req) => {
    const role = lastUserText(req);
    const match = /职责：(.+)/.exec(role);
    const label = match?.[1]?.split('\n')[0] ?? '子任务';
    onCall(label);
    return [toolChunk('c1', 'read_file', { path: 'README.md' }), doneChunk('tool_use')];
  });
}

describe('V9 M2：后台派发与子任务索引', () => {
  it('background 派发立即返回子任务 id，不阻塞父调用', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state-');
    const workspace = tempDir('nexus-v9-sub-ws-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const registry = new ToolRegistry();
    registry.register(spawnSubagentTool);
    const ctx = {
      session,
      subagents: host.subagents,
      sessionId: session.id,
      depth: 0,
    } as never;

    const result = await registry.execute(
      'spawn_subagent',
      { tasks: [{ role: '调研', prompt: '看看代码' }], background: true },
      ctx,
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('后台派发');
    expect(String((result.metadata?.['subSessionIds'] as string[])?.length)).toBe('1');
  });

  it('后台子任务会写入 index.json（0600 权限）', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state2-');
    const workspace = tempDir('nexus-v9-sub-ws2-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const dispatches = await host.subagents.spawnBackground(
      session,
      [{ role: '调研', prompt: '看看代码' }],
      0,
    );
    expect(dispatches.length).toBe(1);

    const indexFile = path.join(stateRoot, 'sessions', session.id, 'subagents', 'index.json');
    await waitFor(() => fs.existsSync(indexFile));
    const stat = fs.statSync(indexFile);
    expect(stat.mode & 0o777).toBe(0o600);

    await waitFor(async () => true);
    const records = await host.subagents.listSubagents(session.id);
    expect(records.length).toBe(1);
    expect(records[0]?.role).toBe('调研');
    expect(records[0]?.background).toBe(true);
  });

  it('后台子任务跑完后状态变为 completed 且写入摘要', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state3-');
    const workspace = tempDir('nexus-v9-sub-ws3-');
    const provider = new RoutingLlmProvider((req) => {
      const role = lastUserText(req);
      if (role.includes('职责：')) {
        return [textChunk('调研结论：代码结构清晰'), doneChunk()];
      }
      return [textChunk('主结论'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const dispatches = await host.subagents.spawnBackground(
      session,
      [{ role: '调研', prompt: '看看代码' }],
      0,
    );
    const subId = dispatches[0]?.subSessionId as string;
    await waitFor(async () => {
      const records = await host.subagents.listSubagents(session.id);
      return records.find((r) => r.subSessionId === subId)?.status === 'completed';
    });
    const records = await host.subagents.listSubagents(session.id);
    const record = records.find((r) => r.subSessionId === subId);
    expect(record?.summary).toContain('调研结论');
    expect(record?.finishedAt).not.toBeNull();
  });

  it('单任务取消只影响被取消的那个子任务', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state4-');
    const workspace = tempDir('nexus-v9-sub-ws4-');
    const provider = new SlowProvider();
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const dispatches = await host.subagents.spawnBackground(
      session,
      [
        { role: '慢任务', prompt: '慢慢做' },
        { role: '快任务', prompt: '快点做' },
      ],
      0,
    );
    const slow = dispatches.find((d) => d.role === '慢任务');
    const fast = dispatches.find((d) => d.role === '快任务');
    expect(slow).toBeDefined();
    expect(fast).toBeDefined();

    await waitFor(() => host.subagents.activeCount > 0);
    const cancelled = host.subagents.cancel(session.id, slow!.subSessionId);
    expect(cancelled).toBe(true);

    await waitFor(async () => {
      const records = await host.subagents.listSubagents(session.id);
      return records.find((r) => r.subSessionId === fast!.subSessionId)?.status === 'completed';
    });
    const records = await host.subagents.listSubagents(session.id);
    expect(records.find((r) => r.subSessionId === slow!.subSessionId)?.status).toBe('cancelled');
    expect(records.find((r) => r.subSessionId === fast!.subSessionId)?.status).toBe('completed');
  });

  it('取消不存在的子任务返回 false', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state5-');
    const workspace = tempDir('nexus-v9-sub-ws5-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');
    expect(host.subagents.cancel(session.id, 'not-exist')).toBe(false);
  });

  it('子任务进度事件写入父会话日志', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state6-');
    const workspace = tempDir('nexus-v9-sub-ws6-');
    const provider = new RoutingLlmProvider((req) => {
      const role = lastUserText(req);
      if (role.includes('职责：')) {
        return [toolChunk('c1', 'read_file', { path: 'README.md' }), doneChunk('tool_use')];
      }
      return [textChunk('主结论'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const dispatches = await host.subagents.spawnBackground(
      session,
      [{ role: '调研', prompt: '看看代码' }],
      0,
    );
    const subId = dispatches[0]?.subSessionId as string;
    await waitFor(async () => {
      const records = await host.subagents.listSubagents(session.id);
      return records.find((r) => r.subSessionId === subId)?.status === 'completed';
    });
    const progress = session.events.filter((e) => e.type === 'subagent/progress');
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[0]?.subSessionId).toBe(subId);
  });

  it('守护进程重启后遗留的 running 状态收敛为 cancelled', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state7-');
    const workspace = tempDir('nexus-v9-sub-ws7-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const indexFile = path.join(stateRoot, 'sessions', session.id, 'subagents', 'index.json');
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        records: [
          {
            subSessionId: 'ghost-sub',
            parentSessionId: session.id,
            role: '遗留任务',
            mode: 'read-only',
            status: 'running',
            background: true,
            prompt: 'x',
            summary: '',
            error: null,
            worktreePath: null,
            diffStat: null,
            worktreeCleaned: false,
            latestStep: '执行中',
            stepCount: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: null,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const restarted = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => scriptedProvider(),
    });
    const records = await restarted.subagents.listSubagents(session.id);
    expect(records.find((r) => r.subSessionId === 'ghost-sub')?.status).toBe('cancelled');
  });
});

describe('V9 M2：子任务控制工具', () => {
  it('subagent_status 返回全部子任务状态', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state8-');
    const workspace = tempDir('nexus-v9-sub-ws8-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');
    await host.subagents.spawnBackground(session, [{ role: '调研', prompt: '看看代码' }], 0);

    const registry = new ToolRegistry();
    for (const tool of subagentControlTools()) registry.register(tool);
    const ctx = { session, subagents: host.subagents, sessionId: session.id } as never;
    const result = await registry.execute('subagent_status', {}, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('调研');
  });

  it('subagent_status 查不到子任务时给出明确提示', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state9-');
    const workspace = tempDir('nexus-v9-sub-ws9-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const registry = new ToolRegistry();
    for (const tool of subagentControlTools()) registry.register(tool);
    const ctx = { session, subagents: host.subagents, sessionId: session.id } as never;
    const result = await registry.execute('subagent_status', { subSessionId: 'nope' }, ctx);
    expect(result.content).toContain('未找到子任务');
  });

  it('subagent_cancel 缺少参数时报错', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state10-');
    const workspace = tempDir('nexus-v9-sub-ws10-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    const registry = new ToolRegistry();
    for (const tool of subagentControlTools()) registry.register(tool);
    const ctx = { session, subagents: host.subagents, sessionId: session.id } as never;
    const result = await registry.execute('subagent_cancel', {}, ctx);
    expect(result.isError).toBe(true);
  });

  it('subagent_cancel 取消运行中的子任务', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state11-');
    const workspace = tempDir('nexus-v9-sub-ws11-');
    const provider = new SlowProvider();
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');
    const dispatches = await host.subagents.spawnBackground(
      session,
      [{ role: '慢任务', prompt: '慢慢做' }],
      0,
    );
    const subId = dispatches[0]?.subSessionId as string;

    const registry = new ToolRegistry();
    for (const tool of subagentControlTools()) registry.register(tool);
    const ctx = { session, subagents: host.subagents, sessionId: session.id } as never;

    await waitFor(() => host.subagents.activeCount > 0);
    const result = await registry.execute('subagent_cancel', { subSessionId: subId }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('已取消');
  });
});

describe('V9 M2：worktree 安全清理', () => {
  it('拒绝清理不在临时目录 nexus-worktree-* 之内的路径', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state12-');
    const workspace = tempDir('nexus-v9-sub-ws12-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');

    // 手工写入一条指向工作区的脏记录
    const indexFile = path.join(stateRoot, 'sessions', session.id, 'subagents', 'index.json');
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        records: [
          {
            subSessionId: 'evil-sub',
            parentSessionId: session.id,
            role: '危险任务',
            mode: 'worktree',
            status: 'completed',
            background: true,
            prompt: 'x',
            summary: '',
            error: null,
            worktreePath: workspace,
            diffStat: null,
            worktreeCleaned: false,
            latestStep: '',
            stepCount: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: null,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const result = await host.subagents.cleanupWorktree(session.id, 'evil-sub');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('拒绝清理');
  });

  it('没有 worktree 的子任务无法清理', async () => {
    const stateRoot = tempDir('nexus-v9-sub-state13-');
    const workspace = tempDir('nexus-v9-sub-ws13-');
    const host = await makeHost(stateRoot, workspace, scriptedProvider());
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(session, 'fake', 'fake-model');
    const result = await host.subagents.cleanupWorktree(session.id, 'missing');
    expect(result.ok).toBe(false);
  });
});
