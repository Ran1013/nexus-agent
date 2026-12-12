import type { ExecutionEnvironment } from '../env/types.js';
import type { ToolDefinition } from '../tools/types.js';
import type { SlashCommand } from '../commands/types.js';
import type { Session } from '../host/Session.js';
import type { TurnOutcome } from '../loop/AgentLoop.js';
import type { ApprovalDecision } from '@nexus/protocol';
import type { PendingApproval } from '../approval/ApprovalService.js';

/**
 * 执行环境工厂。
 *
 * `context.profileId` 供远程环境（SSH）定位具体主机档案；
 * 旧的仅接收 workspaceRoot 的工厂实现依然兼容。
 */
export interface EnvironmentFactoryContext {
  /** 远程主机档案 id（本地环境为 undefined）。 */
  profileId?: string;
  /** 会话 id（便于工厂做会话级隔离）。 */
  sessionId?: string;
}

export type EnvironmentFactory = (
  workspaceRoot: string,
  context?: EnvironmentFactoryContext,
) => ExecutionEnvironment;

/** 通道运行态快照。 */
export interface ChannelStatusSnapshot {
  id: string;
  enabled: boolean;
  state: 'disabled' | 'connecting' | 'connected' | 'error';
  lastConnectedAt?: string | null;
  lastError?: string | null;
  boundSessions?: number;
  recentRejectedSenders?: { senderId: string; name?: string; rejectedAt: string }[];
}

/** 审批裁决来源。 */
export type ApprovalDecisionSource = 'local' | 'feishu' | 'system';

/**
 * 消息通道适配器。
 *
 * V1 仅要求 `id` / `send` / `onMessage`；
 * V3 追加了可选的生命周期与通知方法（向后兼容：实现方只需提供最小集合）。
 */
export interface ChannelAdapter {
  readonly id: string;
  /** 向指定会话投递消息。 */
  send(sessionId: string, text: string): Promise<void>;
  /** 注册入站消息处理函数。 */
  onMessage?(handler: (sessionId: string, text: string) => Promise<void>): void;
  /** V3：建立连接（长连接 / WebSocket）。 */
  start?(): Promise<void>;
  /** V3：断开连接并释放资源。 */
  stop?(): Promise<void>;
  /** V3：配置变更后热重载。 */
  reload?(): Promise<void>;
  /** V3：当前运行态。 */
  status?(): ChannelStatusSnapshot;
  /** V3：发起高危操作审批时推送交互卡片。 */
  onApprovalAsked?(ctx: { session: Session; pending: PendingApproval }): Promise<void>;
  /** V3：审批被裁决后同步闭合各端卡片。 */
  onApprovalDecided?(ctx: {
    session: Session;
    approvalId: string;
    decision: ApprovalDecision;
    note?: string;
    source?: ApprovalDecisionSource;
  }): Promise<void>;
  /** V3：轮次完成通知（含 Cron 与 /goal 自动续跑）。 */
  onTurnCompleted?(ctx: {
    session: Session;
    turnId: string;
    source: 'user' | 'goal' | 'cron' | 'plugin';
    reason: string;
    assistantText: string;
    originChannel?: string;
  }): Promise<void>;
  /**
   * V10：主动推送到指定群聊（定时任务 / Webhook 的结果推送）。
   *
   * 返回落地凭据（消息 id）；无法投递时返回空串。
   */
  pushToChat?(chatId: string, text: string): Promise<string>;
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
