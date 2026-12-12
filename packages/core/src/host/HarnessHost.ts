import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  PermissionPreset,
  ProviderConfig,
  SessionEnvironment,
  SessionView,
  SshProfile,
  CronRunRecord,
  CronTask,
  WebhookConfig,
  ContextBudgetSnapshot,
  ContextCompactResult,
  PluginSummary,
} from '@nexus/protocol';
import { nexusPaths, resolveStateRoot, sessionDir, type NexusPaths } from '../paths.js';
import { ConfigStore } from '../config/ConfigStore.js';
import { SecretSealer } from '../security/SecretSealer.js';
import { JsonlSessionLog } from '../session/JsonlSessionLog.js';
import { projectSessionView, projectSessionSummary } from '../session/SessionProjector.js';
import { forkSessionEvents } from '../session/SessionForker.js';
import { exportSessionMarkdown as renderSessionMarkdown, sanitizeExportText } from '../session/SessionExporter.js';
import { LocalExecutionEnvironment } from '../env/LocalExecutionEnvironment.js';
import type { ExecutionEnvironment } from '../env/types.js';
import { knownRemoteHomeOf, resolveEffectiveWorkspaceRoot } from '../env/types.js';
import { SshExecutionEnvironment } from '../env/ssh/SshExecutionEnvironment.js';
import { OpenSshTransport } from '../env/ssh/OpenSshTransport.js';
import type { SshTransport } from '../env/ssh/SshTransport.js';
import { CheckpointManager } from '../checkpoints/CheckpointManager.js';
import { WorkspaceDiffService } from '../checkpoints/WorkspaceDiffService.js';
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
import { ModelRouter } from '../llm/ModelRouter.js';
import { UsageLedger } from '../usage/UsageLedger.js';
import { BudgetGuard, sumBudgetExtensions } from '../usage/BudgetGuard.js';
import { estimateUsageCost } from '../usage/pricing.js';
import { registerBudgetCommand } from '../commands/budgetCommands.js';
import { registerSessionCommands } from '../commands/sessionCommands.js';
import { registerKnowledgeCommand } from '../commands/knowledgeCommands.js';
import { kbListTool, kbSearchTool } from '../tools/builtin/knowledgeTools.js';
import { KnowledgeStore } from '../knowledge/KnowledgeStore.js';
import { VoiceService } from '../voice/VoiceService.js';
import { FeishuDocService } from '../channels/feishu/FeishuDocService.js';
import { createLazyFeishuDocApi } from '../channels/feishu/FeishuDocApi.js';
import type { FeishuDocApi } from '../channels/feishu/FeishuDocApi.js';
import { createFeishuDocApiFromConfig } from '../channels/feishu/feishuDocFactory.js';
import { registerFeishuDocCommand } from '../commands/feishuCommands.js';
import {
  feishuDocListTool,
  feishuDocReadTool,
  feishuDocImportTool,
} from '../tools/builtin/feishuDocTools.js';
import { Session } from './Session.js';
import { SlashCommandRegistry, type HostFacade, type SlashCommandContext } from '../commands/types.js';
import { registerBasicCommands } from '../commands/basicCommands.js';
import { registerPlanCommands } from '../commands/planCommands.js';
import { registerRollbackCommand } from '../commands/rollbackCommands.js';
import { PlanMode } from '../plan/PlanMode.js';
import { SkillLoader, type SkillMeta } from '../skills/SkillLoader.js';
import { SkillManager } from '../skills/SkillManager.js';
import { McpHub, type McpServerStatus } from '../mcp/McpHub.js';
import { SubagentManager } from '../subagent/SubagentManager.js';
import { planSubmitTool } from '../tools/builtin/planSubmitTool.js';
import { skillReadTool } from '../tools/builtin/skillReadTool.js';
import { spawnSubagentTool } from '../tools/builtin/spawnSubagentTool.js';
import { goalManageTool } from '../tools/builtin/goalManageTool.js';
import { readAttachmentTool } from '../tools/builtin/readAttachmentTool.js';
import { GoalDriver } from '../goal/GoalDriver.js';
import { CronScheduler, type CronTriggerOutcome } from '../cron/CronScheduler.js';
import { CronRunStore } from '../cron/CronRunStore.js';
import { WebhookStore } from '../cron/WebhookStore.js';
import { ContextMeter, DEFAULT_CONTEXT_WINDOW } from '../loop/ContextMeter.js';
import { PluginRegistry } from '../plugins/PluginRegistry.js';
import { createSessionStatsPlugin } from '../plugins/examples/sessionStatsPlugin.js';
import { MemoryPlugin } from '../plugins/builtin/memoryPlugin.js';
import { DistillPlugin } from '../plugins/builtin/distillPlugin.js';
import { WebToolsPlugin } from '../plugins/builtin/webToolsPlugin.js';
import { ChannelManager } from '../channels/ChannelManager.js';
import { MemoryStore } from '../memory/MemoryStore.js';
import { SessionSearchIndex } from '../memory/SessionSearchIndex.js';
import { DraftStore } from '../drafts/DraftStore.js';
import { DistillEngine } from '../distill/DistillEngine.js';
import { AttachmentStore } from '../attachments/AttachmentStore.js';
import {
  inferModelVision,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type AttachmentRef,
  type FeishuChannelConfig,
  type MessageOrigin,
  type SessionBudgetSnapshot,
} from '@nexus/protocol';
import type { FeishuTransport } from '../channels/feishu/FeishuTransport.js';
import { FeishuChannelPlugin } from '../plugins/builtin/feishuChannelPlugin.js';
import { SshEnvironmentPlugin } from '../plugins/builtin/sshEnvironmentPlugin.js';
import type { ChannelStatusSnapshot } from '../plugins/types.js';
import type { NexusPlugin } from '../plugins/types.js';
import { isSeatbeltAvailable } from '../sandbox/seatbelt.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { BrowserSessionManager } from '../browser/BrowserSessionManager.js';
import { browserTools } from '../tools/builtin/browserTools.js';
import { subagentControlTools } from '../tools/builtin/subagentControlTools.js';

export interface HarnessHostOptions {
  stateRoot?: string;
  /** 默认工作目录（Chat 会话使用）。 */
  workspaceRoot?: string;
  env?: ExecutionEnvironment;
  /** 自定义模型提供方构造（测试注入 Fake Provider 使用）。 */
  providerFactory?: (provider: ProviderConfig) => LlmProvider;
  /** 执行环境类型（插件可注册同名工厂覆盖默认的 LocalExecutionEnvironment）。 */
  environmentKind?: string;
  /**
   * V3：飞书传输层工厂（测试与交付自检注入 Mock 实现，实现完全离线的验证）。
   * 留空时使用官方 SDK 的真实长连接。
   */
  feishuTransportFactory?: (config: FeishuChannelConfig) => FeishuTransport;
  /**
   * V4：SSH 传输层工厂（测试注入 LoopbackSshTransport，实现完全离线的验证）。
   * 留空时使用系统 OpenSSH 客户端。
   */
  sshTransportFactory?: (profile: SshProfile, keyPath: string | undefined) => SshTransport;
  /**
   * V8：飞书云文档访问工厂（测试与交付自检注入 Mock 实现，实现完全离线的验证）。
   * 留空时按飞书通道凭据创建官方 SDK 客户端。
   */
  feishuDocApiFactory?: () => FeishuDocApi | undefined;
}

