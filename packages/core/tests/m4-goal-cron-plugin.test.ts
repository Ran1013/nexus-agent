import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { CronScheduler } from '../src/cron/CronScheduler.js';
import { ConfigStore } from '../src/config/ConfigStore.js';
import { nexusPaths } from '../src/paths.js';
import { LocalExecutionEnvironment } from '../src/env/LocalExecutionEnvironment.js';
import {
  FakeLlmProvider,
  RoutingLlmProvider,
  doneChunk,
  lastUserText,
  textChunk,
  toolChunk,
} from './helpers/FakeLlmProvider.js';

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
    defaultMaxRounds: 5,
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

function goalRoundNumber(text: string): number {
  const match = /<goal_round round="(\d+)\//.exec(text);
  return match ? Number(match[1]) : 0;
}

describe('/goal 自动续跑', () => {
  it('自动连跑直到模型调用 goal_manage(complete) 停止', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const round = goalRoundNumber(lastUserText(req));
      if (round === 0) return [textChunk('收到目标'), doneChunk()];
      if (round >= 3) {
        return [
          toolChunk('g1', 'goal_manage', { action: 'complete', summary: '目标达成' }),
          doneChunk(),
        ];
      }
      return [textChunk(`第 ${round} 轮继续推进`), doneChunk()];
    });

    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '/goal 完成三轮任务');

    await waitFor(
      () => session.events.filter((e) => e.type === 'goal/round').length >= 3,
      15000,
    );
    await waitFor(
      () => session.events.some((e) => e.type === 'goal/change' && e.phase === 'complete'),
      15000,
    );

    const rounds = session.events.filter((e) => e.type === 'goal/round');
    expect(rounds.length).toBe(3);
    const state = host.goalDriver.state(session);
    expect(state.phase).toBe('complete');
    expect(state.summary).toBe('目标达成');
    expect(state.activation).toBe('disarmed');

    // 完成后不再自动续跑
    const countBefore = session.events.filter((e) => e.type === 'goal/round').length;
    await new Promise((r) => setTimeout(r, 150));
    expect(session.events.filter((e) => e.type === 'goal/round').length).toBe(countBefore);
  });

  it('/goal pause 后停止自动续跑，resume 后恢复', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const round = goalRoundNumber(lastUserText(req));
      if (round === 0) return [textChunk('ok'), doneChunk()];
      return [textChunk(`第 ${round} 轮`), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await host.submit(session.id, '/goal 长任务');
    await waitFor(() => session.events.some((e) => e.type === 'goal/round'));
    await host.submit(session.id, '/goal pause');
    await waitFor(() => host.goalDriver.state(session).phase === 'paused');

    const roundsAtPause = session.events.filter((e) => e.type === 'goal/round').length;
    await new Promise((r) => setTimeout(r, 200));
    expect(session.events.filter((e) => e.type === 'goal/round').length).toBe(roundsAtPause);

    await host.submit(session.id, '/goal resume');
    await waitFor(() => session.events.filter((e) => e.type === 'goal/round').length > roundsAtPause);
  });

  it('重启后活跃 Goal 处于 disarmed，不会自动偷跑', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const round = goalRoundNumber(lastUserText(req));
      if (round === 0) return [textChunk('ok'), doneChunk()];
      return [textChunk(`第 ${round} 轮`), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '/goal 重启测试');
    await waitFor(() => session.events.some((e) => e.type === 'goal/round'));

    // 模拟守护进程重启
    const provider2 = new RoutingLlmProvider(() => [textChunk('新回合'), doneChunk()]);
    const restarted = await makeHost(stateRoot, workspace, provider2);
    const views = restarted.listSessions();
    expect(views).toHaveLength(1);
    const restored = restarted.getSession(views[0]!.sessionId)!;
    const state = restarted.goalDriver.state(restored);
    expect(state.phase).toBe('active');
    expect(state.activation).toBe('disarmed');

    const roundsBefore = restored.events.filter((e) => e.type === 'goal/round').length;
    await new Promise((r) => setTimeout(r, 300));
    expect(restored.events.filter((e) => e.type === 'goal/round').length).toBe(roundsBefore);
  });

  it('用户消息插队时优先处理用户输入', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const seen: string[] = [];
    const provider = new RoutingLlmProvider((req) => {
      const text = lastUserText(req);
      seen.push(text.slice(0, 40));
      if (goalRoundNumber(text) === 0) return [textChunk('ok'), doneChunk()];
      return [textChunk('轮次'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '/goal 插队测试');
    await waitFor(() => session.events.some((e) => e.type === 'goal/round'));

    await host.submit(session.id, '用户插话');
    await waitFor(() =>
      session.events.some((e) => e.type === 'user/message' && e.content === '用户插话'),
    );
    const userIndex = session.events.findIndex(
      (e) => e.type === 'user/message' && e.content === '用户插话',
    );
    const goalIndex = session.events.findIndex((e) => e.type === 'goal/round');
    expect(userIndex).toBeGreaterThan(goalIndex);
  });
});

