import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HarnessHost } from '../src/host/HarnessHost.js';
import type { LlmProvider, LlmStreamRequest } from '../src/llm/types.js';
import type { LlmStreamChunk } from '../src/llm/types.js';
import { doneChunk, textChunk, toolChunk } from './helpers/FakeLlmProvider.js';

/** 父会话派生子 Agent、子 Agent 自己连打 8 次工具的假模型。 */
class RoutingSubagentProvider implements LlmProvider {
  readonly id = 'routing-sub';
  subagentToolCalls = 0;

  async *streamChat(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    const isSub = req.messages.some(
      (m) => m.role === 'user' && m.content.includes('你是主 Agent 的子 Agent'),
    );
    if (isSub) {
      this.subagentToolCalls += 8;
      const calls = Array.from({ length: 8 }, (_, i) =>
        toolChunk(`s${i}`, 'read_file', { path: `file-${i}.txt` }),
      );
      for (const call of calls) yield call;
      yield doneChunk();
      return;
    }
    yield toolChunk('spawn1', 'spawn_subagent', {
      tasks: [{ role: '调研', prompt: '看看项目结构', mode: 'read-only' }],
    });
    yield doneChunk();
  }
}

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

/** 复盘请求的识别标记（辅助模型系统提示词）。 */
const DISTILL_MARKER = '会话复盘提炼器';

interface FakeOptions {
  /** 主会话模型返回的工具调用次数。 */
  toolCalls?: number;
  /** 复盘模型返回的 JSON 文本。 */
  distillJson?: string;
}

class ScriptedProvider implements LlmProvider {
  readonly id: string;
  readonly requests: LlmStreamRequest[] = [];
  private toolCallsEmitted = false;

  constructor(
    id: string,
    private readonly options: FakeOptions,
  ) {
    this.id = id;
  }

  async *streamChat(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
    this.requests.push(req);
    const isDistill = req.messages.some(
      (m) => m.role === 'system' && m.content.includes(DISTILL_MARKER),
    );
    if (isDistill) {
      yield textChunk(this.options.distillJson ?? '{"proposals": []}');
      yield doneChunk();
      return;
    }
    const count = this.options.toolCalls ?? 0;
    // 工具调用只在第一步发出：后续步骤直接给出文字回复，让本轮正常结束
    if (count > 0 && !this.toolCallsEmitted) {
      this.toolCallsEmitted = true;
      const calls = Array.from({ length: count }, (_, i) =>
        toolChunk(`t${i}`, 'read_file', { path: `file-${i}.txt` }),
      );
      for (const call of calls) yield call;
      yield doneChunk();
      return;
    }
    yield textChunk('好的');
    yield doneChunk();
  }
}

interface HostBundle {
  host: HarnessHost;
  main: ScriptedProvider;
  aux: ScriptedProvider;
}

async function makeHost(
  stateRoot: string,
  workspace: string,
  options: FakeOptions = {},
  auxOptions: FakeOptions = {},
): Promise<HostBundle> {
  const main = new ScriptedProvider('main', {
    ...options,
    distillJson: options.distillJson ?? auxOptions.distillJson,
  });
  const aux = new ScriptedProvider('aux', auxOptions);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: (cfg) => (cfg.id === 'aux' ? aux : main),
  });
  host.config.writeSettings({
    defaultProviderId: 'main',
    defaultModelId: 'main-model',
    defaultPermissionPreset: 'workspace-write',
    defaultMaxRounds: 5,
    distillEnabled: true,
    distillMinToolCalls: 8,
  });
  host.config.writeProvider({
    id: 'main',
    name: 'Main',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'main-model' }],
    enabled: true,
    headers: {},
  });
  host.config.writeProvider({
    id: 'aux',
    name: 'Aux',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models: [{ id: 'aux-model' }],
    enabled: true,
    headers: {},
  });
  // 准备 10 个可读文件，供工具调用使用
  for (let i = 0; i < 10; i += 1) {
    fs.writeFileSync(path.join(workspace, `file-${i}.txt`), `内容 ${i}`);
  }
  return { host, main, aux };
}

const DISTILL_MEMORY_JSON = JSON.stringify({
  proposals: [
    {
      kind: 'memory',
      scope: 'global',
      operation: 'append',
      content: '该项目统一使用 pnpm 管理依赖',
      reason: '跨会话通用事实',
    },
  ],
});

