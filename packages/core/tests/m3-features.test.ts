import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { McpHub } from '../src/mcp/McpHub.js';
import { deriveModelMessages } from '../src/session/SessionProjector.js';
import {
  FakeLlmProvider,
  RoutingLlmProvider,
  doneChunk,
  lastUserText,
  textChunk,
  toolChunk,
} from './helpers/FakeLlmProvider.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeHost(
  stateRoot: string,
  workspace: string,
  provider: FakeLlmProvider | RoutingLlmProvider,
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

describe('/plan 规划闭环', () => {
  it('规划期写操作被拦截，批准方案后写入成功', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const provider = new FakeLlmProvider([
      [toolChunk('c1', 'write_file', { path: 'plan.txt', content: 'x' }), doneChunk()],
      [toolChunk('c2', 'plan_submit', { title: '方案', markdownPlan: '# 计划\n1. 写文件' }), doneChunk()],
      [toolChunk('c3', 'write_file', { path: 'plan.txt', content: 'x' }), doneChunk()],
      [textChunk('已按方案完成'), doneChunk()],
    ]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    await host.setPlanPhase(session, 'active');
    expect(session.planMode).toBe('plan');

    await host.submit(session.id, '请规划');
    await waitFor(() => session.events.filter((e) => e.type === 'tool/call').length >= 1);

    // 第一次写入必须被拦截
    await waitFor(() => session.events.some((e) => e.type === 'tool/result' && e.callId === 'c1'));
    const firstResult = session.events.find(
      (e) => e.type === 'tool/result' && e.callId === 'c1',
    );
    expect(firstResult && 'isError' in firstResult ? firstResult.isError : null).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'plan.txt'))).toBe(false);

    // 等待方案提交后批准
    await waitFor(() => session.events.some((e) => e.type === 'plan/change' && e.phase === 'reviewing'));
    const decision = await host.submitPlanDecision(session, 'approve');
    expect(decision).toContain('已批准');
    expect(session.planMode).toBe('execute');

    // 等待方案批准后那次写入（c3）的工具结果真正落地，
    // 不能只看「tool/result 数量 >= 2」——c1（被拦截的写入）与 c2（方案提交）
    // 已经凑够 2 条，会与 c3 的写入产生竞态。
    await waitFor(() => session.events.some((e) => e.type === 'tool/result' && e.callId === 'c3'));
    const thirdResult = session.events.find(
      (e) => e.type === 'tool/result' && e.callId === 'c3',
    );
    expect(thirdResult && 'isError' in thirdResult ? thirdResult.isError : null).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'plan.txt'))).toBe(true);
  });

  it('打回方案时保持规划模式并附带修改意见', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const provider = new FakeLlmProvider([
      [toolChunk('c1', 'plan_submit', { title: '方案', markdownPlan: '# 计划' }), doneChunk()],
      [textChunk('等待修改意见'), doneChunk()],
    ]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setPlanPhase(session, 'active');
    await host.submit(session.id, '请规划');
    await waitFor(() => session.events.some((e) => e.type === 'plan/change' && e.phase === 'reviewing'));
    const message = await host.submitPlanDecision(session, 'revise', '需要补充数据库迁移步骤');
    expect(message).toContain('需要补充数据库迁移步骤');
    expect(session.planMode).toBe('plan');
  });
});

describe('SKILL.md 体系', () => {
  it('扫描技能目录并可按需读取全文', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const skillDir = path.join(workspace, '.nexus', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: 演示技能\n---\n\n这是技能正文。\n',
    );
    fs.writeFileSync(path.join(skillDir, 'helper.txt'), 'helper');

    const provider = new FakeLlmProvider([
      [toolChunk('c1', 'skill_read', { name: 'demo-skill' }), doneChunk()],
      [textChunk('已读取技能'), doneChunk()],
    ]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    expect(host.listSkillNames()).toContain('demo-skill');

    await host.submit(session.id, '读取技能');
    await waitFor(() => session.events.some((e) => e.type === 'tool/result' && e.callId === 'c1'));
    const result = session.events.find((e) => e.type === 'tool/result' && e.callId === 'c1');
    expect(result && 'content' in result ? result.content : '').toContain('这是技能正文');
    expect(result && 'content' in result ? result.content : '').toContain('helper.txt');
  });
});

describe('P1-5 /plan 消息顺序与重启恢复', () => {
  it('用户消息先于模型探索落盘，重启后仍处于规划模式', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const provider = new FakeLlmProvider([[textChunk('探索完成，方案如下'), doneChunk()]]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    await host.submit(session.id, '/plan 帮我规划一下');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    // 用户消息必须排在模型输出之前
    const userIdx = session.events.findIndex(
      (e) => e.type === 'user/message' && e.content === '/plan 帮我规划一下',
    );
    const assistantIdx = session.events.findIndex((e) => e.type === 'assistant/message');
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(assistantIdx).toBeGreaterThan(userIdx);
    expect(session.planMode).toBe('plan');

    // 重启后必须恢复 /plan 状态
    const restarted = await makeHost(stateRoot, workspace, new FakeLlmProvider([]));
    const restored = restarted.getSession(session.id)!;
    expect(restored).toBeTruthy();
    expect(restored.planMode).toBe('plan');
  });
});