export interface SessionRuntime {
  session: Session;
  approval: ApprovalService;
  questions: QuestionService;
  queue: QueuedInput[];
  processing: boolean;
  currentLoop: AgentLoop | null;
  skillContext: string[];
}

/** 队列中的一次输入（文本 + 可选图片附件 + 来源通道）。 */
export interface QueuedInput {
  content: string;
  attachments: AttachmentRef[];
  origin?: MessageOrigin;
  /** V8：输入方式（voice = 语音转写写入）。 */
  inputMode?: 'text' | 'voice';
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
  /** V11：技能管理器（工作台内核：增删改查 / 启停 / 模板 / 导入导出）。 */
  readonly skillManager: SkillManager;
  readonly mcpHub = new McpHub();
  readonly subagents: SubagentManager;
  readonly plugins = new PluginRegistry();
  readonly goalDriver: GoalDriver;
  readonly cron: CronScheduler;
  /** V2：三层长期记忆仓库。 */
  readonly memoryStore: MemoryStore;
  /** V2：跨会话检索索引。 */
  readonly searchIndex: SessionSearchIndex;
  /** V2：草稿池。 */
  readonly draftStore: DraftStore;
  /** V2：复盘提炼引擎。 */
  readonly distillEngine: DistillEngine;
  /** V3：多模态图片附件仓库。 */
  readonly attachmentStore: AttachmentStore;
  /** V7：纯 TS 离线本地知识库。 */
  readonly knowledgeStore: KnowledgeStore;
  /** V8：飞书云文档互通服务（凭据惰性解析）。 */
  readonly feishuDocs: FeishuDocService;
  /** V8：OpenAI 兼容语音服务（STT / TTS）。 */
  readonly voiceService: VoiceService;
  /** V3：外部通道管理器（飞书等）。 */
  readonly channels: ChannelManager;
  /** V4：零侵入影子快照管理器。 */
  readonly checkpoints: CheckpointManager;
  /** V4：工作区变更审查服务。 */
  readonly workspaceDiff: WorkspaceDiffService;
  /** V5：多模型角色路由器（角色解析 + 429/5xx 故障自动回退）。 */
  readonly modelRouter: ModelRouter;
  /** V5：Token / 费用账本（按月分片 JSONL）。 */
  readonly usageLedger: UsageLedger;
  /** V5：分级预算熔断器（80% 预警 + 100% 熔断）。 */
  readonly budgetGuard: BudgetGuard;
  /** V9：浏览器会话管理器（纯 TS CDP 驱动）。 */
  readonly browser: BrowserSessionManager;
  /** V10：Cron 运行历史仓库（JSONL 持久化）。 */
  readonly cronRuns: CronRunStore;
  /** V10：入站 Webhook 仓库（密钥 nx1: 加密存储）。 */
  readonly webhooks: WebhookStore;
  /** V10：上下文水位计量与本地压缩器。 */
  readonly contextMeter: ContextMeter;
  /** V5：会话预算快照缓存（投影进会话视图）。 */
  private readonly usageSnapshots = new Map<string, SessionBudgetSnapshot>();

  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly defaultWorkspaceRoot: string;
  private readonly envFactory: (workspaceRoot: string) => ExecutionEnvironment;
  private readonly sshTransportFactory?: (profile: SshProfile, keyPath: string | undefined) => SshTransport;
  private readonly providerFactory?: (provider: ProviderConfig) => LlmProvider;
  private readonly feishuDocApiFactory?: () => FeishuDocApi | undefined;
  private readonly environmentKind: string;
  private skills: SkillCatalogEntry[] = [];
  private seatbeltAvailable = false;
  /** V5：模型路由告警（例如槽位 Provider 被禁用后的自动回落）。 */
  private readonly pendingWarnings: string[] = [];