describe('M3 复盘提炼引擎与自动触发边界', () => {
  it('工具调用少于阈值（7 次）不触发自动复盘', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const { host, aux } = await makeHost(stateRoot, workspace, { toolCalls: 7 });

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '跑一下');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));
    await new Promise((r) => setTimeout(r, 200));

    expect(aux.requests).toHaveLength(0);
    expect(await host.draftStore.list('pending')).toHaveLength(0);
  });

  it('工具调用达到阈值（8 次）且正常结束时自动产出草稿', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const { host, main, aux } = await makeHost(
      stateRoot,
      workspace,
      { toolCalls: 8 },
      { distillJson: DISTILL_MEMORY_JSON },
    );

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '跑一下');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));

    // 等待后台复盘产出草稿
    for (let i = 0; i < 200 && (await host.draftStore.list('pending')).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const drafts = await host.draftStore.list('pending');
    expect(drafts.length).toBe(1);
    expect(drafts[0]?.kind).toBe('memory');
    // 未配置辅助模型时回退到当前会话模型
    expect(aux.requests.length).toBe(0);
    expect(
      main.requests.some((r) => r.messages.some((m) => m.content.includes(DISTILL_MARKER))),
    ).toBe(true);
    // 未采纳前不得落盘
    expect((await host.memoryStore.read('global')).content).toBe('');
  });

  it('Cron 无人值守轮次绝不触发复盘', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const { host, aux } = await makeHost(
      stateRoot,
      workspace,
      { toolCalls: 9 },
      { distillJson: DISTILL_MEMORY_JSON },
    );

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '定时任务内容', 'cron');
    await new Promise((r) => setTimeout(r, 300));

    expect(aux.requests).toHaveLength(0);
    expect(await host.draftStore.list('pending')).toHaveLength(0);
  });

  it('复盘辅助模型与主会话模型互相独立', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const { host, main, aux } = await makeHost(
      stateRoot,
      workspace,
      { toolCalls: 8 },
      { distillJson: DISTILL_MEMORY_JSON },
    );
    host.config.writeSettings({ auxiliaryProviderId: 'aux', auxiliaryModelId: 'aux-model' });

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '跑一下');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));
    for (let i = 0; i < 200 && (await host.draftStore.list('pending')).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // 主模型只处理主会话；复盘请求只发给辅助模型
    expect(main.requests.length).toBeGreaterThan(0);
    expect(main.requests.every((r) => !r.messages.some((m) => m.content.includes(DISTILL_MARKER)))).toBe(
      true,
    );
    expect(aux.requests.length).toBeGreaterThan(0);
    expect(aux.requests[0]?.model).toBe('aux-model');
    expect(await host.draftStore.list('pending')).toHaveLength(1);
  });

  it('/remember 从当前会话提炼记忆草稿（待确认，不落盘）', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const { host } = await makeHost(
      stateRoot,
      workspace,
      {},
      { distillJson: DISTILL_MEMORY_JSON },
    );

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '我们统一用 pnpm');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));

    const command = host.commands.get('remember');
    expect(command).toBeTruthy();
    const result = await command!.execute({ session, host, args: '记录依赖管理约定' });
    expect(result.handled).toBe(true);
    expect(result.message).toContain('草稿');

    const drafts = await host.draftStore.list('pending');
    expect(drafts.length).toBe(1);
    expect(drafts[0]?.kind).toBe('memory');
    // 未采纳前不落盘
    expect((await host.memoryStore.read('global')).content).toBe('');
  });

  it('/distill 生成技能草稿；对已有同名技能生成 isUpdate=true 的改进草稿', async () => {
    const stateRoot = tempDir('nexus-m7-state-');
    const workspace = tempDir('nexus-m7-ws-');
    const skillJson = JSON.stringify({
      proposals: [
        {
          kind: 'skill',
          skillName: 'deploy-flow',
          markdown: '---\nname: deploy-flow\ndescription: 部署流程\n---\n\n1. 构建\n2. 发布',
          reason: '可复用的部署流程',
        },
      ],
    });
    const { host } = await makeHost(stateRoot, workspace, {}, { distillJson: skillJson });

    // 先落一个同名技能
    const skillDir = path.join(stateRoot, 'skills', 'deploy-flow');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: deploy-flow\ndescription: 旧版部署流程\n---\n\n旧内容',
    );
    await host.refreshSkills(workspace);

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const command = host.commands.get('distill');
    expect(command).toBeTruthy();
    const result = await command!.execute({ session, host, args: 'deploy-flow' });
    expect(result.handled).toBe(true);

    const drafts = await host.draftStore.list('pending');
    expect(drafts.length).toBe(1);
    expect(drafts[0]?.kind).toBe('skill');
    expect(drafts[0]?.kind === 'skill' && drafts[0].isUpdate).toBe(true);

    // 采纳后旧版本被备份
    const accepted = await host.draftStore.accept(drafts[0]!.id);
    expect(accepted.path).toBe(path.join(stateRoot, 'skills', 'deploy-flow', 'SKILL.md'));
    const backupDir = path.join(stateRoot, 'memory', 'versions', 'skill-deploy-flow');
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.readdirSync(backupDir).length).toBeGreaterThan(0);
  });
});