describe('P1-6 斜杠技能激活与 /model 多斜杠解析', () => {
  it('/<skill-name> 可直接激活同名 SKILL.md', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const skillDir = path.join(workspace, '.nexus', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: 演示技能\n---\n\n这是技能正文。\n',
    );

    const provider = new FakeLlmProvider([[textChunk('技能已执行'), doneChunk()]]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    await host.submit(session.id, '/demo-skill');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    const msgs = deriveModelMessages(session.events);
    expect(msgs.some((m) => m.content.includes('这是技能正文。'))).toBe(true);
    // 用户消息在模型输出之前
    const userIdx = session.events.findIndex((e) => e.type === 'user/message');
    const assistantIdx = session.events.findIndex((e) => e.type === 'assistant/message');
    expect(userIdx).toBeLessThan(assistantIdx);
  });

  it('/model 支持含多个斜杠的模型 ID', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const provider = new FakeLlmProvider([[textChunk('ok'), doneChunk()]]);
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await host.submit(session.id, '/model openrouter/anthropic/claude-sonnet-4');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    expect(session.providerId).toBe('openrouter');
    expect(session.modelId).toBe('anthropic/claude-sonnet-4');
  });
});

describe('P1-4 子 Agent 模型解析与工具屏蔽', () => {
  it('子 Agent 使用父会话的模型，而不是第一个会话的模型', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const usedProviders: string[] = [];
    const toolNamesSeen: string[][] = [];

    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: (provider) => {
        usedProviders.push(provider.id);
        return {
          id: provider.id,
          async *streamChat(req: { tools?: { name: string }[] }) {
            toolNamesSeen.push((req.tools ?? []).map((t) => t.name));
            yield { type: 'text' as const, text: '子结论' };
            yield { type: 'done' as const, stopReason: 'stop' as const };
          },
        };
      },
    });
    host.config.writeSettings({
      defaultProviderId: 'p1',
      defaultModelId: 'm1',
      defaultPermissionPreset: 'workspace-write',
    });
    for (const id of ['p1', 'p2']) {
      host.config.writeProvider({
        id,
        name: id,
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:0/v1',
        models: [{ id: `${id}-model` }],
        enabled: true,
        headers: {},
      });
    }

    const first = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(first, 'p1', 'm1');
    const second = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.setModel(second, 'p2', 'm2');

    usedProviders.length = 0;
    await host.subagents.spawn(second, [{ role: '调研', prompt: '看看代码' }], 0);

    // 必须用的是父会话（第二个会话）的 provider
    expect(usedProviders).toContain('p2');
    expect(usedProviders).not.toContain('p1');

    // 子 Agent 一律看不到交互 / 顶层专属工具
    const tools = toolNamesSeen[0] ?? [];
    expect(tools).not.toContain('ask_user');
    expect(tools).not.toContain('plan_submit');
    expect(tools).not.toContain('goal_manage');
  });

  it('达到嵌套深度上限时子 Agent 不能再派生孙 Agent', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const toolNamesSeen: string[][] = [];

    const provider = new RoutingLlmProvider((req) => {
      toolNamesSeen.push(req.tools?.map((t) => t.name) ?? []);
      return [textChunk('子结论'), doneChunk()];
    });

    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    // depth=1 → 子 Agent 的 childDepth=2，已达到 maxDepth=2
    await host.subagents.spawn(session, [{ role: '深层', prompt: '嵌套任务' }], 1);
    const tools = toolNamesSeen[0] ?? [];
    expect(tools).not.toContain('spawn_subagent');
    expect(tools).not.toContain('ask_user');
  });
});

describe('MCP Hub', () => {
  it('连接本地 stdio MCP Server 并完成工具调用', async () => {
    const hub = new McpHub();
    const status = await hub.connect({
      name: 'echo',
      transport: 'stdio',
      command: 'node',
      args: [path.join(here, 'fixtures', 'mcpEchoServer.mjs')],
      env: {},
      headers: {},
      enabled: true,
    });
    expect(status.connected).toBe(true);
    expect(status.toolCount).toBe(1);
    const tools = hub.listTools();
    expect(tools.map((t) => t.name)).toContain('mcp__echo__echo');

    const tool = tools[0]!;
    const result = await tool.execute(
      { text: 'hi' },
      {
        session: undefined as never,
        env: undefined as never,
        fence: undefined as never,
        guards: undefined as never,
        approval: undefined as never,
        questions: undefined as never,
        sessionId: 's',
        workspaceRoot: process.cwd(),
        stateRoot: process.cwd(),
        spillDir: process.cwd(),
        permissionPreset: 'workspace-write',
        mode: 'execute',
        depth: 0,
        signal: new AbortController().signal,
      },
    );
    expect(result.content).toBe('echo:hi');
    await hub.shutdown();
  });

  it('MCP Server 崩溃不影响其他逻辑', async () => {
    const hub = new McpHub();
    const status = await hub.connect({
      name: 'broken',
      transport: 'stdio',
      command: 'definitely-not-a-real-binary-xyz',
      args: [],
      env: {},
      headers: {},
      enabled: true,
    });
    expect(status.connected).toBe(false);
    expect(status.error).toBeTruthy();
    await hub.shutdown();
  });
});