  private constructor(options: HarnessHostOptions) {
    this.stateRoot = resolveStateRoot(options.stateRoot);
    this.paths = nexusPaths(this.stateRoot);
    this.config = new ConfigStore(this.paths, new SecretSealer(this.paths.localKeyFile));
    this.defaultWorkspaceRoot = path.resolve(
      options.workspaceRoot ?? path.join(this.stateRoot, 'workspace'),
    );
    this.providerFactory = options.providerFactory;
    this.feishuDocApiFactory = options.feishuDocApiFactory;
    this.environmentKind = options.environmentKind ?? 'local';
    this.envFactory = options.env
      ? () => options.env as ExecutionEnvironment
      : (root: string) => new LocalExecutionEnvironment({ workspaceRoot: root });
    this.sshTransportFactory = options.sshTransportFactory;

    this.modelRouter = new ModelRouter({
      getSettings: () => this.config.readSettings(),
      getProviders: () => this.config.readProviders(),
      createProvider: (providerId) => {
        const provider = this.config.readProviders()[providerId];
        if (!provider) return null;
        return this.providerFactory ? this.providerFactory(provider) : buildProvider(provider);
      },
      onWarning: (message) => {
        this.pendingWarnings.push(message);
      },
    });

    this.usageLedger = new UsageLedger({
      stateRoot: this.stateRoot,
      getModelDescriptor: (providerId, modelId) => {
        const provider = this.config.readProviders()[providerId];
        return provider?.models.find((m) => m.id === modelId);
      },
    });
    this.budgetGuard = new BudgetGuard({
      getConfig: () => this.config.readSettings().budget,
    });

    this.skillManager = new SkillManager({ stateRoot: this.stateRoot });
    this.skillLoader = new SkillLoader({ stateRoot: this.stateRoot });
    this.channels = new ChannelManager({
      plugins: this.plugins,
      onStatusChange: (snapshot) => this.broadcastChannelStatus(snapshot),
    });    this.subagents = new SubagentManager({
      stateRoot: this.stateRoot,
      tools: this.registry,
      assembler: this.assembler,
      skills: [],
      plugins: this.plugins,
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
      // V4：子 Agent 继承父会话的执行环境（远程 SSH 会话沿用同一套 SSH 环境）
      createEnvironment: (parent: Session, overrideRoot?: string) => {
        if (overrideRoot && parent.environment.kind !== 'ssh') {
          return this.envFactory(overrideRoot);
        }
        const env = this.createEnvironment(parent);
        if (overrideRoot && env.kind === 'local') return this.envFactory(overrideRoot);
        return env;
      },
      // V5：子 Agent 走角色路由（read-only → fast 槽位）
      modelRouter: this.modelRouter,
      // V5：子 Agent 用量归属到父会话统一记账
      onUsage: async (usage, childSessionId) => {
        const child = this.runtimes.get(childSessionId)?.session;
        if (!child) return;
        await this.recordUsage(child, usage, 'subagent');
      },
    });
    for (const tool of [...fileTools, bashTool, askUserTool, planSubmitTool, skillReadTool, spawnSubagentTool, goalManageTool, readAttachmentTool, kbListTool, kbSearchTool, feishuDocListTool, feishuDocReadTool, feishuDocImportTool, ...subagentControlTools()]) {
      this.registry.register(tool);
    }
    registerBasicCommands(this.commands);
    registerPlanCommands(this.commands);
    this.registerGoalCommand();
    this.registerRollbackCommand();
    this.registerBudgetCommand();
    registerSessionCommands(this.commands);
    this.registerKnowledgeCommand();
    this.registerFeishuDocCommand();

    this.goalDriver = new GoalDriver({
      runTurn: (sessionId, prompt) => this.runTurn(sessionId, prompt, 'goal'),
      hasPendingUserInput: (sessionId) => (this.runtimes.get(sessionId)?.queue.length ?? 0) > 0,
      hasRunningSubagents: () => this.subagents.activeCount > 0,
      defaultMaxRounds: 50,
    });

    this.cronRuns = new CronRunStore({ stateRoot: this.stateRoot });
    this.webhooks = new WebhookStore({
      stateRoot: this.stateRoot,
      sealer: new SecretSealer(this.paths.localKeyFile),
    });
    this.contextMeter = new ContextMeter();

    this.cron = new CronScheduler({
      config: this.config,
      runStore: this.cronRuns,
      trigger: (task) => this.triggerCronTask(task),
      deliver: {
        sendChat: (chatId, text) => this.deliverToFeishuChat(chatId, text),
        createDoc: (title, content) => this.deliverToFeishuDoc(title, content),
      },
    });

  /* --------------------------- V2 记忆与复盘 --------------------------- */

    this.memoryStore = new MemoryStore({ stateRoot: this.stateRoot });
    this.searchIndex = new SessionSearchIndex({ stateRoot: this.stateRoot });
    this.draftStore = new DraftStore({
      stateRoot: this.stateRoot,
      memoryStore: this.memoryStore,
      onChange: (event) => this.broadcastDraftsUpdated(event.draftId, event.pendingCount),
      onSkillAccepted: async (_name, workspaceRoot) => {
        await this.refreshSkills(workspaceRoot);
      },
    });

    this.distillEngine = new DistillEngine({
      memoryStore: this.memoryStore,
      draftStore: this.draftStore,
      // V5：复盘统一走角色路由的 fast 槽位（平滑替代旧 auxiliaryProviderId 逻辑）
      modelRouter: this.modelRouter,
      resolveAuxiliary: () => this.resolveAuxiliaryModel(),
      resolveSessionModel: (session) => {
        const provider = this.createProvider(session);
        const model = session.modelId;
        if (!provider || !model) return null;
        return { provider, model };
      },
      listSkills: () => this.skills.map((s) => ({ name: s.name, description: s.description })),
      readSkill: async (name) => {
        const skill = this.skillLoader.get(name);
        if (!skill) return null;
        return fsp.readFile(skill.path, 'utf8').catch(() => null);
      },
      // V5：复盘用量计入账本（source = distill）
      onUsage: async (usage, session) => {
        await this.recordUsage(session, usage, 'distill');
      },
    });

    /* --------------------------- V3 附件仓库 --------------------------- */

    this.attachmentStore = new AttachmentStore({ rootDir: this.paths.attachmentsDir });

    /* --------------------------- V7 离线知识库 --------------------------- */

    this.knowledgeStore = new KnowledgeStore({ rootDir: this.paths.knowledgeDir });

    /* --------------------------- V8 飞书云文档 --------------------------- */

    this.voiceService = new VoiceService({
      getSettings: () => this.config.readSettings(),
      getProviders: () => Object.values(this.config.readProviders()),
    });

    this.feishuDocs = new FeishuDocService({
      // 凭据惰性解析：配置了就能用，没配置时给出明确中文提示
      api: createLazyFeishuDocApi(
        () =>
          this.feishuDocApiFactory?.() ??
          createFeishuDocApiFromConfig(this.config.readChannelsConfig()),
      ),
      attachmentStore: this.attachmentStore,
      cacheDir: this.paths.feishuDocsDir,
    });

    /* --------------------------- V4 快照与变更审查 --------------------------- */

    this.checkpoints = new CheckpointManager({
      stateRoot: this.stateRoot,
      getSettings: () => this.config.readSettings(),
    });
    this.workspaceDiff = new WorkspaceDiffService({ checkpoints: this.checkpoints });

    /* --------------------------- V9 浏览器自动化 --------------------------- */

    this.browser = new BrowserSessionManager({
      stateRoot: this.stateRoot,
      profileDir: this.paths.browserProfileDir,
      getConfig: () => this.config.readBrowserConfig(),
    });
    for (const tool of browserTools({ browser: this.browser })) {
      this.registry.register(tool);
    }
  }

