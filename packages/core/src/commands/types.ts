import type { PermissionPreset, SessionView } from '@nexus/protocol';
import type { Session } from '../host/Session.js';

/**
 * 宿主门面：斜杠命令只需要这些能力，避免命令层与宿主实现互相耦合。
 */
export interface HostFacade {
  createSession(options: {
    mode: 'chat' | 'build';
    workspacePath?: string;
    title?: string;
  }): Promise<Session>;
  stopSession(sessionId: string): Promise<boolean>;
  setPermissionPreset(session: Session, preset: PermissionPreset): Promise<void>;
  setModel(session: Session, providerId: string, modelId: string): Promise<void>;
  compact(session: Session): Promise<string>;
  listSkillNames(): string[];
  activateSkill(session: Session, skillName: string, args: string): Promise<string>;
  listSessions(): SessionView[];
  /** 执行一个轮次（供 /plan 等命令触发模型任务）。 */
  runTurn(
    sessionId: string,
    prompt: string,
    source: 'user' | 'goal' | 'cron' | 'plugin',
    options?: { recordUserMessage?: boolean },
  ): Promise<void>;
  setPlanPhase(session: Session, phase: 'active' | 'off'): Promise<void>;
  planState(session: Session): { phase: string; markdownPlan?: string; title?: string };
  submitPlanDecision(session: Session, decision: 'approve' | 'revise', feedback?: string): Promise<string>;
  goalState(session: Session): {
    phase: string;
    goal: string;
    roundsStarted: number;
    maxRounds: number;
    activation: string;
  };
  goalCommand(session: Session, args: string): Promise<string>;
  /** V7：从会话分叉出新的分支会话（原会话零改动）。 */
  forkSession(
    sessionId: string,
    options?: { atMessageIndex?: number; atEventSeq?: number; title?: string },
  ): Promise<Session>;
  /** V7：导出会话为脱敏 Markdown 复盘报告。 */
  exportSessionMarkdown(sessionId: string): Promise<string>;
}

export interface SlashCommandContext {
  session: Session;
  host: HostFacade;
  /** 去掉命令名后的剩余参数。 */
  args: string;
}

export interface SlashCommandResult {
  /** 面向用户的提示文本。 */
  message: string;
  /** 命令是否已被消费（false 表示交给模型处理）。 */
  handled: boolean;
  /**
   * 交给模型处理时使用的改写提示词。
   * 宿主会先把**原始用户消息**落盘，再用它触发一轮模型调用，
   * 从而保证日志里「用户消息在前、模型探索在后」。
   */
  transformedPrompt?: string;
}

export interface SlashCommand {
  name: string;
  description: string;
  usage?: string;
  execute(ctx: SlashCommandContext): Promise<SlashCommandResult>;
}

/** 斜杠命令注册表：CLI 与 Web 共用同一份实现，保证行为一致。 */
export class SlashCommandRegistry {
  private readonly commands = new Map<string, SlashCommand>();

  register(command: SlashCommand): void {
    this.commands.set(command.name, command);
  }

  unregister(name: string): void {
    this.commands.delete(name);
  }

  get(name: string): SlashCommand | undefined {
    return this.commands.get(name);
  }

  list(): SlashCommand[] {
    return [...this.commands.values()];
  }

  /** 解析输入是否为斜杠命令。 */
  static parse(input: string): { name: string; args: string } | null {
    const trimmed = input.trim();
    if (!trimmed.startsWith('/')) return null;
    const withoutSlash = trimmed.slice(1);
    const spaceIdx = withoutSlash.search(/\s/);
    if (spaceIdx < 0) return { name: withoutSlash, args: '' };
    return { name: withoutSlash.slice(0, spaceIdx), args: withoutSlash.slice(spaceIdx + 1).trim() };
  }
}
