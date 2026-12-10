import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  PermissionPreset,
  ProviderConfig,
  SessionView,
} from '@nexus/protocol';
import { nexusPaths, resolveStateRoot, sessionDir, type NexusPaths } from '../paths.js';
import { ConfigStore } from '../config/ConfigStore.js';
import { SecretSealer } from '../security/SecretSealer.js';
import { JsonlSessionLog } from '../session/JsonlSessionLog.js';
import { projectSessionView, projectSessionSummary } from '../session/SessionProjector.js';
import { LocalExecutionEnvironment } from '../env/LocalExecutionEnvironment.js';
import type { ExecutionEnvironment } from '../env/types.js';
import { PathFence } from '../sandbox/PathFence.js';
import { ApprovalService } from '../approval/ApprovalService.js';
import { QuestionService } from '../approval/QuestionService.js';
import { ToolRegistry } from '../tools/ToolRegistry.js';
import { createToolGuards } from '../tools/guards.js';
import { fileTools } from '../tools/builtin/fileTools.js';
import { bashTool } from '../tools/builtin/bashTool.js';
import { askUserTool } from '../tools/builtin/askUserTool.js';
import { OpenAiCompatibleProvider } from '../llm/OpenAiCompatibleProvider.js';
import { AnthropicProvider } from '../llm/AnthropicProvider.js';
import type { LlmProvider } from '../llm/types.js';
import { AgentLoop } from '../loop/AgentLoop.js';
import { SystemPromptAssembler, type SkillCatalogEntry } from '../loop/SystemPromptAssembler.js';
import { compactSession } from '../loop/Compactor.js';
import { Session } from './Session.js';
import { SlashCommandRegistry, type HostFacade, type SlashCommandContext } from '../commands/types.js';
import { registerBasicCommands } from '../commands/basicCommands.js';
import { registerPlanCommands } from '../commands/planCommands.js';
import { PlanMode } from '../plan/PlanMode.js';
import { SkillLoader, type SkillMeta } from '../skills/SkillLoader.js';
import { McpHub, type McpServerStatus } from '../mcp/McpHub.js';
import { SubagentManager } from '../subagent/SubagentManager.js';
import { planSubmitTool } from '../tools/builtin/planSubmitTool.js';
import { skillReadTool } from '../tools/builtin/skillReadTool.js';
import { spawnSubagentTool } from '../tools/builtin/spawnSubagentTool.js';
import { goalManageTool } from '../tools/builtin/goalManageTool.js';
import { GoalDriver } from '../goal/GoalDriver.js';
import { CronScheduler } from '../cron/CronScheduler.js';
import { PluginRegistry } from '../plugins/PluginRegistry.js';
import { createSessionStatsPlugin } from '../plugins/examples/sessionStatsPlugin.js';
import type { NexusPlugin } from '../plugins/types.js';
import { isSeatbeltAvailable } from '../sandbox/seatbelt.js';

export interface HarnessHostOptions {
  stateRoot?: string;
  /** 默认工作目录（Chat 会话使用）。 */
  workspaceRoot?: string;
  env?: ExecutionEnvironment;
  /** 自定义模型提供方构造（测试注入 Fake Provider 使用）。 */
  providerFactory?: (provider: ProviderConfig) => LlmProvider;
  /** 执行环境类型（插件可注册同名工厂覆盖默认的 LocalExecutionEnvironment）。 */
  environmentKind?: string;
}

export interface SessionRuntime {
  session: Session;
  approval: ApprovalService;
  questions: QuestionService;
  queue: string[];
  processing: boolean;
  currentLoop: AgentLoop | null;
  skillContext: string[];
}

/**
 * HarnessHost：内核组合根。
 * 负责会话生命周期、队列调度、工具/命令注册与对外门面。
 */
export class HarnessHost implements HostFacade {
  readonly stateRoot: string;
  readonly paths: NexusPaths;
  readonly config: ConfigStore;
  readonly registry = new ToolRegistry();
  readonly commands = new SlashCommandRegistry();
  readonly assembler = new SystemPromptAssembler();
  readonly planMode = new PlanMode();
  readonly skillLoader: SkillLoader;
  readonly mcpHub = new McpHub();
  readonly subagents: SubagentManager;
  readonly plugins = new PluginRegistry();
  readonly goalDriver: GoalDriver;
  readonly cron: CronScheduler;

  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly defaultWorkspaceRoot: string;
  private readonly envFactory: (workspaceRoot: string) => ExecutionEnvironment;
  private readonly providerFactory?: (provider: ProviderConfig) => LlmProvider;
  private readonly environmentKind: string;
  private skills: SkillCatalogEntry[] = [];
  private seatbeltAvailable = false;