  static async create(options: HarnessHostOptions = {}): Promise<HarnessHost> {
    const host = new HarnessHost(options);
    await host.ensureDirs();

    // 插件必须在 create() 里 await 注册：setup() 可能是异步的，
    // 只有等它完成后再同步工具与命令，扩展点才真正生效。
    await host.registerPlugin(createSessionStatsPlugin());

    // V2：记忆注入 / 复盘提炼两个内置插件，严格通过插件扩展口挂载
    await host.registerPlugin(
      new MemoryPlugin({
        memoryStore: host.memoryStore,
        draftStore: host.draftStore,
        searchIndex: host.searchIndex,
        skillExists: (skillName) => host.skillLoader.get(skillName) !== undefined,
        remember: async (session, args) => {
          const created = await host.distillEngine.distillMemory(session, args || undefined);
          if (created === 0) {
            return '本轮没有提炼出值得长期保留的新记忆。';
          }
          return `已生成 ${created} 份记忆草稿，待你确认后落盘（CLI 用 /drafts 审阅，或在 Web「记忆中心 → 草稿箱」处理）。`;
        },
      }),
    );
    await host.registerPlugin(
      new DistillPlugin({
        engine: host.distillEngine,
        getSettings: () => host.config.readSettings(),
      }),
    );

    // V3：内置安全联网工具（web_fetch / web_search）
    await host.registerPlugin(
      new WebToolsPlugin({
        getConfig: () => host.config.readWebConfig(),
      }),
    );

    // V3：飞书长连接远程通道（默认不建立外网连接，由 startDaemon() 或
    // 显式 host.channels.start() 启动）
    // V4：内置远程 SSH 执行环境插件（注册 'ssh' 环境工厂）
    await host.registerPlugin(
      new SshEnvironmentPlugin({
        getProfile: (profileId) => host.config.readSshProfile(profileId),
        resolveKeyPath: (profile) => host.resolveSshKeyPath(profile),
        createTransport: options.sshTransportFactory,
      }),
    );

    await host.registerPlugin(
      new FeishuChannelPlugin({
        host,
        getConfig: () => host.config.readChannelsConfig(),
        bindingsFile: host.paths.feishuBindingsFile,
        transportFactory: options.feishuTransportFactory,
        onStatus: (snapshot) => host.broadcastChannelStatus(snapshot),
      }),
    );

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

    // V9：收敛上一轮遗留的 running 子任务状态（守护进程重启后不再显示「运行中」）
    await host.subagents.init();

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
      this.paths.memoryDir,
      this.paths.memoryVersionsDir,
      this.paths.projectsDir,
      this.paths.draftsDir,
      this.paths.attachmentsDir,
      this.paths.channelsDataDir,
      this.paths.knowledgeDir,
      this.paths.feishuDocsDir,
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
      // V5：重启后立刻按磁盘账本 + budget/extended 事件重算预算快照，
      // 否则恢复出来的会话拿不到任何用量（Web 顶部预算状态条空白）。
      await this.refreshSessionUsage(session);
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
      environment: view.environment,
    });
    // 重启后若方案仍在规划 / 审阅阶段，必须恢复 /plan 模式，否则网关会放开写操作
    if (view.plan.phase === 'active' || view.plan.phase === 'reviewing') {
      session.planMode = 'plan';
    }
    // V5：从磁盘恢复的会话同样要挂上预算快照提供者，
    // 否则重启后 session.view().usageSummary 永远是 undefined（预算状态条失效）。
    session.usageSnapshotProvider = () => this.usageSnapshots.get(id);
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
        // V3：同步通知外部通道（飞书交互式审批卡片），与 Web / CLI 同时弹出
        void this.channels.notifyApprovalAsked('feishu', { session, pending });
      },
      onDecide: (approvalId, decision, note) => {
        void session.append({
          type: 'approval/decided',
          approvalId,
          decision,
          note,
        });
        // 注：外部通道的裁决闭合事件由 decideApproval() 统一广播（单胜者语义），
        // 超时 / 取消等非用户裁决路径则在此兜底广播。
        if (decision === 'unavailable' || decision === 'cancelled') {
          void this.channels.notifyApprovalDecided({
            session,
            approvalId,
            decision,
            note,
            source: 'system',
          });
        }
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

  /**
   * 注册内置 `/rollback` 斜杠命令（CLI / Web / 飞书三端共用）。
   */
  /** V8：注册 `/feishu` 云文档命令。 */
  private registerFeishuDocCommand(): void {
    registerFeishuDocCommand(this.commands, {
      list: () => this.feishuDocs.list(),
      read: (token) => this.feishuDocs.read(token),
      import: (token) => this.feishuDocs.importToken(token),
      export: (attachmentId) => this.feishuDocs.exportAttachment(attachmentId),
    });
  }

  /** V7：注册 `/kb` 知识库命令。 */
  private registerKnowledgeCommand(): void {
    registerKnowledgeCommand(this.commands, {
      list: () => this.knowledgeStore.list(),
      search: (query, collectionId) =>
        this.knowledgeStore.search(query, {
          ...(collectionId ? { collectionIds: [collectionId] } : {}),
        }),
      sync: async (id) => {
        if (id) {
          const result = await this.knowledgeStore.sync(id);
          return [result];
        }
        const collections = await this.knowledgeStore.list();
        const results = [];
        for (const collection of collections) {
          results.push(await this.knowledgeStore.sync(collection.id));
        }
        return results;
      },
    });
  }

  private registerRollbackCommand(): void {
    registerRollbackCommand(this.commands, {
      listCheckpoints: async ({ session }) =>
        (await this.checkpoints.listCheckpoints(session.id)).map((cp) => ({
          id: cp.id,
          createdAt: cp.createdAt,
          triggerTool: cp.triggerTool,
          fileCount: cp.fileCount,
          scope: cp.scope,
        })),
      previewDiff: async ({ session }, checkpointId) => {
        const env = this.createEnvironment(session);
        const preview = await this.checkpoints.previewRollback({
          sessionId: session.id,
          env,
          checkpointId,
        });
        return {
          totalAdditions: preview.totalAdditions,
          totalDeletions: preview.totalDeletions,
          changes: preview.changes.map((c) => ({
            path: c.path,
            status: c.status,
            additions: c.additions,
            deletions: c.deletions,
          })),
        };
      },
      rollback: async ({ session }, checkpointId, paths) => {
        const env = this.createEnvironment(session);
        const result = await this.checkpoints.rollback({
          session,
          env,
          checkpointId,
          paths,
        });
        return result;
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
  }): Promise<CronTriggerOutcome> {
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
    return { sessionId: session.id, summary: this.latestAssistantText(session) };
  }

  /** 取会话最近一条 assistant 消息正文（运行摘要来源）。 */
  private latestAssistantText(session: Session): string {
    for (let i = session.events.length - 1; i >= 0; i -= 1) {
      const event = session.events[i];
      if (!event) continue;
      if (event.type === 'assistant/message') return event.content;
      if (event.type === 'turn/start') break;
    }
    return '';
  }

  /* --------------------------- V10 主动推送 --------------------------- */

  /**
   * 主动推送到飞书群聊。
   *
   * 铁律：正文先脱敏（去掉 sk- / Bearer / nx1: / PEM 私钥），
   * 且通道未连接时返回空串（绝不抛错打断调用方）。
   */
  private async deliverToFeishuChat(chatId: string, text: string): Promise<string> {
    const safe = sanitizeExportText(text);
    for (const adapter of this.channels.list()) {
      if (adapter.id !== 'feishu' || !adapter.pushToChat) continue;
      try {
        return await adapter.pushToChat(chatId, safe);
      } catch {
        return '';
      }
    }
    return '';
  }

  /** 主动创建飞书云文档（正文先脱敏）。 */
  private async deliverToFeishuDoc(title: string, content: string): Promise<string> {
    try {
      const doc = await this.feishuDocs.createDoc(title, content);
      return doc.url ?? doc.documentId;
    } catch {
      return '';
    }
  }

  /* --------------------------- V10 入站 Webhook ----------------------- */

  /**
   * 处理一次已通过校验的入站 Webhook 触发。
   *
   * 铁律：审批策略固定 never（无人值守绝不阻塞挂死）。
   */
  async triggerWebhook(hook: WebhookConfig, payload: unknown): Promise<CronRunRecord> {
    const prompt = WebhookStore.renderPromptTemplate(hook.promptTemplate, payload);
    const created = await this.createSession({
      mode: hook.workspacePath ? 'build' : 'chat',
      workspacePath: hook.workspacePath ?? undefined,
      title: `Webhook：${hook.name}`,
    });
    await this.setPermissionPreset(created, hook.permissionPreset);
    await this.runTurn(created.id, prompt, 'cron', { recordUserMessage: true });

    const task: CronTask = {
      id: hook.id,
      name: hook.name,
      cronExpr: '0 0 * * *',
      prompt,
      workspacePath: hook.workspacePath,
      sessionId: created.id,
      permissionPreset: hook.permissionPreset,
      enabled: hook.enabled,
      createdAt: hook.createdAt,
      lastRunAt: null,
      lastStatus: null,
      lastDurationMs: null,
      lastMessage: null,
      maxRetries: 0,
      retryDelayMs: 5000,
      delivery: hook.delivery,
    };
    return this.cron.runWebhook(task, {
      sessionId: created.id,
      summary: this.latestAssistantText(created),
    });
  }

    /* --------------------------- V5 用量与预算 --------------------------- */

  /**
   * 记录一次 LLM 调用的用量到账本，并刷新会话预算快照。
   *
   * 铁律：账本只写元数据与 Token / 费用估算，**绝不**写入密钥、请求头或 Prompt 原文。
   */
  private async recordUsage(
    session: Session,
    usage: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      providerId?: string;
      modelId?: string;
      role?: 'primary' | 'fast' | 'reasoning';
      fallbackFrom?: string;
      estimatedCostUsd?: number | null;
    },
    source: 'chat' | 'plan' | 'subagent' | 'compaction' | 'distill' | 'cron' | 'goal',
  ): Promise<void> {
    const providerId = usage.providerId ?? session.providerId ?? 'unknown';
    const modelId = usage.modelId ?? session.modelId ?? 'unknown';
    await this.usageLedger.record({
      timestamp: new Date().toISOString(),
      sessionId: session.id,
      role: usage.role ?? 'primary',
      source,
      providerId,
      modelId,
      fallbackFrom: usage.fallbackFrom,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      totalTokens:
        usage.totalTokens ??
        (usage.inputTokens ?? 0) +
          (usage.outputTokens ?? 0) +
          (usage.cacheReadTokens ?? 0) +
          (usage.cacheWriteTokens ?? 0),
      ...(usage.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: usage.estimatedCostUsd }),
    });
    await this.refreshSessionUsage(session);
  }

  /** 估算一次调用的美元费用（用户自定义单价优先，其次内置价表）。 */
  private estimateCallCost(usage: { providerId?: string; modelId?: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): number | null {
    if (!usage.modelId) return null;
    const provider = usage.providerId ? this.config.readProviders()[usage.providerId] : undefined;
    const descriptor = provider?.models.find((m) => m.id === usage.modelId);
    return estimateUsageCost(
      usage.modelId,
      {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      },
      descriptor,
    );
  }

  /** 汇总当前会话（含子 Agent）的用量。 */
  private async sessionUsageTotals(session: Session) {
    const childSessionIds = [...this.runtimes.values()]
      .filter((rt) => rt.session.parentSessionId === session.id)
      .map((rt) => rt.session.id);
    return this.usageLedger.getSessionUsage(session.id, { childSessionIds });
  }

  /** 计算并缓存会话预算快照（同时推送 SSE 会话状态）。 */
  async refreshSessionUsage(session: Session): Promise<SessionBudgetSnapshot> {
    const totals = await this.sessionUsageTotals(session);
    const extensions = sumBudgetExtensions(session.events);
    const dailyCostUsd = await this.usageLedger.getDailyCostUsd();
    const snapshot = this.budgetGuard.evaluate({
      sessionId: session.id,
      sessionUsage: totals,
      sessionExtensions: extensions,
      dailyCostUsd,
    });
    this.usageSnapshots.set(session.id, snapshot);

    // V5：80% 软告警（同一会话同一维度只提醒一次，防刷屏）
    const gate = this.budgetGuard.checkBeforeCall({
      sessionId: session.id,
      sessionUsage: totals,
      sessionExtensions: extensions,
      dailyCostUsd,
    });
    if (gate.warning) {
      session.emitRuntime({
        type: 'runtime/budget-warning',
        sessionId: session.id,
        level: 'warning',
        dimension: gate.warning.dimension,
        ratio: gate.warning.ratio,
        currentValue: gate.warning.currentValue,
        limitValue: gate.warning.limitValue,
        message: gate.warning.message,
      });
    }

    session.emitRuntime({ type: 'runtime/session-state', sessionId: session.id, view: session.view() });
    return snapshot;
  }

  /** 读取会话预算快照（无缓存时即时计算）。 */
  async budgetSnapshot(session: Session): Promise<SessionBudgetSnapshot> {
    const cached = this.usageSnapshots.get(session.id);
    if (cached) return cached;
    return this.refreshSessionUsage(session);
  }

  /** 内置 `/budget` 命令：查看预算 / 临时加额。 */
  private registerBudgetCommand(): void {
    registerBudgetCommand(this.commands, {
      snapshot: async (ctx) => this.budgetSnapshot(ctx.session),
      extend: async (ctx, extra) => {
        await ctx.session.append({
          type: 'budget/extended',
          extraCostUsd: extra.extraCostUsd ?? 0,
          extraTokens: extra.extraTokens ?? 0,
        });
        await this.refreshSessionUsage(ctx.session);
      },
    });
  }

  /* --------------------------- 会话管理 --------------------------- */

  async createSession(options: {
    mode: 'chat' | 'build';
    workspacePath?: string;
    title?: string;
    environment?: SessionEnvironment;
  }): Promise<Session> {
    const environment: SessionEnvironment = options.environment ?? { kind: 'local' };
    let workspaceRoot: string;
    if (environment.kind === 'ssh') {
      // 远程 SSH 会话：workspaceRoot 是**远端** POSIX 路径，
      // 严禁在本地磁盘 fsp.mkdir（macOS 上会直接 EROFS / EACCES）。
      const profile = this.config.readSshProfile(environment.profileId);
      if (!profile) {
        throw new ValidationError(`SSH 主机档案不存在：${environment.profileId}`);
      }
      const requested = (options.workspacePath?.trim() || profile.defaultWorkspacePath).trim();
      // `~` 开头的路径交由 SSH 环境在首次连接时按远端 $HOME 展开
      workspaceRoot = requested === '~' || requested.startsWith('~/')
        ? requested
        : path.posix.resolve(requested.startsWith('/') ? requested : `/${requested}`);
    } else {
      workspaceRoot = path.resolve(
        options.workspacePath?.trim()
          ? options.workspacePath
          : options.mode === 'chat'
            ? this.defaultWorkspaceRoot
            : process.cwd(),
      );
      await fsp.mkdir(workspaceRoot, { recursive: true });
    }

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
      environment,
    });
    await session.append({
      type: 'session/created',
      mode: options.mode,
      workspacePath: workspaceRoot,
      title: options.title,
      environment,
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

    // V5：会话视图投影本会话的预算快照
    session.usageSnapshotProvider = () => this.usageSnapshots.get(id);

    const runtime = this.createRuntime(session);
    this.runtimes.set(id, runtime);
    // 远程会话：技能扫描必须走远端执行环境
    this.skillScanEnv =
      environment.kind === 'ssh' ? this.createEnvironment(session) : undefined;
    await this.refreshSkills(workspaceRoot);
    this.skillScanEnv = undefined;
    return session;
  }

  /**
   * V7：从会话分叉出新的分支会话。
   *
   * 铁律：原会话的日志与事件**零改动**；分支会话独立落盘并注册进运行时表。
   */
  async forkSession(
    sessionId: string,
    options: { atMessageIndex?: number; atEventSeq?: number; title?: string } = {},
  ): Promise<Session> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      throw new NotFoundError(`会话不存在：${sessionId}`);
    }
    const source = runtime.session;
    const forked = forkSessionEvents(source.events, {
      ...options,
      sourceSessionId: source.id,
    });

    const id = `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
    const dir = sessionDir(this.stateRoot, id);
    await fsp.mkdir(dir, { recursive: true });
    const logPath = path.join(dir, 'log.jsonl');
    const payload = `${forked.events.map((event) => JSON.stringify(event)).join('\n')}\n`;
    // 原子写：先写临时文件再 rename，避免半截日志
    const tmpPath = `${logPath}.tmp`;
    await fsp.writeFile(tmpPath, payload, { mode: 0o600 });
    await fsp.rename(tmpPath, logPath);

    const { log, events } = await JsonlSessionLog.open(logPath);
    const created = events.find((event) => event.type === 'session/created');
    const mode = created && created.type === 'session/created' ? created.mode : source.mode;
    const workspaceRoot =
      created && created.type === 'session/created' ? created.workspacePath : source.workspaceRoot;
    const environment =
      created && created.type === 'session/created' ? created.environment : source.environment;

    const session = new Session({
      id,
      mode,
      workspaceRoot,
      stateRoot: this.stateRoot,
      log,
      events,
      permissionPreset: source.permissionPreset,
      providerId: source.providerId,
      modelId: source.modelId,
      title: (created && created.type === 'session/created' ? created.title : undefined) ?? '新会话',
      environment,
    });
    session.usageSnapshotProvider = () => this.usageSnapshots.get(id);
    this.runtimes.set(id, this.createRuntime(session));
    return session;
  }

  /** V7：导出会话为脱敏 Markdown 复盘报告。 */
  async exportSessionMarkdown(sessionId: string): Promise<string> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      throw new NotFoundError(`会话不存在：${sessionId}`);
    }
    return renderSessionMarkdown(runtime.session);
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
  async submit(
    sessionId: string,
    content: string,
    options: { attachmentIds?: string[]; origin?: MessageOrigin; inputMode?: 'text' | 'voice' } = {},
  ): Promise<void> {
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

    const attachments = await this.resolveAttachments(options.attachmentIds ?? []);
    runtime.queue.push({
      content,
      attachments,
      origin: options.origin,
      ...(options.inputMode === 'voice' ? { inputMode: 'voice' } : {}),
    });
    void this.drain(runtime);
  }

  /** 校验并解析附件 id 列表（不存在的附件直接报错，绝不静默吞掉）。 */
  private async resolveAttachments(ids: string[]): Promise<AttachmentRef[]> {
    if (ids.length === 0) return [];
    if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new ValidationError(
        `单条消息最多携带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件（当前 ${ids.length} 个）`,
      );
    }
    const out: AttachmentRef[] = [];
    for (const id of ids) {
      out.push(await this.attachmentStore.get(id));
    }
    return out;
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

  private async handleInput(runtime: SessionRuntime, input: QueuedInput): Promise<void> {
    const { session } = runtime;
    const parsed = SlashCommandRegistry.parse(input.content);
    if (parsed) {
      const command = this.commands.get(parsed.name);
      if (command) {
        const ctx: SlashCommandContext = { session, host: this, args: parsed.args };
        const result = await command.execute(ctx);
        if (result.handled) {
          const turnId = randomUUID();
          await session.append({ type: 'turn/start', turnId, prompt: input.content, source: 'user' });
          await session.append({
            type: 'user/message',
            content: input.content,
            source: 'user',
            attachments: input.attachments,
            origin: input.origin,
            ...(input.inputMode === 'voice' ? { inputMode: 'voice' } : {}),
          });
          await session.append({
            type: 'assistant/message',
            content: result.message,
            toolCalls: [],
          });
          await session.append({ type: 'turn/end', turnId, reason: 'completed' });
          if (!session.title || session.title === '新会话') session.title = input.content;
          await this.goalDriver.afterTurn(session);
          return;
        }
        if (result.transformedPrompt) {
          // 用户消息先落盘，再触发模型轮次：保证日志里「用户消息在前、模型探索在后」。
          // recordUserMessage=false：宿主已经落盘过用户原始输入，这里不能再写第二条
          // user/message，否则界面会出现两条连续的用户气泡（/plan 场景）。
          await session.append({
            type: 'user/message',
            content: input.content,
            source: 'user',
            attachments: input.attachments,
            origin: input.origin,
            ...(input.inputMode === 'voice' ? { inputMode: 'voice' } : {}),
          });
          await this.runTurn(session.id, result.transformedPrompt, 'user', {
            recordUserMessage: false,
            attachments: input.attachments,
            origin: input.origin,
            inputMode: input.inputMode,
          });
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
    await this.runTurn(runtime.session.id, input.content, 'user', {
      attachments: input.attachments,
      origin: input.origin,
      inputMode: input.inputMode,
    });
  }

  /** 执行一个轮次（用户 / goal / cron 共用）。 */
  async runTurn(
    sessionId: string,
    prompt: string,
    source: 'user' | 'goal' | 'cron' | 'plugin',
    options: {
      recordUserMessage?: boolean;
      attachments?: AttachmentRef[];
      origin?: MessageOrigin;
      /** V8：输入方式（voice = 语音转写写入）。 */
      inputMode?: 'text' | 'voice';
    } = {},
  ): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) throw new Error(`会话不存在：${sessionId}`);
    const { session } = runtime;
    const provider = this.createProvider(session);
    if (!provider) {
      await session.append({
        type: 'user/message',
        content: prompt,
        source,
        attachments: options.attachments ?? [],
        origin: options.origin,
        ...(options.inputMode === 'voice' ? { inputMode: 'voice' } : {}),
      });
      await session.append({
        type: 'assistant/message',
        content: '尚未配置可用模型。请先通过 Web「能力中心」或 `nexus model add` 配置模型提供商。',
        toolCalls: [],
      });
      return;
    }
    const model = session.modelId ?? '';
    const env = this.createEnvironment(session);
    // 远程 SSH 会话：围栏切换为 POSIX 模式，绝不在本机解析远端路径。
    // 工作区根目录必须先展开（`~` / `~/app` → 远端 POSIX 绝对路径），
    // 否则 `path.posix.resolve('~')` 会把远端路径拼到本机 process.cwd() 后面。
    const fenceContext = await this.resolveFenceContext(env, session.workspaceRoot);
    const fence = new PathFence({
      stateRoot: this.stateRoot,
      workspaceRoot: fenceContext.workspaceRoot,
      remote: env.kind !== 'local',
      remoteHome: fenceContext.remoteHome,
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
      attachmentStore: this.attachmentStore,
      knowledgeStore: this.knowledgeStore,
      feishuDocs: this.feishuDocs,
      browser: this.browser,
      supportsVision: this.supportsVision(session),
      providerId: session.providerId ?? undefined,
      checkpoints: this.checkpoints,
      // V5：/plan 规划生成阶段走 reasoning 槽位，普通执行走 primary 槽位。
      modelRouter: this.modelRouter,
      modelRole: session.planMode === 'plan' ? 'reasoning' : 'primary',
      sessionPrimary: {
        providerId: session.providerId ?? null,
        modelId: session.modelId ?? null,
      },
      // V5：预算闸门 + 用量记账（每次 LLM 调用前后）
      beforeLlmCall: async () => {
        const totals = await this.sessionUsageTotals(session);
        const extensions = sumBudgetExtensions(session.events);
        const dailyCostUsd = await this.usageLedger.getDailyCostUsd();
        return this.budgetGuard.checkBeforeCall({
          sessionId: session.id,
          sessionUsage: totals,
          sessionExtensions: extensions,
          dailyCostUsd,
        });
      },
      onUsage: async (usage) => {
        await this.recordUsage(session, usage, resolveUsageSource(session, source));
      },
      estimateCost: (usage) => this.estimateCallCost(usage),
    });
    runtime.currentLoop = loop;
    try {
      const outcome = await loop.runTurn(prompt, source, options);
      await this.notifyTurnCompleted(session, outcome);
      // V10：轮次结束后广播上下文水位（前端顶部水位条实时更新）
      this.broadcastContextUsage(session);
    } finally {
      runtime.currentLoop = null;
      await this.goalDriver.afterTurn(session);
    }
  }

  /** 轮次完成后向外部通道推送摘要（飞书等）。 */
  private async notifyTurnCompleted(
    session: Session,
    outcome: { turnId: string; reason: string; source: 'user' | 'goal' | 'cron' | 'plugin' },
  ): Promise<void> {
    let assistantText = '';
    for (let i = session.events.length - 1; i >= 0; i -= 1) {
      const event = session.events[i];
      if (!event) continue;
      if (event.type === 'assistant/message') {
        assistantText = event.content;
        break;
      }
      if (event.type === 'turn/start') break;
    }
    await this.channels.notifyTurnCompleted({
      session,
      turnId: outcome.turnId,
      source: outcome.source,
      reason: outcome.reason,
      assistantText,
    });
  }

  /** 向全部会话广播通道状态变化。 */
  private broadcastChannelStatus(snapshot: ChannelStatusSnapshot): void {
    for (const runtime of this.runtimes.values()) {
      runtime.session.emitRuntime({
        type: 'runtime/channel-status',
        channelId: snapshot.id,
        state: snapshot.state,
        lastConnectedAt: snapshot.lastConnectedAt,
        lastError: snapshot.lastError,
        boundSessions: snapshot.boundSessions,
        recentRejectedSenders: snapshot.recentRejectedSenders,
      });
    }
  }

  /**
   * 停止会话：中止当前轮次、取消所有挂起的审批 / 提问 / 方案审阅，
   * 并暂停正在自动续跑的 Goal（否则 runTurn 的 finally 会立刻拉起下一轮）。
   */
  /**
   * V9：释放宿主占用的全部外部资源。
   *
   * 守护进程退出时调用：关闭浏览器实例与后台子任务，绝不残留孤儿进程。
   */
  async dispose(): Promise<void> {
    await this.browser.dispose();
    await this.subagents.cancelAll();
    // V10：停掉定时器并清理 Webhook 限流窗口（零孤儿定时器）
    this.cron.stop();
    this.webhooks.dispose();
  }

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

  /**
   * 解析围栏所需的工作区根目录与远端家目录。
   *
   * 远程 SSH 会话的工作区根目录可能是 `~` / `~/app` 这类未展开写法，
   * 必须由执行环境展开成 POSIX 绝对路径后再交给 PathFence，
   * 否则围栏会把远端路径当成本机相对路径处理（并污染 `process.cwd()`）。
   */
  private async resolveFenceContext(
    env: ExecutionEnvironment,
    workspaceRoot: string,
  ): Promise<{ workspaceRoot: string; remoteHome?: string }> {
    const resolved = await resolveEffectiveWorkspaceRoot(env);
    return {
      workspaceRoot: resolved.length > 0 ? resolved : workspaceRoot,
      remoteHome: knownRemoteHomeOf(env),
    };
  }

  /**
   * 创建会话的执行环境。
   *
   * 远程 SSH 会话走 `SshExecutionEnvironment`（基于系统 OpenSSH 客户端，
   * 零第三方重依赖）；本地会话优先使用插件注册的环境工厂，否则回退默认实现。
   */
  createEnvironment(session: Session): ExecutionEnvironment {
    if (session.environment.kind === 'ssh') {
      const profile = this.config.readSshProfile(session.environment.profileId);
      if (!profile) {
        throw new ValidationError(`SSH 主机档案不存在：${session.environment.profileId}`);
      }
      // 优先走插件注册的 SSH 环境工厂（V1 预留的 registerEnvironment 扩展口）
      const sshFactory = this.plugins.getEnvironmentFactory('ssh');
      if (sshFactory) {
        return sshFactory(session.workspaceRoot, {
          profileId: session.environment.profileId,
          sessionId: session.id,
        });
      }
      const keyPath = this.resolveSshKeyPath(profile);
      const transport = this.sshTransportFactory
        ? this.sshTransportFactory(profile, keyPath)
        : new OpenSshTransport({
            profileId: profile.id,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            authMode: profile.authMode,
            keyPath,
            connectTimeoutSec: profile.connectTimeoutSec,
          });
      return new SshExecutionEnvironment({
        transport,
        workspaceRoot: session.workspaceRoot,
        remoteHome: undefined,
      });
    }
    const factory = this.plugins.getEnvironmentFactory(this.environmentKind);
    if (factory) return factory(session.workspaceRoot);
    return this.envFactory(session.workspaceRoot);
  }

  /**
   * 探测 SSH 主机连通性（返回远端 uname 与远端家目录）。
   *
   * 走与正式会话完全相同的传输层，因此测试注入回环传输后 100% 离线可用。
   */
  async probeSshProfile(profile: SshProfile): Promise<{
    ok: boolean;
    uname?: string;
    remoteHome?: string;
    error?: string;
  }> {
    const keyPath = this.resolveSshKeyPath(profile);
    const transport: SshTransport = this.sshTransportFactory
      ? this.sshTransportFactory(profile, keyPath)
      : new OpenSshTransport({
          profileId: profile.id,
          host: profile.host,
          port: profile.port,
          username: profile.username,
          authMode: profile.authMode,
          keyPath,
          connectTimeoutSec: profile.connectTimeoutSec,
        });
    try {
      return await transport.probe();
    } finally {
      await transport.close?.();
    }
  }

  /** 解析 SSH 私钥路径：keyFile 走本机路径，pastedKey 走物化的 0600 文件。 */
  resolveSshKeyPath(profile: SshProfile): string | undefined {
    if (profile.authMode === 'keyFile') return profile.keyFilePath;
    if (profile.authMode === 'pastedKey') {
      return this.config.materializedKeyPath(profile.id);
    }
    return undefined;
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

  /**
   * 当前会话模型是否支持视觉识图。
   *
   * 优先采用模型配置里显式声明的 `supportsVision`；
   * 未声明时按模型 ID 自动推断（见 `inferModelVision`）。
   */
  supportsVision(session: Session): boolean {
    const modelId = session.modelId ?? '';
    if (!modelId) return false;
    const provider = session.providerId
      ? this.config.readProviders()[session.providerId]
      : undefined;
    const descriptor = provider?.models.find((m) => m.id === modelId);
    return inferModelVision(modelId, descriptor?.supportsVision);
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
    source: 'local' | 'feishu' | 'system' = 'local',
  ): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    const ok = runtime.approval.decide(approvalId, decision, note);
    if (!ok) return false;
    // 单胜者：只有第一个到达的决策才广播闭合事件
    await this.channels.notifyApprovalDecided({
      session: runtime.session,
      approvalId,
      decision,
      note,
      source,
    });
    return true;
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
    return compactSession(session, provider, session.modelId ?? '', {
      // V5：上下文压缩统一走 fast 槽位
      router: this.modelRouter,
      sessionPrimary: {
        providerId: session.providerId ?? null,
        modelId: session.modelId ?? null,
      },
      onUsage: async (usage) => {
        await this.recordUsage(session, usage, 'compaction');
      },
    });
  }

  /* --------------------------- V10 上下文可观测 ------------------------ */

  /**
   * 取会话的上下文水位快照。
   *
   * 上下文窗口优先取模型声明的 `contextWindow`，缺省用默认窗口。
   */
  getContextSnapshot(sessionId: string): ContextBudgetSnapshot {
    const session = this.getSession(sessionId);
    if (!session) throw new NotFoundError(`会话不存在：${sessionId}`);
    return this.contextMeter.buildSnapshot(session, this.resolveContextWindow(session));
  }

  /**
   * 手动压缩会话上下文（纯本地、零模型调用）。
   *
   * 压缩后写入 `session/compacted` 事件并广播 `runtime/context-usage`。
   */
  async compactSessionContext(sessionId: string): Promise<ContextCompactResult> {
    const session = this.getSession(sessionId);
    if (!session) throw new NotFoundError(`会话不存在：${sessionId}`);
    const result = await this.contextMeter.compactSession(session, {
      contextWindow: this.resolveContextWindow(session),
    });
    this.broadcastContextUsage(session);
    return result;
  }

  /** 解析会话的上下文窗口（模型声明优先）。 */
  private resolveContextWindow(session: Session): number {
    const providerId = session.providerId;
    const modelId = session.modelId;
    if (!providerId || !modelId) return DEFAULT_CONTEXT_WINDOW;
    const provider = this.config.readProviders()[providerId];
    const descriptor = provider?.models.find((m) => m.id === modelId);
    return descriptor?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  /** 广播上下文水位事件（SSE）。 */
  private broadcastContextUsage(session: Session): void {
    const snapshot = this.contextMeter.buildSnapshot(session, this.resolveContextWindow(session));
    session.emitRuntime({
      type: 'runtime/context-usage',
      sessionId: session.id,
      estimatedTokens: snapshot.estimatedTokens,
      contextWindow: snapshot.contextWindow,
      utilization: snapshot.utilization,
      warningLevel: snapshot.warningLevel,
      messageCount: snapshot.messageCount,
      compactedCount: snapshot.compactedCount,
    });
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

  /**
   * 重新扫描技能目录并同步系统提示词用的技能清单。
   *
   * V11：启停状态来自 `<stateRoot>/skills-state.json`（0600，受 PathFence 保护），
   * 停用的技能**不再注入系统提示词**，但仍保留在工作台列表中。
   */
  async refreshSkills(workspaceRoot?: string): Promise<SkillMeta[]> {
    const disabled = await this.skillManager.disabledSkills();
    this.skillLoader.setDisabledSkills(disabled);
    const found = await this.skillLoader.scan(workspaceRoot, this.skillScanEnv);
    this.skills = found
      .filter((s) => !disabled.has(s.name))
      .map((s) => ({ name: s.name, description: s.description, path: s.path }));
    return found;
  }

  /** V11：列出全部插件的挂载摘要（只读）。 */
  listPluginSummaries(): PluginSummary[] {
    return this.plugins.listSummaries();
  }

  /**
   * 技能扫描使用的执行环境。
   *
   * 远程 SSH 会话下，项目技能必须从**远端**读取，
   * 因此这里记录当前会话的执行环境供 SkillLoader 使用。
   */
  private skillScanEnv: ExecutionEnvironment | undefined;

  async activateSkill(session: Session, skillName: string, args: string): Promise<string> {
    await this.refreshSkills(session.workspaceRoot);
    const skill = this.skillLoader.get(skillName);
    if (!skill) return `未找到技能：${skillName}`;
    if (this.skillLoader.isDisabled(skillName)) return `技能已停用：${skillName}`;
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

  /* --------------------------- V2 记忆与复盘 --------------------------- */

  /**
   * 解析复盘辅助模型：仅当设置里同时填了 provider 与 model、且该 provider 已配置时生效，
   * 否则返回 null（由 DistillEngine 回退到当前会话模型）。
   */
  private resolveAuxiliaryModel(): { provider: LlmProvider; model: string } | null {
    const settings = this.config.readSettings();
    if (!settings.auxiliaryProviderId || !settings.auxiliaryModelId) return null;
    const providerConfig = this.config.readProviders()[settings.auxiliaryProviderId];
    if (!providerConfig) return null;
    const provider = this.providerFactory
      ? this.providerFactory(providerConfig)
      : buildProvider(providerConfig);
    return { provider, model: settings.auxiliaryModelId };
  }

  /** 取出并清空待广播的模型路由告警。 */
  takeRoutingWarnings(): string[] {
    const out = [...this.pendingWarnings];
    this.pendingWarnings.length = 0;
    return out;
  }

  /** 向全部会话广播草稿更新事件。 */
  private broadcastDraftsUpdated(draftId: string | undefined, pendingCount: number): void {
    for (const runtime of this.runtimes.values()) {
      runtime.session.emitRuntime({
        type: 'runtime/drafts-updated',
        sessionId: runtime.session.id,
        pendingCount,
        draftId,
      });
    }
  }
}

/** 轮次来源 → 用量账本来源。 */
function resolveUsageSource(
  session: Session,
  source: 'user' | 'goal' | 'cron' | 'plugin',
): 'chat' | 'plan' | 'cron' | 'goal' {
  if (session.planMode === 'plan') return 'plan';
  if (source === 'cron') return 'cron';
  if (source === 'goal') return 'goal';
  return 'chat';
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
