import type { ExecutionEnvironment } from '../env/types.js';
import type { ToolDefinition } from '../tools/types.js';
import type { SlashCommand } from '../commands/types.js';
import type { Session } from '../host/Session.js';
import type { TurnOutcome } from '../loop/AgentLoop.js';

export type EnvironmentFactory = (workspaceRoot: string) => ExecutionEnvironment;

/**
 * 消息通道适配器（v2 预留：飞书 / Telegram / IM 网关）。
 * v1 仅定义接口，不内置任何外部 IM 连接器。
 */
export interface ChannelAdapter {
  readonly id: string;
  /** 向指定会话投递消息。 */
  send(sessionId: string, text: string): Promise<void>;
  /** 注册入站消息处理函数。 */
  onMessage?(handler: (sessionId: string, text: string) => Promise<void>): void;
}

export interface StepContextMessage {
  role: string;
  content: string;
  toolCallId?: string;
  toolCalls?: { id: string; name: string; args: Record<string, unknown> }[];
}

export interface BeforeStepHookContext {
  session: Session;
  stepId: string;
  index: number;
  /**
   * 步骤开始前的模型上下文。
   * 这是**可写**的引用：插件追加的临时上下文会真正送进本步的 provider 请求。
   */
  messages: StepContextMessage[];
}

export interface AfterTurnHookContext {
  session: Session;
  outcome: TurnOutcome;
}

export type BeforeStepHook = (ctx: BeforeStepHookContext) => Promise<void> | void;
export type AfterTurnHook = (ctx: AfterTurnHookContext) => Promise<void> | void;

export interface PluginSetupApi {
  registerTool(tool: ToolDefinition): void;
  registerSlashCommand(cmd: SlashCommand): void;
  /** v2 可注册 'ssh' / 'docker' 等远程执行环境工厂。 */
  registerEnvironment(kind: string, factory: EnvironmentFactory): void;
  /** v2 可注册 'lark' / 'telegram' 等外部通道。 */
  registerChannel(adapter: ChannelAdapter): void;
  /** v2 可挂载长期记忆检索等步骤前钩子。 */
  onBeforeStep(hook: BeforeStepHook): void;
  /** v2 可挂载复杂任务自动提炼 SKILL.md 等轮次后钩子。 */
  onAfterTurn(hook: AfterTurnHook): void;
}

export interface NexusPlugin {
  readonly id: string;
  readonly version: string;
  setup(api: PluginSetupApi): void | Promise<void>;
}