  private constructor(options: HarnessHostOptions) {
    this.stateRoot = resolveStateRoot(options.stateRoot);
    this.paths = nexusPaths(this.stateRoot);
    this.config = new ConfigStore(this.paths, new SecretSealer(this.paths.localKeyFile));
    this.defaultWorkspaceRoot = path.resolve(
      options.workspaceRoot ?? path.join(this.stateRoot, 'workspace'),
    );
    this.providerFactory = options.providerFactory;
    this.environmentKind = options.environmentKind ?? 'local';
    this.envFactory = options.env
      ? () => options.env as ExecutionEnvironment
      : (root: string) => new LocalExecutionEnvironment({ workspaceRoot: root });

    this.skillLoader = new SkillLoader({ stateRoot: this.stateRoot });
    this.subagents = new SubagentManager({
      stateRoot: this.stateRoot,
      tools: this.registry,
      assembler: this.assembler,
      skills: [],
      // 必须基于父会话解析模型，否则多会话场景会错绑到第 0 个会话的模型
      resolveModel: (parent: Session) => ({
        providerId: parent.providerId,
        modelId: parent.modelId,
        provider: this.createProvider(parent),
      }),
      resolveProvider: (providerId: string) => {
        const provider = this.config.readProviders()[providerId];
        if (!provider) return null;
        return this.providerFactory ? this.providerFactory(provider) : buildProvider(provider);
      },
    });

    for (const tool of [...fileTools, bashTool, askUserTool, planSubmitTool, skillReadTool, spawnSubagentTool, goalManageTool]) {
      this.registry.register(tool);
    }
    registerBasicCommands(this.commands);
    registerPlanCommands(this.commands);
    this.registerGoalCommand();

    this.goalDriver = new GoalDriver({
      runTurn: (sessionId, prompt) => this.runTurn(sessionId, prompt, 'goal'),
      hasPendingUserInput: (sessionId) => (this.runtimes.get(sessionId)?.queue.length ?? 0) > 0,
      hasRunningSubagents: () => this.subagents.activeCount > 0,
      defaultMaxRounds: 50,
    });

    this.cron = new CronScheduler({
      config: this.config,
      trigger: (task) => this.triggerCronTask(task),
    });
  }

  static async create(options: HarnessHostOptions = {}): Promise<HarnessHost> {
    const host = new HarnessHost(options);
    await host.ensureDirs();

    // 插件必须在 create() 里 await 注册：setup() 可能是异步的，
    // 只有等它完成后再同步工具与命令，扩展点才真正生效。
    await host.registerPlugin(createSessionStatsPlugin());

    // 探测 Seatbelt（macOS sandbox-exec）可用性
    try {
      const settings = host.config.readSettings();
      if (settings.seatbeltEnabled !== false) {
        host.setSeatbeltAvailable(await isSeatbeltAvailable());
      }
    } catch {
      host.setSeatbeltAvailable(false);
    }

    // 扫描技能目录
    try {
      await host.refreshSkills();
    } catch {
      /* 技能扫描失败不阻塞启动 */
    }

    // 连接 MCP Server（单个连接失败只记录状态，不阻塞启动）
    try {
      await host.reloadMcpServers();
    } catch {
      /* MCP 连接失败不阻塞启动 */
    }

    await host.loadSessionsFromDisk();
    return host;
  }

  /** 注册插件并立即把其工具 / 命令挂载到内核。 */
  async registerPlugin(plugin: NexusPlugin): Promise<void> {
    await this.plugins.register(plugin);
    this.applyPlugins();
  }

  private async ensureDirs(): Promise<void> {
    for (const dir of [
      this.paths.configDir,
      this.paths.secretsDir,
      this.paths.skillsDir,
      this.paths.workspaceDir,
      this.paths.spillDir,
      this.paths.sessionsDir,
    ]) {
      await fsp.mkdir(dir, { recursive: true });
    }
  }

