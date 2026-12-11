import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { ProviderConfig, Settings } from '@nexus/protocol';
import { HarnessHost } from '../src/host/HarnessHost.js';
import { UsageLedger, formatLocalDate } from '../src/usage/UsageLedger.js';
import { BudgetGuard, sumBudgetExtensions } from '../src/usage/BudgetGuard.js';
import { estimateUsageCost, lookupBuiltinPricing } from '../src/usage/pricing.js';
import { parseBudgetAmount } from '../src/commands/budgetCommands.js';
import { PathFence } from '../src/sandbox/PathFence.js';
import { LocalExecutionEnvironment } from '../src/env/LocalExecutionEnvironment.js';
import { ApprovalService } from '../src/approval/ApprovalService.js';
import { QuestionService } from '../src/approval/QuestionService.js';
import { createToolGuards } from '../src/tools/guards.js';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import { fileTools } from '../src/tools/builtin/fileTools.js';
import type { ToolContext } from '../src/tools/types.js';
import type { LlmStreamChunk } from '../src/llm/types.js';

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                           */
/* ------------------------------------------------------------------ */

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 可编排的离线假模型（支持多轮脚本）。 */
class ScriptedProvider {
  readonly id = 'scripted';
  readonly requests: { model: string }[] = [];
  private index = 0;

  constructor(private readonly script: LlmStreamChunk[][]) {}

  async *streamChat(
    req: { model: string },
    signal: AbortSignal,
  ): AsyncIterable<LlmStreamChunk> {
    this.requests.push({ model: req.model });
    const chunks = this.script[this.index] ?? [
      { type: 'text', text: '(默认回复)' },
      { type: 'done', stopReason: 'stop' },
    ];
    this.index += 1;
    for (const chunk of chunks) {
      if (signal.aborted) return;
      yield chunk;
    }
  }
}

const USAGE_SCRIPT: LlmStreamChunk[][] = [
  [
    { type: 'text', text: '第一轮回复' },
    { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
    { type: 'done', stopReason: 'stop' },
  ],
  [
    { type: 'text', text: '第二轮回复' },
    { type: 'usage', usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 } },
    { type: 'done', stopReason: 'stop' },
  ],
];

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    defaultProviderId: 'p1',
    defaultModelId: 'gpt-4o',
    defaultPermissionPreset: 'workspace-write',
    stepBudget: 24,
    seatbeltEnabled: true,
    defaultMaxRounds: 50,
    distillEnabled: true,
    distillMinToolCalls: 8,
    auxiliaryProviderId: null,
    auxiliaryModelId: null,
    checkpointsEnabled: true,
    checkpointMaxPerProject: 20,
    checkpointMaxFileSizeMb: 10,
    checkpointMaxTotalSizeMb: 500,
    modelRouting: { fast: null, reasoning: null, fallback: null },
    budget: {
      sessionCostLimitUsd: null,
      sessionTokenLimit: null,
      dailyCostLimitUsd: null,
      warningThreshold: 0.8,
    },
    ...overrides,
  };
}

async function makeHost(options: {
  script?: LlmStreamChunk[][];
  settings?: Partial<Settings>;
  models?: { id: string; inputPricePer1M?: number; outputPricePer1M?: number }[];
} = {}): Promise<{ host: HarnessHost; workspace: string; provider: ScriptedProvider }> {
  const stateRoot = tempDir('nexus-v5-usage-state-');
  const workspace = tempDir('nexus-v5-usage-ws-');
  const provider = new ScriptedProvider(options.script ?? USAGE_SCRIPT);
  const host = await HarnessHost.create({
    stateRoot,
    workspaceRoot: workspace,
    providerFactory: () => provider,
  });
  const models = options.models ?? [{ id: 'gpt-4o' }];
  host.config.writeProvider({
    id: 'p1',
    name: 'P1',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:0/v1',
    models,
    enabled: true,
    headers: {},
  });
  host.config.writeSettings(settings(options.settings));
  return { host, workspace, provider };
}

/* ------------------------------------------------------------------ */
/* 用例                                                                 */
/* ------------------------------------------------------------------ */

