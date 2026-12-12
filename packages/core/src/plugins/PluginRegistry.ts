import type {
  AfterTurnHook,
  BeforeStepHook,
  ChannelAdapter,
  EnvironmentFactory,
  NexusPlugin,
  PluginSetupApi,
} from './types.js';
import type { ToolDefinition } from '../tools/types.js';
import type { SlashCommand } from '../commands/types.js';
import type { PluginSummary } from '@nexus/protocol';

export interface PluginRegistration {
  tools: ToolDefinition[];
  commands: SlashCommand[];
  environments: Map<string, EnvironmentFactory>;
  channels: ChannelAdapter[];
  beforeStepHooks: BeforeStepHook[];
  afterTurnHooks: AfterTurnHook[];
}

/**
 * 插件注册表：v1 用简洁的 TypeScript 强类型实现插件挂载点。
 * 所有扩展点（工具 / 命令 / 环境 / 通道 / 步骤前钩子 / 轮次后钩子）都在这里汇聚。
 */
/**
 * 单个插件挂载的扩展点清单（V11 可观测面板数据源）。
 */
interface PluginExtensionRecord {
  toolNames: string[];
  commandNames: string[];
  channelIds: string[];
  environmentKinds: string[];
  beforeStepHookCount: number;
  afterTurnHookCount: number;
}

export class PluginRegistry {
  private readonly plugins = new Map<string, NexusPlugin>();
  /** V11：按插件 id 追踪其注册的扩展点。 */
  private readonly extensionRecords = new Map<string, PluginExtensionRecord>();
  private readonly registration: PluginRegistration = {
    tools: [],
    commands: [],
    environments: new Map(),
    channels: [],
    beforeStepHooks: [],
    afterTurnHooks: [],
  };

  async register(plugin: NexusPlugin): Promise<void> {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`插件已注册：${plugin.id}`);
    }
    this.plugins.set(plugin.id, plugin);
    const record: PluginExtensionRecord = {
      toolNames: [],
      commandNames: [],
      channelIds: [],
      environmentKinds: [],
      beforeStepHookCount: 0,
      afterTurnHookCount: 0,
    };
    this.extensionRecords.set(plugin.id, record);
    const api: PluginSetupApi = {
      registerTool: (tool) => {
        this.registration.tools.push(tool);
        record.toolNames.push(tool.name);
      },
      registerSlashCommand: (cmd) => {
        this.registration.commands.push(cmd);
        record.commandNames.push(cmd.name);
      },
      registerEnvironment: (kind, factory) => {
        this.registration.environments.set(kind, factory);
        record.environmentKinds.push(kind);
      },
      registerChannel: (adapter) => {
        this.registration.channels.push(adapter);
        record.channelIds.push(adapter.id);
      },
      onBeforeStep: (hook) => {
        this.registration.beforeStepHooks.push(hook);
        record.beforeStepHookCount += 1;
      },
      onAfterTurn: (hook) => {
        this.registration.afterTurnHooks.push(hook);
        record.afterTurnHookCount += 1;
      },
    };
    await plugin.setup(api);
  }

  list(): NexusPlugin[] {
    return [...this.plugins.values()];
  }

  /**
   * V11：按插件维度汇总其挂载的扩展点数量与名称。
   *
   * 这是只读视图，绝不泄露插件内部实现细节以外的信息。
   */
  listSummaries(): PluginSummary[] {
    return [...this.plugins.values()]
      .map((plugin) => {
        const record = this.extensionRecords.get(plugin.id);
        const tools = record?.toolNames ?? [];
        const commands = record?.commandNames ?? [];
        const channels = record?.channelIds ?? [];
        const environments = record?.environmentKinds ?? [];
        const beforeStepHooks = record?.beforeStepHookCount ?? 0;
        const afterTurnHooks = record?.afterTurnHookCount ?? 0;
        return {
          id: plugin.id,
          version: plugin.version,
          counts: {
            tools: tools.length,
            commands: commands.length,
            channels: channels.length,
            environments: environments.length,
            beforeStepHooks,
            afterTurnHooks,
          },
          toolNames: [...tools],
          commandNames: [...commands],
          channelIds: [...channels],
          environmentKinds: [...environments],
        } satisfies PluginSummary;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  get registration$(): PluginRegistration {
    return this.registration;
  }

  getTools(): ToolDefinition[] {
    return [...this.registration.tools];
  }

  getCommands(): SlashCommand[] {
    return [...this.registration.commands];
  }

  getChannels(): ChannelAdapter[] {
    return [...this.registration.channels];
  }

  getEnvironmentFactory(kind: string): EnvironmentFactory | undefined {
    return this.registration.environments.get(kind);
  }

  async runBeforeStep(ctx: Parameters<BeforeStepHook>[0]): Promise<void> {
    for (const hook of this.registration.beforeStepHooks) await hook(ctx);
  }

  async runAfterTurn(ctx: Parameters<AfterTurnHook>[0]): Promise<void> {
    for (const hook of this.registration.afterTurnHooks) await hook(ctx);
  }
}
