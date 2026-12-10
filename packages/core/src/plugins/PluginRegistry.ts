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
export class PluginRegistry {
  private readonly plugins = new Map<string, NexusPlugin>();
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
    const api: PluginSetupApi = {
      registerTool: (tool) => this.registration.tools.push(tool),
      registerSlashCommand: (cmd) => this.registration.commands.push(cmd),
      registerEnvironment: (kind, factory) => this.registration.environments.set(kind, factory),
      registerChannel: (adapter) => this.registration.channels.push(adapter),
      onBeforeStep: (hook) => this.registration.beforeStepHooks.push(hook),
      onAfterTurn: (hook) => this.registration.afterTurnHooks.push(hook),
    };
    await plugin.setup(api);
  }

  list(): NexusPlugin[] {
    return [...this.plugins.values()];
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