describe('P1-1 回归：复盘改进已有技能时必须把旧 SKILL.md 原文喂给模型', () => {
  const OLD_SKILL_BODY = '旧版正文里的独有标记 OLD_SKILL_UNIQUE_MARKER';

  it('hint 命中已有技能名时，复盘 prompt 包含旧 SKILL.md 原文', async () => {
    const stateRoot = tempDir('nexus-m7-old-state-');
    const workspace = tempDir('nexus-m7-old-ws-');
    const skillJson = JSON.stringify({
      proposals: [
        {
          kind: 'skill',
          skillName: 'deploy-flow',
          markdown: '---\nname: deploy-flow\ndescription: 部署流程\n---\n\n新内容',
          reason: '改进部署流程',
        },
      ],
    });
    const { host, main } = await makeHost(stateRoot, workspace, {}, { distillJson: skillJson });

    // 先落一个同名技能
    const skillDir = path.join(stateRoot, 'skills', 'deploy-flow');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: deploy-flow\ndescription: 旧版部署流程\n---\n\n${OLD_SKILL_BODY}`,
    );
    await host.refreshSkills(workspace);

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const command = host.commands.get('distill');
    await command!.execute({ session, host, args: 'deploy-flow' });

    // 复盘请求（未配置辅助模型时回退到主会话模型）的 prompt 必须带上旧 SKILL.md 正文
    const distillRequest = main.requests.find((r) =>
      r.messages.some((m) => m.content.includes(DISTILL_MARKER)),
    );
    expect(distillRequest).toBeTruthy();
    const prompt = distillRequest?.messages.find((m) => m.content.includes(OLD_SKILL_BODY))?.content ?? '';
    expect(prompt).toContain(OLD_SKILL_BODY);
    expect(prompt).toContain('deploy-flow');
  });

  it('会话轨迹中调用过 skill_read 时，复盘 prompt 同样包含旧 SKILL.md 原文', async () => {
    const stateRoot = tempDir('nexus-m7-read-state-');
    const workspace = tempDir('nexus-m7-read-ws-');

    const skillDir = path.join(stateRoot, 'skills', 'deploy-flow');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: deploy-flow\ndescription: 旧版部署流程\n---\n\n${OLD_SKILL_BODY}`,
    );

    // 主模型第一轮调用 skill_read，第二轮给文字回复；复盘走同一个 provider
    class SkillReadProvider implements LlmProvider {
      readonly id = 'main';
      readonly requests: LlmStreamRequest[] = [];
      private step = 0;

      async *streamChat(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
        this.requests.push(req);
        const isDistill = req.messages.some(
          (m) => m.role === 'system' && m.content.includes(DISTILL_MARKER),
        );
        if (isDistill) {
          yield textChunk('{"proposals": []}');
          yield doneChunk();
          return;
        }
        if (this.step === 0) {
          this.step += 1;
          yield toolChunk('sr1', 'skill_read', { name: 'deploy-flow' });
          yield doneChunk();
          return;
        }
        yield textChunk('好的');
        yield doneChunk();
      }
    }

    const provider = new SkillReadProvider();
    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider,
    });
    host.config.writeSettings({
      defaultProviderId: 'main',
      defaultModelId: 'main-model',
      defaultPermissionPreset: 'workspace-write',
      defaultMaxRounds: 5,
      distillEnabled: true,
      distillMinToolCalls: 8,
    });
    host.config.writeProvider({
      id: 'main',
      name: 'Main',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'main-model' }],
      enabled: true,
      headers: {},
    });
    await host.refreshSkills(workspace);

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '先读一下部署流程');
    await waitFor(() =>
      host.getSession(session.id)!.events.some(
        (e) => e.type === 'assistant/message' && e.toolCalls.some((c) => c.name === 'skill_read'),
      ),
    );

    const command = host.commands.get('distill');
    await command!.execute({ session, host, args: '改进一下这个流程' });

    const distillRequest = provider.requests.find((r) =>
      r.messages.some((m) => m.content.includes(DISTILL_MARKER)),
    );
    expect(distillRequest).toBeTruthy();
    const prompt = distillRequest?.messages.find((m) => m.content.includes(OLD_SKILL_BODY))?.content ?? '';
    expect(prompt).toContain(OLD_SKILL_BODY);
  });
});

describe('M3 补充：子 Agent 轮次绝不触发自动复盘', () => {
  it('子 Agent 即使调用了 8 次工具也不产出草稿', async () => {
    const stateRoot = tempDir('nexus-m7-sub-state-');
    const workspace = tempDir('nexus-m7-sub-ws-');
    const provider = new RoutingSubagentProvider();
    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider,
    });
    host.config.writeSettings({
      defaultProviderId: 'main',
      defaultModelId: 'main-model',
      defaultPermissionPreset: 'workspace-write',
      defaultMaxRounds: 5,
      distillEnabled: true,
      distillMinToolCalls: 8,
    });
    host.config.writeProvider({
      id: 'main',
      name: 'Main',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:0/v1',
      models: [{ id: 'main-model' }],
      enabled: true,
      headers: {},
    });
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(path.join(workspace, `file-${i}.txt`), `内容 ${i}`);
    }

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.submit(session.id, '请派个子 Agent 去调研');
    await waitFor(() => host.getSession(session.id)!.events.some((e) => e.type === 'assistant/message'));
    await new Promise((r) => setTimeout(r, 500));

    // 子 Agent 的轮次深度为 1，绝不触发复盘
    expect(provider.subagentToolCalls).toBeGreaterThanOrEqual(8);
    expect(await host.draftStore.list('pending')).toHaveLength(0);
  });
});