  /** 从磁盘恢复全部会话（含崩溃自愈）。 */
  private async loadSessionsFromDisk(): Promise<void> {
    const dir = this.paths.sessionsDir;
    if (!fs.existsSync(dir)) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const logPath = path.join(dir, entry.name, 'log.jsonl');
      if (!fs.existsSync(logPath)) continue;
      const { log, events } = await JsonlSessionLog.open(logPath);
      const created = events.find((e) => e.type === 'session/created');
      const workspaceRoot =
        created && created.type === 'session/created'
          ? created.workspacePath
          : this.defaultWorkspaceRoot;
      const session = this.buildSessionFromEvents(entry.name, log, events, workspaceRoot);
      this.runtimes.set(session.id, this.createRuntime(session));
      this.restoreGoalState(session);
    }
  }

  /** 重启后恢复 Goal 状态：activation 一律 disarmed，需用户 /goal resume。 */
  private restoreGoalState(session: Session): void {
    const goalEvents = session.events.filter((e) => e.type === 'goal/change');
    const last = goalEvents[goalEvents.length - 1];
    if (!last || last.type !== 'goal/change') return;
    this.goalDriver.restore(
      session,
      last.goal,
      last.phase,
      last.roundsStarted,
      last.maxRounds,
    );
  }

  private buildSessionFromEvents(
    id: string,
    log: JsonlSessionLog,
    events: Session['events'],
    workspaceRoot: string,
  ): Session {
    const view = projectSessionView(id, events);
    const created = events.find((e) => e.type === 'session/created');
    const session = new Session({
      id,
      mode: view.mode,
      workspaceRoot,
      stateRoot: this.stateRoot,
      log,
      events,
      permissionPreset: view.permissionPreset,
      providerId: view.providerId,
      modelId: view.modelId,
      title: view.title,
      parentSessionId: view.parentSessionId ?? undefined,
    });
    // 重启后若方案仍在规划 / 审阅阶段，必须恢复 /plan 模式，否则网关会放开写操作
    if (view.plan.phase === 'active' || view.plan.phase === 'reviewing') {
      session.planMode = 'plan';
    }
    return session;
  }

  private createRuntime(session: Session): SessionRuntime {
    const approval = new ApprovalService({
      timeoutMs: 300_000,
      onRequest: (pending) => {
        void session.append({
          type: 'approval/asked',
          approvalId: pending.approvalId,
          toolName: pending.toolName,
          title: pending.title,
          detail: pending.detail ?? '',
          reason: pending.reason,
          target: pending.target,
          params: pending.params ?? {},
        });
      },
      onDecide: (approvalId, decision, note) => {
        void session.append({
          type: 'approval/decided',
          approvalId,
          decision,
          note,
        });
      },
    });

    const questions = new QuestionService({
      onRequest: () => {
        /* 问题状态由会话视图从 tool/call 投影，事件在 tool/result 落盘 */
      },
    });

    return { session, approval, questions, queue: [], processing: false, currentLoop: null, skillContext: [] };
  }

  /** 把插件注册的工具与命令挂载到内核。 */
  private applyPlugins(): void {
    for (const tool of this.plugins.getTools()) this.registry.register(tool);
    for (const cmd of this.plugins.getCommands()) this.commands.register(cmd);
  }

  private registerGoalCommand(): void {
    this.commands.register({
      name: 'goal',
      description: '查看 / 开启 / 暂停 / 恢复 / 清除自动续跑目标',
      usage: '/goal [目标 | pause | resume | clear]',
      async execute({ session, host, args }) {
        const message = await host.goalCommand(session, args);
        return { message, handled: true };
      },
    });
  }

  /** Cron 任务触发：创建（或复用）绑定工作区的会话并执行一轮。 */
  private async triggerCronTask(task: {
    id: string;
    prompt: string;
    workspacePath: string | null;
    sessionId: string | null;
    permissionPreset: 'read-only' | 'workspace-write' | 'danger-full-access';
  }): Promise<void> {
    let session = task.sessionId ? this.getSession(task.sessionId) : undefined;
    if (!session) {
      session = await this.createSession({
        mode: task.workspacePath ? 'build' : 'chat',
        workspacePath: task.workspacePath ?? undefined,
        title: `定时任务：${task.id}`,
      });
      await this.setPermissionPreset(session, task.permissionPreset);
    }
    await this.runTurn(session.id, task.prompt, 'cron');
  }
  /* --------------------------- 会话管理 --------------------------- */

  async createSession(options: {
    mode: 'chat' | 'build';
    workspacePath?: string;
    title?: string;
  }): Promise<Session> {
    const workspaceRoot = path.resolve(
      options.workspacePath?.trim()
        ? options.workspacePath
        : options.mode === 'chat'
          ? this.defaultWorkspaceRoot
          : process.cwd(),
    );
    await fsp.mkdir(workspaceRoot, { recursive: true });

    const id = `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
    const dir = sessionDir(this.stateRoot, id);
    await fsp.mkdir(dir, { recursive: true });

    const { log } = await JsonlSessionLog.open(path.join(dir, 'log.jsonl'));
    const settings = this.config.readSettings();
    const session = new Session({
      id,
      mode: options.mode,
      workspaceRoot,
      stateRoot: this.stateRoot,
      log,
      events: [],
      permissionPreset: settings.defaultPermissionPreset,
      providerId: settings.defaultProviderId,
      modelId: settings.defaultModelId,
      title: options.title ?? '新会话',
    });
    await session.append({
      type: 'session/created',
      mode: options.mode,
      workspacePath: workspaceRoot,
      title: options.title,
    });
    if (settings.defaultProviderId && settings.defaultModelId) {
      await session.append({
        type: 'model/change',
        providerId: settings.defaultProviderId,
        modelId: settings.defaultModelId,
      });
    }
    await session.append({
      type: 'permission/change',
      preset: settings.defaultPermissionPreset,
    });

    const runtime = this.createRuntime(session);
    this.runtimes.set(id, runtime);
    await this.refreshSkills(workspaceRoot);
    return session;
  }

  getSession(id: string): Session | undefined {
    return this.runtimes.get(id)?.session;
  }

  listSessions(): SessionView[] {
    return [...this.runtimes.values()].map((rt) => rt.session.view());
  }

  listSessionSummaries(): ReturnType<typeof projectSessionSummary>[] {
    return [...this.runtimes.values()].map((rt) => projectSessionSummary(rt.session.id, rt.session.events));
  }

  async deleteSession(id: string): Promise<boolean> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    this.runtimes.delete(id);
    runtime.approval.cancelAll();
    runtime.questions.cancelAll();
    // 释放挂起的方案审阅，避免 drain 队列永久死锁
    this.planMode.cancel(id);
    await fsp.rm(path.join(sessionDir(this.stateRoot, id)), { recursive: true, force: true });
    return true;
  }

  /* --------------------------- 输入调度 --------------------------- */

  /** 提交用户输入（普通消息或斜杠命令）。 */
  async submit(sessionId: string, content: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) throw new Error(`会话不存在：${sessionId}`);

    // /stop 在会话正忙（或有活跃 Goal）时必须立即生效，不能排在队列里干等
    if (content.trim() === '/stop') {
      const goal = this.goalDriver.state(runtime.session);
      if (runtime.currentLoop || goal.phase === 'active') {
        const stopped = await this.stopSession(sessionId);
        await runtime.session.append({ type: 'user/message', content: '/stop', source: 'user' });
        await runtime.session.append({
          type: 'assistant/message',
          content: stopped ? '已请求中止当前轮次。' : '当前没有正在运行的轮次。',
          toolCalls: [],
        });
        return;
      }
    }

    runtime.queue.push(content);
    void this.drain(runtime);
  }

  private async drain(runtime: SessionRuntime): Promise<void> {
    if (runtime.processing) return;
    runtime.processing = true;
    try {
      while (runtime.queue.length > 0) {
        const input = runtime.queue.shift();
        if (input === undefined) break;
        await this.handleInput(runtime, input);
      }
    } finally {
      runtime.processing = false;
    }
  }

  private async handleInput(runtime: SessionRuntime, input: string): Promise<void> {
    const { session } = runtime;
    const parsed = SlashCommandRegistry.parse(input);
    if (parsed) {
      const command = this.commands.get(parsed.name);
      if (command) {
        const ctx: SlashCommandContext = { session, host: this, args: parsed.args };
        const result = await command.execute(ctx);
        if (result.handled) {
          const turnId = randomUUID();
          await session.append({ type: 'turn/start', turnId, prompt: input, source: 'user' });
          await session.append({ type: 'user/message', content: input, source: 'user' });
          await session.append({
            type: 'assistant/message',
            content: result.message,
            toolCalls: [],
          });
          await session.append({ type: 'turn/end', turnId, reason: 'completed' });
          if (!session.title || session.title === '新会话') session.title = input;
          await this.goalDriver.afterTurn(session);
          return;
        }
        if (result.transformedPrompt) {
          // 用户消息先落盘，再触发模型轮次：保证日志里「用户消息在前、模型探索在后」
          await session.append({ type: 'user/message', content: input, source: 'user' });
          await this.runTurn(session.id, result.transformedPrompt, 'user');
          return;
        }
      } else {
        // 内置 / 插件命令都没命中：尝试按同名 SKILL.md 激活技能
        await this.refreshSkills(session.workspaceRoot);
        if (this.skillLoader.get(parsed.name)) {
          await this.activateSkill(session, parsed.name, parsed.args);
          return;
        }
      }
    }
    await this.runTurn(runtime.session.id, input, 'user');
  }

  /** 执行一个轮次（用户 / goal / cron 共用）。 */
  async runTurn(
    sessionId: string,
    prompt: string,
    source: 'user' | 'goal' | 'cron' | 'plugin',
  ): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) throw new Error(`会话不存在：${sessionId}`);
    const { session } = runtime;
    const provider = this.createProvider(session);
    if (!provider) {
      await session.append({ type: 'user/message', content: prompt, source });
      await session.append({
        type: 'assistant/message',
        content: '尚未配置可用模型。请先通过 Web「能力中心」或 `nexus model add` 配置模型提供商。',
        toolCalls: [],
      });
      return;
    }
    const model = session.modelId ?? '';
    const env = this.createEnvironment(session);
    const fence = new PathFence({
      stateRoot: this.stateRoot,
      workspaceRoot: session.workspaceRoot,
    });

    // 无人值守的定时任务不允许弹审批：审批策略固定 never，避免卡死 5 分钟
    const approval =
      source === 'cron'
        ? new ApprovalService({ policy: 'never' })
        : runtime.approval;

    const loop = new AgentLoop({
      session,
      provider,
      model,
      registry: this.registry,
      approval,
      questions: runtime.questions,
      fence,
      env,
      stateRoot: this.stateRoot,
      assembler: this.assembler,
      skills: this.skills,
      skillLoader: this.skillLoader,
      plan: this.planMode,
      subagents: this.subagents,
      goal: this.goalDriver,
      plugins: this.plugins,
      stepBudget: this.config.readSettings().stepBudget,
      seatbeltAvailable: this.seatbeltAvailable,
    });
    runtime.currentLoop = loop;
    try {
      await loop.runTurn(prompt, source);
    } finally {
      runtime.currentLoop = null;
      await this.goalDriver.afterTurn(session);
    }
  }

  /**
   * 停止会话：中止当前轮次、取消所有挂起的审批 / 提问 / 方案审阅，
   * 并暂停正在自动续跑的 Goal（否则 runTurn 的 finally 会立刻拉起下一轮）。
   */
  async stopSession(sessionId: string): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    let stopped = false;

    if (runtime.currentLoop) {
      runtime.currentLoop.cancel();
      stopped = true;
    }
    runtime.approval.cancelAll();
    runtime.questions.cancelAll();
    if (this.planMode.cancel(sessionId)) stopped = true;

    // 即使当前恰好处在两轮之间的空档（没有 currentLoop），只要 Goal 还是 active 就必须暂停
    const goal = this.goalDriver.state(runtime.session);
    if (goal.phase === 'active') {
      await this.goalDriver.pause(runtime.session);
      stopped = true;
    }
    return stopped;
  }

  /* --------------------------- 模型配置 --------------------------- */

  /** 创建会话的执行环境：优先使用插件注册的环境工厂，否则回退默认实现。 */
  private createEnvironment(session: Session): ExecutionEnvironment {
    const factory = this.plugins.getEnvironmentFactory(this.environmentKind);
    if (factory) return factory(session.workspaceRoot);
    return this.envFactory(session.workspaceRoot);
  }

  createProvider(session: Session): LlmProvider | null {
    const providers = this.config.readProviders();
    const providerId = session.providerId;
    const modelId = session.modelId;
    if (!providerId) return null;
    const provider = providers[providerId];
    if (!provider) return null;
    if (this.providerFactory) return this.providerFactory(provider);
    return buildProvider(provider);
  }

  async setPermissionPreset(session: Session, preset: PermissionPreset): Promise<void> {
    session.permissionPreset = preset;
    await session.append({ type: 'permission/change', preset });
  }

  async setModel(session: Session, providerId: string, modelId: string): Promise<void> {
    session.providerId = providerId;
    session.modelId = modelId;
    await session.append({ type: 'model/change', providerId, modelId });
  }

  /* --------------------------- 审批与提问 --------------------------- */

  async decideApproval(
    sessionId: string,
    approvalId: string,
    decision: 'allowed-once' | 'rejected',
    note?: string,
  ): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    return runtime.approval.decide(approvalId, decision, note);
  }

  async answerQuestion(sessionId: string, questionId: string, answer: string | string[]): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    return runtime.questions.answer(questionId, answer);
  }

  /* --------------------------- 其他门面方法 --------------------------- */

  async compact(session: Session): Promise<string> {
    const provider = this.createProvider(session);
    if (!provider) return '尚未配置模型，无法压缩上下文。';
    return compactSession(session, provider, session.modelId ?? '');
  }

  listSkillNames(): string[] {
    return this.skills.map((s) => s.name);
  }

  /** 读取 mcp.json 并连接全部启用的 MCP Server，把工具注册进 ToolRegistry。 */
  async reloadMcpServers(): Promise<McpServerStatus[]> {
    const config = this.config.readMcp();
    for (const tool of this.mcpHub.listTools()) this.registry.unregister(tool.name);
    const statuses: McpServerStatus[] = [];
    for (const [name, server] of Object.entries(config.mcpServers)) {
      if (!server.enabled) continue;
      const status = await this.mcpHub.connect({ ...server, name: server.name || name });
      for (const tool of this.mcpHub.listTools()) {
        if (tool.name.startsWith(`mcp__${name}__`)) this.registry.register(tool);
      }
      statuses.push(status);
    }
    return statuses;
  }

  listMcpStatuses(): McpServerStatus[] {
    return this.mcpHub.listStatuses();
  }

  listSkills(): SkillMeta[] {
    return this.skillLoader.list();
  }

  /** 重新扫描技能目录并同步系统提示词用的技能清单。 */
  async refreshSkills(workspaceRoot?: string): Promise<SkillMeta[]> {
    const found = await this.skillLoader.scan(workspaceRoot);
    this.skills = found.map((s) => ({ name: s.name, description: s.description, path: s.path }));
    return found;
  }

  async activateSkill(session: Session, skillName: string, args: string): Promise<string> {
    await this.refreshSkills(session.workspaceRoot);
    const skill = this.skillLoader.get(skillName);
    if (!skill) return `未找到技能：${skillName}`;
    const body = await fsp.readFile(skill.path, 'utf8');
    const content = args
      ? `${body}\n\n## 用户附加指令\n${args}`
      : body;
    // 先把用户的斜杠输入落盘，再触发模型轮次，保证「用户消息在前、模型输出在后」
    await session.append({
      type: 'user/message',
      content: args ? `/${skillName} ${args}` : `/${skillName}`,
      source: 'user',
    });
    await this.runTurn(
      session.id,
      `请严格按照以下技能说明执行任务：\n\n${content}`,
      'user',
    );
    return `已加载技能 ${skillName}`;
  }

  setSkills(skills: SkillCatalogEntry[]): void {
    this.skills = skills;
  }

  setSeatbeltAvailable(value: boolean): void {
    this.seatbeltAvailable = value;
  }

  async setPlanPhase(session: Session, phase: 'active' | 'off'): Promise<void> {
    if (phase === 'active') await this.planMode.activate(session);
    else await this.planMode.deactivate(session);
  }

  planState(session: Session): { phase: string; markdownPlan?: string; title?: string } {
    const state = this.planMode.state(session);
    return { phase: state.phase, markdownPlan: state.markdownPlan, title: state.title };
  }

  async submitPlanDecision(
    session: Session,
    decision: 'approve' | 'revise',
    feedback?: string,
  ): Promise<string> {
    return this.planMode.decide(session, decision, feedback);
  }

  goalState(session: Session): {
    phase: string;
    goal: string;
    roundsStarted: number;
    maxRounds: number;
    activation: string;
  } {
    const view = projectSessionView(session.id, session.events);
    return {
      phase: view.goal.phase,
      goal: view.goal.goal,
      roundsStarted: view.goal.roundsStarted,
      maxRounds: view.goal.maxRounds,
      activation: view.goal.activation,
    };
  }

  async goalCommand(session: Session, args: string): Promise<string> {
    return this.goalDriver.handleCommand(session, args);
  }
}

export function buildProvider(provider: ProviderConfig): LlmProvider {
  if (provider.protocol === 'anthropic') {
    return new AnthropicProvider({
      id: provider.id,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      defaultHeaders: provider.headers,
    });
  }
  return new OpenAiCompatibleProvider({
    id: provider.id,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    defaultHeaders: provider.headers,
  });
}