describe('P0-6 宿主启动链路', () => {
  it('HarnessHost.create() 完成插件注册与技能扫描', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');

    // 用户级技能目录
    const skillDir = path.join(stateRoot, 'skills', 'startup-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: startup-skill\ndescription: 启动技能\n---\n\n正文\n',
    );

    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]),
    });

    // 内置插件的工具与命令必须在 create() 之后立即可用
    expect(host.registry.has('session_stats')).toBe(true);
    expect(host.commands.get('session-stats')).toBeTruthy();
    // 技能目录已扫描
    expect(host.listSkillNames()).toContain('startup-skill');
  });
});

describe('P1-8 插件扩展点接线', () => {
  it('onBeforeStep 注入的上下文真正送进模型请求', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    await host.registerPlugin({
      id: 'context-plugin',
      version: '1.0.0',
      setup(api) {
        api.onBeforeStep((ctx) => {
          ctx.messages.push({ role: 'user', content: '【注入的临时上下文】' });
        });
      },
    });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '你好');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    const first = provider.requests[0];
    expect(first).toBeTruthy();
    expect(first?.messages.some((m) => m.content.includes('【注入的临时上下文】'))).toBe(true);
  });

  it('插件注册的执行环境工厂覆盖默认实现', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('ok'), doneChunk()]);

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

    // 默认的执行环境类型就是 'local'：插件注册同名工厂即可接管，无需额外配置
    let factoryUsed = false;
    await host.registerPlugin({
      id: 'env-plugin',
      version: '1.0.0',
      setup(api) {
        api.registerEnvironment('local', (root: string) => {
          factoryUsed = true;
          return new LocalExecutionEnvironment({ workspaceRoot: root });
        });
      },
    });

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '你好');
    await waitFor(() => session.events.filter((e) => e.type === 'turn/end').length >= 1);

    expect(factoryUsed).toBe(true);
  });
});

describe('P1-1 Cron 自动触发与无人值守审批', () => {
  it('新建任务到点后能自动触发，且同一周期不会重复触发', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const fired: number[] = [];

    const scheduler = new CronScheduler({
      config: new ConfigStore(nexusPaths(stateRoot)),
      trigger: async () => {
        fired.push(Date.now());
      },
      intervalMs: 50,
    });

    await scheduler.upsert({
      name: '每秒任务',
      cronExpr: '* * * * * *',
      prompt: '每秒执行一次',
      permissionPreset: 'workspace-write',
      enabled: true,
    });

    scheduler.start();
    try {
      await waitFor(() => fired.length >= 2, 10_000);
    } finally {
      scheduler.stop();
    }

    expect(fired.length).toBeGreaterThanOrEqual(2);
    // 两次触发之间必须跨越一个完整的调度周期（不得在同一周期内重复触发）
    for (let i = 1; i < fired.length; i += 1) {
      expect(fired[i]! - fired[i - 1]!).toBeGreaterThanOrEqual(900);
    }
  });

  it('无人值守的定时任务遇到需审批操作直接拒绝而不会挂起', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      if (lastUserText(req).includes('危险')) {
        return [toolChunk('c1', 'bash', { cmd: 'rm -rf /tmp/nexus-nonexistent-target' }), doneChunk()];
      }
      return [textChunk('ok'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);

    const task = await host.cron.upsert({
      name: '危险任务',
      cronExpr: '0 9 * * *',
      prompt: '危险操作',
      workspacePath: workspace,
      permissionPreset: 'workspace-write',
      enabled: true,
    });

    // 若审批不是 never，这里会一直挂起直到 5 分钟超时，测试会直接超时失败
    await host.cron.runNow(task.id);
    await waitFor(() => host.listSessions().some((s) => s.messages.length > 0), 15_000);

    const session = host.listSessions().find((s) => s.messages.length > 0)!;
    const events = host.getSession(session.sessionId)!.events;
    const result = events.find((e) => e.type === 'tool/result');
    expect(result && 'isError' in result ? result.isError : null).toBe(true);
    expect(result && 'content' in result ? result.content : '').toContain('拒绝');
  });
});