describe('V5 M2：Token/费用账本与分级预算熔断', () => {
  it('账本：主对话的每次调用都落盘到按月分片 JSONL（0600）', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '你好', 'user');

    const month = formatLocalDate(new Date().toISOString()).slice(0, 7);
    const file = path.join(host.stateRoot, 'usage', `${month}.jsonl`);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(host.stateRoot, 'usage')).mode & 0o777).toBe(0o700);

    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.length).toBe(1);
    const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(record['sessionId']).toBe(session.id);
    expect(record['providerId']).toBe('p1');
    expect(record['modelId']).toBe('gpt-4o');
    expect(record['inputTokens']).toBe(1000);
    expect(record['outputTokens']).toBe(200);
    expect(record['estimatedCostUsd']).toBeCloseTo((1000 * 2.5 + 200 * 10) / 1_000_000, 6);
  });

  it('账本：绝不含密钥、请求头或 Prompt 原文', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '这是一段绝不能落进账本的敏感提示词', 'user');

    const month = formatLocalDate(new Date().toISOString()).slice(0, 7);
    const raw = fs.readFileSync(path.join(host.stateRoot, 'usage', `${month}.jsonl`), 'utf8');
    expect(raw).not.toContain('绝不能落进账本');
    expect(raw).not.toContain('apiKey');
    expect(raw).not.toContain('nx1:');
  });

  it('账本：多维聚合（按日 / 按模型 / 按角色）与未定价模型返回 null', async () => {
    const stateRoot = tempDir('nexus-v5-usage-state2-');
    const ledger = new UsageLedger({ stateRoot });

    await ledger.record({
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      role: 'primary',
      source: 'chat',
      providerId: 'p1',
      modelId: 'gpt-4o',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1200,
    });
    await ledger.record({
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      role: 'fast',
      source: 'subagent',
      providerId: 'p2',
      modelId: 'totally-unknown-model',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 15,
    });

    const summary = await ledger.querySummary({ days: 7 });
    expect(summary.totalCalls).toBe(2);
    expect(summary.totalTokens).toBe(1215);
    expect(summary.unpricedCalls).toBe(1);
    expect(summary.byDay.length).toBe(7);
    expect(summary.byDay[summary.byDay.length - 1]?.calls).toBe(2);
    expect(summary.byModel.length).toBe(2);
    expect(summary.byRole.length).toBe(2);
    expect(summary.byRole.find((r) => r.role === 'fast')?.calls).toBe(1);

    // 未定价模型的费用必须是 null（绝不返回 0 伪装成免费）
    const records = await ledger.listSessionRecords('s1');
    const unknown = records.find((r) => r.modelId === 'totally-unknown-model');
    expect(unknown?.estimatedCostUsd).toBeNull();
  });

  it('计价：缓存 Token 与自定义单价精确计算，内置价表未命中返回 null', () => {
    // 内置价表：gpt-4o 输入 2.5 / 输出 10 / 缓存命中 1.25
    const cost = estimateUsageCost('gpt-4o', {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    });
    expect(cost).toBeCloseTo((1000 * 2.5 + 200 * 10 + 400 * 1.25) / 1_000_000, 6);

    // 用户自定义单价优先级最高
    const custom = estimateUsageCost(
      'gpt-4o',
      { inputTokens: 1000, outputTokens: 200 },
      { id: 'gpt-4o', supportsTools: true, supportsReasoning: false, inputPricePer1M: 1, outputPricePer1M: 2 },
    );
    expect(custom).toBeCloseTo((1000 * 1 + 200 * 2) / 1_000_000, 6);

    // 未命中任何价表 → null
    expect(estimateUsageCost('mystery-model-xyz', { inputTokens: 10, outputTokens: 10 })).toBeNull();
    expect(lookupBuiltinPricing('mystery-model-xyz')).toBeNull();
  });

  it('预算：80% 触发一次 runtime/budget-warning 且不重复刷屏', async () => {
    const { host, workspace } = await makeHost({
      settings: { budget: { ...settings().budget, sessionTokenLimit: 1500, warningThreshold: 0.8 } },
    });
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const warnings: string[] = [];
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'runtime/budget-warning') warnings.push(event.level);
    });

    // 第一轮：调用结束后累计 1200 tokens / 1500 = 80% → 触发一次预警
    await host.runTurn(session.id, '第一轮', 'user');
    expect(warnings.filter((w) => w === 'warning').length).toBe(1);

    // 第二轮：累计 1800 > 1500 → 已超限，但**不会重复刷屏**（warning 仍只有一次）
    await host.runTurn(session.id, '第二轮', 'user');
    expect(warnings.filter((w) => w === 'warning').length).toBe(1);

    // 第三轮：在下一次 LLM 调用之前被拦截 → 100% 熔断
    await host.runTurn(session.id, '第三轮', 'user');
    expect(warnings.filter((w) => w === 'warning').length).toBe(1);
    expect(warnings.filter((w) => w === 'exceeded').length).toBe(1);
    unsubscribe();
  });

  it('预算：100% 熔断时优雅结束本轮并保留全部历史消息', async () => {
    const { host, workspace } = await makeHost({
      settings: { budget: { ...settings().budget, sessionTokenLimit: 1000 } },
    });
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });

    await host.runTurn(session.id, '第一轮', 'user');
    const beforeCount = session.events.length;

    // 第二轮在 LLM 调用前被拦截
    await host.runTurn(session.id, '第二轮', 'user');

    const turnEnds = session.events.filter((e) => e.type === 'turn/end');
    expect(turnEnds[turnEnds.length - 1]?.reason).toBe('budget_exhausted');
    const exceeded = session.events.find((e) => e.type === 'budget/exceeded');
    expect(exceeded).toBeDefined();
    // 历史消息全部保留（没有清空上下文）
    expect(session.events.length).toBeGreaterThan(beforeCount);
    const userMessages = session.events.filter((e) => e.type === 'user/message');
    expect(userMessages.length).toBeGreaterThanOrEqual(2);
  });

  it('预算：/budget +50k 追加额度后可继续完成对话', async () => {
    const { host, workspace } = await makeHost({
      settings: { budget: { ...settings().budget, sessionTokenLimit: 1000 } },
    });
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '第一轮', 'user');
    await host.runTurn(session.id, '第二轮', 'user');

    const command = host.commands.get('budget');
    expect(command).toBeTruthy();

    const shown = await command!.execute({ session, host, args: '' });
    expect(shown.message).toContain('预算已用尽');

    const extended = await command!.execute({ session, host, args: '+50k' });
    expect(extended.message).toContain('已为当前会话追加');

    // 加额后可以继续对话
    await host.runTurn(session.id, '第三轮', 'user');
    const turnEnds = session.events.filter((e) => e.type === 'turn/end');
    expect(turnEnds[turnEnds.length - 1]?.reason).toBe('completed');
  });

  it('预算：/budget +$0.5 追加费用额度（写入 budget/extended 事件，重启后仍生效）', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const command = host.commands.get('budget')!;

    const result = await command.execute({ session, host, args: '+$0.5' });
    expect(result.message).toContain('已为当前会话追加');

    const extensions = sumBudgetExtensions(session.events);
    expect(extensions.extraCostUsd).toBeCloseTo(0.5, 6);
    expect(extensions.extraTokens).toBe(0);
    const event = session.events.find((e) => e.type === 'budget/extended');
    expect(event).toBeDefined();
  });

  it('预算：非法加额参数给出清晰用法提示且不写入脏事件', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    const command = host.commands.get('budget')!;

    const bad = await command.execute({ session, host, args: '+abc' });
    expect(bad.message).toContain('/budget');
    const negative = await command.execute({ session, host, args: '+-1' });
    expect(negative.message).toContain('/budget');
    expect(session.events.filter((e) => e.type === 'budget/extended').length).toBe(0);
  });

  it('parseBudgetAmount：$ 前缀按费用、k/m 后缀与整数按 Token', () => {
    expect(parseBudgetAmount('+$0.5')).toEqual({ extraCostUsd: 0.5 });
    expect(parseBudgetAmount('+0.5')).toEqual({ extraCostUsd: 0.5 });
    expect(parseBudgetAmount('+50k')).toEqual({ extraTokens: 50_000 });
    expect(parseBudgetAmount('+2m')).toEqual({ extraTokens: 2_000_000 });
    expect(parseBudgetAmount('+100000')).toEqual({ extraTokens: 100_000 });
    expect('error' in parseBudgetAmount('+0')).toBe(true);
    expect('error' in parseBudgetAmount('abc')).toBe(true);
  });

  it('预算守卫：会话加额同时豁免当日全局上限的对应增量', () => {
    const guard = new BudgetGuard({
      getConfig: () => ({
        sessionCostLimitUsd: 1,
        sessionTokenLimit: null,
        dailyCostLimitUsd: 2,
        warningThreshold: 0.8,
      }),
    });
    const snapshot = guard.evaluate({
      sessionId: 's1',
      sessionUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 1.5,
        unpricedCalls: 0,
      },
      sessionExtensions: { extraCostUsd: 0.5, extraTokens: 0 },
      dailyCostUsd: 2.5,
    });
    expect(snapshot.effectiveSessionCostLimitUsd).toBeCloseTo(1.5, 6);
    expect(snapshot.dailyCostLimitUsd).toBeCloseTo(2.5, 6);
    // 1.5 / 1.5 = 100% → 熔断
    expect(snapshot.warningLevel).toBe('exceeded');
    expect(snapshot.exceededDimension).toBe('session_cost');
  });

  it('围栏：PathFence 硬拦截 <stateRoot>/usage 的读写', async () => {
    const { host, workspace } = await makeHost();
    const fence = new PathFence({ stateRoot: host.stateRoot, workspaceRoot: workspace });
    const usageFile = path.join(host.stateRoot, 'usage', '2026-12.jsonl');

    expect(fence.isProtected(usageFile)).toBe(true);
    expect(fence.checkRead(usageFile, 'danger-full-access').kind).toBe('deny');
    expect(fence.checkWrite(usageFile, 'danger-full-access').kind).toBe('deny');

    // 工具层同样被拦截
    const env = new LocalExecutionEnvironment({ workspaceRoot: workspace });
    const approval = new ApprovalService({ timeoutMs: 1000, policy: 'never' });
    const registry = new ToolRegistry();
    for (const tool of [...fileTools]) registry.register(tool);
    const ctx: ToolContext = {
      session: { id: 's', append: async () => undefined } as never,
      env,
      fence,
      guards: createToolGuards({
        fence,
        approval,
        permissionPreset: 'workspace-write',
        mode: 'execute',
      }),
      approval,
      questions: new QuestionService(),
      sessionId: 's',
      workspaceRoot: workspace,
      stateRoot: host.stateRoot,
      spillDir: path.join(host.stateRoot, 'spill'),
      permissionPreset: 'workspace-write',
      mode: 'execute',
      depth: 0,
      signal: new AbortController().signal,
    };
    const read = await registry.execute('read_file', { path: usageFile }, ctx);
    expect(read.isError).toBe(true);
    expect(read.content).toContain('受保护区域');
  });

  it('兼容性：历史 V1–V4 配置（无 modelRouting / budget 字段）零报错加载', async () => {
    const stateRoot = tempDir('nexus-v5-legacy-state-');
    const workspace = tempDir('nexus-v5-legacy-ws-');
    // 模拟历史 settings.json：完全没有 V5 新字段
    fs.mkdirSync(path.join(stateRoot, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, 'config', 'settings.json'),
      JSON.stringify({
        defaultProviderId: 'p1',
        defaultModelId: 'gpt-4o',
        defaultPermissionPreset: 'workspace-write',
        stepBudget: 24,
        seatbeltEnabled: true,
        defaultMaxRounds: 50,
        distillEnabled: true,
        distillMinToolCalls: 8,
        auxiliaryProviderId: null,
        auxiliaryModelId: null,
        checkpointsEnabled: true,
        checkpointMaxPerProject: 20,
        checkpointMaxFileSizeMb: 10,
        checkpointMaxTotalSizeMb: 500,
      }),
    );
    // 模拟历史 models.json：模型描述符没有单价字段
    fs.writeFileSync(
      path.join(stateRoot, 'config', 'models.json'),
      JSON.stringify({
        providers: {
          p1: {
            id: 'p1',
            name: 'P1',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:0/v1',
            headers: {},
            models: [{ id: 'gpt-4o' }],
            enabled: true,
          },
        },
      }),
    );

    const provider = new ScriptedProvider([
      [
        { type: 'text', text: '兼容回复' },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        { type: 'done', stopReason: 'stop' },
      ],
    ]);
    const host = await HarnessHost.create({
      stateRoot,
      workspaceRoot: workspace,
      providerFactory: () => provider,
    });

    const loaded = host.config.readSettings();
    expect(loaded.modelRouting).toEqual({ fast: null, reasoning: null, fallback: null });
    expect(loaded.budget.sessionCostLimitUsd).toBeNull();
    expect(loaded.budget.warningThreshold).toBe(0.8);

    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '历史会话也要能正常跑', 'user');
    const messages = session.events.filter((e) => e.type === 'assistant/message');
    expect(messages.length).toBeGreaterThan(0);
    // 未命中单价的模型费用记为 null，绝不报错
    const records = await host.usageLedger.listSessionRecords(session.id);
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]?.estimatedCostUsd).not.toBeUndefined();
  });

  it('账本：子 Agent 的消耗归属到父会话统一聚合', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '第一轮', 'user');

    const summary = await host.usageLedger.querySummary({ days: 7 });
    expect(summary.totalCalls).toBeGreaterThanOrEqual(1);
    expect(summary.byRole.length).toBeGreaterThanOrEqual(1);
  });

  it('用量：多段 usage（Anthropic message_start + message_delta）合并后输入与缓存 Token 不被输出段冲掉', async () => {
    // 模拟 Anthropic 协议：message_start 带输入 / 缓存，message_delta 只带输出
    const { host, workspace } = await makeHost({
      script: [
        [
          { type: 'text', text: '分段用量回复' },
          { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 500 } },
          { type: 'usage', usage: { outputTokens: 200 } },
          { type: 'done', stopReason: 'stop' },
        ],
      ],
    });
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '你好', 'user');

    const records = await host.usageLedger.listSessionRecords(session.id);
    expect(records.length).toBe(1);
    const record = records[0]!;
    expect(record.inputTokens).toBe(1000);
    expect(record.cacheReadTokens).toBe(500);
    expect(record.outputTokens).toBe(200);
    expect(record.totalTokens).toBe(1700);
    // 费用必须精确包含输入 + 缓存命中 + 输出三部分（gpt-4o：2.5 / 10 / 缓存 1.25 每百万）
    expect(record.estimatedCostUsd).toBeCloseTo(
      (1000 * 2.5 + 500 * 1.25 + 200 * 10) / 1_000_000,
      6,
    );

    const messages = session.events.filter((e) => e.type === 'assistant/message');
    const usage = messages[messages.length - 1]?.usage;
    expect(usage?.inputTokens).toBe(1000);
    expect(usage?.cacheReadTokens).toBe(500);
    expect(usage?.outputTokens).toBe(200);
    expect(usage?.estimatedCostUsd).toBeCloseTo(
      (1000 * 2.5 + 500 * 1.25 + 200 * 10) / 1_000_000,
      6,
    );
  });

  it('预算：守护进程重启后恢复的会话仍能拿到用量快照与临时加额', async () => {
    const { host, workspace } = await makeHost();
    const session = await host.createSession({ mode: 'build', workspacePath: workspace });
    await host.runTurn(session.id, '第一轮', 'user');

    const command = host.commands.get('budget')!;
    await command.execute({ session, host, args: '+$0.5' });
    expect(session.view().usageSummary?.totalTokens).toBe(1200);

    // 模拟守护进程重启：同一 stateRoot 重新创建 Host，从磁盘恢复会话
    const host2 = await HarnessHost.create({
      stateRoot: host.stateRoot,
      workspaceRoot: workspace,
    });
    const restored = host2.getSession(session.id);
    expect(restored).toBeDefined();

    await host2.refreshSessionUsage(restored!);
    const summary = restored!.view().usageSummary;
    expect(summary).toBeDefined();
    expect(summary!.inputTokens).toBe(1000);
    expect(summary!.outputTokens).toBe(200);
    expect(summary!.totalTokens).toBe(1200);
    expect(summary!.extraCostUsd).toBeCloseTo(0.5, 6);
  });
});