describe('子 Agent 委派', () => {
  it('并行启动 2 个子 Agent 并收集结论', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const text = lastUserText(req);
      if (text.includes('子任务A')) return [textChunk('结论A'), doneChunk()];
      if (text.includes('子任务B')) return [textChunk('结论B'), doneChunk()];
      if (text.includes('并行') && !req.messages.some((m) => m.role === 'tool')) {
        return [
          toolChunk('c1', 'spawn_subagent', {
            tasks: [
              { role: '甲', prompt: '子任务A：调研登录模块', mode: 'read-only' },
              { role: '乙', prompt: '子任务B：调研支付模块', mode: 'read-only' },
            ],
          }),
          doneChunk(),
        ];
      }
      return [textChunk('父级总结'), doneChunk()];
    });

    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '并行处理两个子任务');
    await waitFor(
      () => session.events.filter((e) => e.type === 'subagent/completed').length >= 2,
      15000,
    );

    const completed = session.events.filter((e) => e.type === 'subagent/completed');
    const summaries = completed.map((e) => (e.type === 'subagent/completed' ? e.summary : ''));
    expect(summaries.join('|')).toContain('结论A');
    expect(summaries.join('|')).toContain('结论B');

    // 子会话日志独立落盘（V9 起同目录另有 index.json 索引文件）
    const subagentsDir = path.join(stateRoot, 'sessions', session.id, 'subagents');
    const dirs = fs.readdirSync(subagentsDir).filter((name) => name !== 'index.json');
    expect(dirs).toHaveLength(2);
    for (const dir of dirs) {
      expect(fs.existsSync(path.join(subagentsDir, dir, 'log.jsonl'))).toBe(true);
    }
    // V9：子任务索引文件必须存在且权限收紧
    const indexFile = path.join(subagentsDir, 'index.json');
    expect(fs.existsSync(indexFile)).toBe(true);
    expect(fs.statSync(indexFile).mode & 0o777).toBe(0o600);
  });

  it('worktree 模式隔离修改，不污染主工作区', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'test@nexus.dev'], { cwd: workspace });
    execFileSync('git', ['config', 'user.name', 'nexus'], { cwd: workspace });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });

    const provider = new RoutingLlmProvider((req) => {
      const text = lastUserText(req);
      if (text.includes('隔离修改')) {
        return [
          toolChunk('c1', 'write_file', { path: 'isolated.txt', content: 'changed' }),
          doneChunk(),
        ];
      }
      return [textChunk('子任务已完成'), doneChunk()];
    });

    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const results = await host.subagents.spawn(
      session,
      [{ role: '隔离修改', prompt: '在隔离环境写文件', mode: 'worktree' }],
      0,
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('completed');
    expect(results[0]?.worktreePath).toBeTruthy();
    expect(fs.existsSync(path.join(workspace, 'isolated.txt'))).toBe(false);
    expect(fs.existsSync(path.join(results[0]!.worktreePath!, 'isolated.txt'))).toBe(true);
    expect(results[0]?.diffStat).toContain('isolated.txt');
  });

  it('子 Agent 越权操作立即被拒不弹窗', async () => {
    const stateRoot = tempDir('nexus-m3-state-');
    const workspace = tempDir('nexus-m3-ws-');
    const outside = tempDir('nexus-m3-out-');
    const provider = new RoutingLlmProvider((req) => {
      const text = lastUserText(req);
      if (text.includes('越权')) {
        return [
          toolChunk('c1', 'write_file', { path: path.join(outside, 'evil.txt'), content: 'x' }),
          doneChunk(),
        ];
      }
      return [textChunk('子任务结束'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const results = await host.subagents.spawn(
      session,
      [{ role: '越权', prompt: '尝试越权写入', mode: 'read-only' }],
      0,
    );
    expect(results[0]?.status).toBe('completed');
    expect(fs.existsSync(path.join(outside, 'evil.txt'))).toBe(false);
    // 子会话内不应存在待审批请求，且越权操作被确定性拒绝
    const subDir = path.join(stateRoot, 'sessions', session.id, 'subagents', results[0]!.subSessionId);
    const log = fs.readFileSync(path.join(subDir, 'log.jsonl'), 'utf8');
    expect(log).not.toContain('"type":"approval/asked"');
    const lines = log.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const toolResult = lines.find((e) => e['type'] === 'tool/result');
    expect(toolResult?.['isError']).toBe(true);
    expect(String(toolResult?.['content'])).toContain('拒绝');
  });
});