describe('P1-2 停止会话与 Goal 联动', () => {
  it('stopSession 会暂停自动续跑的 Goal', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const round = goalRoundNumber(lastUserText(req));
      if (round === 0) return [textChunk('ok'), doneChunk()];
      return [textChunk(`第 ${round} 轮`), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await host.submit(session.id, '/goal 长任务');
    await waitFor(() => session.events.some((e) => e.type === 'goal/round'));

    const stopped = await host.stopSession(session.id);
    expect(stopped).toBe(true);
    expect(host.goalDriver.state(session).phase).toBe('paused');

    const roundsAtStop = session.events.filter((e) => e.type === 'goal/round').length;
    await new Promise((r) => setTimeout(r, 250));
    expect(session.events.filter((e) => e.type === 'goal/round').length).toBe(roundsAtStop);
  });

  it('输入 /stop 立即停止，不需要排队等待', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      const round = goalRoundNumber(lastUserText(req));
      if (round === 0) return [textChunk('ok'), doneChunk()];
      return [textChunk(`第 ${round} 轮`), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);
    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });

    await host.submit(session.id, '/goal 排队测试');
    await waitFor(() => session.events.some((e) => e.type === 'goal/round'));

    await host.submit(session.id, '/stop');
    await waitFor(() => host.goalDriver.state(session).phase === 'paused');

    // /stop 本身被记录为用户消息
    expect(
      session.events.some((e) => e.type === 'user/message' && e.content === '/stop'),
    ).toBe(true);

    const roundsAtStop = session.events.filter((e) => e.type === 'goal/round').length;
    await new Promise((r) => setTimeout(r, 250));
    expect(session.events.filter((e) => e.type === 'goal/round').length).toBe(roundsAtStop);
  });
});

describe('Cron 定时调度', () => {
  it('创建任务、持久化并可手动立即执行', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('定时任务已执行'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);

    const task = await host.cron.upsert({
      name: '每分钟巡检',
      cronExpr: '*/5 * * * *',
      prompt: '巡检工作区',
      workspacePath: workspace,
      permissionPreset: 'workspace-write',
      enabled: true,
    });
    expect(host.cron.list()).toHaveLength(1);
    expect(host.cron.nextRun('*/5 * * * *').getTime()).toBeGreaterThan(Date.now());

    await host.cron.runNow(task.id);
    await waitFor(() =>
      host
        .listSessions()
        .some((s) => s.messages.some((m) => m.content.includes('定时任务已执行'))),
    );
    const updated = host.cron.list()[0]!;
    expect(updated.lastStatus).toBe('success');
    expect(updated.lastRunAt).toBeTruthy();
  });

  it('非法 Cron 表达式被拒绝', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider(() => [textChunk('x'), doneChunk()]);
    const host = await makeHost(stateRoot, workspace, provider);
    await expect(
      host.cron.upsert({
        name: '错误任务',
        cronExpr: 'not-a-cron',
        prompt: 'x',
        permissionPreset: 'workspace-write',
        enabled: true,
      }),
    ).rejects.toThrow();
  });
});

describe('插件扩展体系', () => {
  it('内置示例插件的全部扩展点均生效', async () => {
    const stateRoot = tempDir('nexus-m4-state-');
    const workspace = tempDir('nexus-m4-ws-');
    const provider = new RoutingLlmProvider((req) => {
      if (lastUserText(req).includes('统计')) {
        return [toolChunk('s1', 'session_stats', {}), doneChunk()];
      }
      return [textChunk('ok'), doneChunk()];
    });
    const host = await makeHost(stateRoot, workspace, provider);

    // 工具与命令已挂载
    expect(host.registry.has('session_stats')).toBe(true);
    expect(host.commands.get('session-stats')).toBeTruthy();
    expect(host.plugins.getChannels().map((c) => c.id)).toContain('session-stats-echo');
    expect(host.plugins.getEnvironmentFactory('memory')).toBeTruthy();

    const session = await host.createSession({ mode: 'chat', workspacePath: workspace });
    await host.submit(session.id, '统计一下');
    await waitFor(() => session.events.some((e) => e.type === 'tool/result'));

    const plugin = host.plugins.list()[0] as unknown as { stats: { steps: number; turns: number; toolCalls: number } };
    expect(plugin.stats.steps).toBeGreaterThan(0);
    expect(plugin.stats.turns).toBeGreaterThan(0);
    expect(plugin.stats.toolCalls).toBeGreaterThan(0);
  });
});
