import { randomUUID } from 'node:crypto';
import type { GoalActivation, GoalPhase, GoalState } from '@nexus/protocol';
import type { Session } from '../host/Session.js';

export interface GoalDriverOptions {
  /** 执行一轮（goal 驱动使用 source='goal'）。 */
  runTurn: (sessionId: string, prompt: string, source: 'goal') => Promise<void>;
  /** 是否存在排队中的用户输入（用户输入永远优先插队）。 */
  hasPendingUserInput: (sessionId: string) => boolean;
  /** 是否仍有运行中的子 Agent。 */
  hasRunningSubagents: (sessionId: string) => boolean;
  defaultMaxRounds?: number;
}

/**
 * /goal 自动续跑引擎。
 *
 * - 持久态（phase/goal/roundsStarted）写入 goal/change 事件
 * - 仅内存态 activation（armed/disarmed）：守护进程重启后一律 disarmed，
 *   需用户显式 /goal resume 才会继续自动跑，避免重启瞬间疯狂烧 Token
 */
export class GoalDriver {
  private readonly options: GoalDriverOptions;
  private readonly activations = new Map<string, GoalActivation>();
  private readonly states = new Map<string, GoalState>();

  constructor(options: GoalDriverOptions) {
    this.options = options;
  }

  private defaultState(): GoalState {
    return {
      phase: 'complete',
      goal: '',
      roundsStarted: 0,
      maxRounds: this.options.defaultMaxRounds ?? 50,
      activation: 'disarmed',
      revision: 0,
    };
  }

  state(session: Session): GoalState {
    const stored = this.states.get(session.id);
    const activation = this.activations.get(session.id) ?? 'disarmed';
    return { ...(stored ?? this.defaultState()), activation };
  }

  /** 开启 Goal（armed）。 */
  async start(session: Session, goal: string, maxRounds?: number): Promise<GoalState> {
    const next: GoalState = {
      phase: 'active',
      goal,
      summary: undefined,
      roundsStarted: 0,
      maxRounds: maxRounds ?? this.options.defaultMaxRounds ?? 50,
      activation: 'armed',
      revision: (this.state(session).revision ?? 0) + 1,
    };
    this.states.set(session.id, next);
    this.activations.set(session.id, 'armed');
    await session.append({
      type: 'goal/change',
      phase: next.phase,
      goal: next.goal,
      roundsStarted: 0,
      maxRounds: next.maxRounds,
      activation: 'armed',
    });
    return this.state(session);
  }

  async pause(session: Session): Promise<GoalState> {
    const current = this.state(session);
    const next: GoalState = { ...current, phase: 'paused', activation: 'disarmed' };
    this.states.set(session.id, next);
    this.activations.set(session.id, 'disarmed');
    await session.append({
      type: 'goal/change',
      phase: 'paused',
      goal: next.goal,
      summary: next.summary,
      roundsStarted: next.roundsStarted,
      maxRounds: next.maxRounds,
      activation: 'disarmed',
    });
    return this.state(session);
  }

  async resume(session: Session): Promise<GoalState> {
    const current = this.state(session);
    if (current.phase === 'complete' || !current.goal) {
      return current;
    }
    const next: GoalState = { ...current, phase: 'active', activation: 'armed' };
    this.states.set(session.id, next);
    this.activations.set(session.id, 'armed');
    await session.append({
      type: 'goal/change',
      phase: 'active',
      goal: next.goal,
      summary: next.summary,
      roundsStarted: next.roundsStarted,
      maxRounds: next.maxRounds,
      activation: 'armed',
    });
    return this.state(session);
  }

  async clear(session: Session): Promise<GoalState> {
    const next: GoalState = { ...this.defaultState(), revision: this.state(session).revision + 1 };
    this.states.set(session.id, next);
    this.activations.set(session.id, 'disarmed');
    await session.append({
      type: 'goal/change',
      phase: 'complete',
      goal: '',
      roundsStarted: 0,
      maxRounds: next.maxRounds,
      activation: 'disarmed',
    });
    return this.state(session);
  }

  /** 模型通过 goal_manage 工具更新状态（带 CAS revision 校验）。 */
  async complete(
    session: Session,
    action: 'complete' | 'blocked',
    summary: string,
    expectedRevision?: number,
  ): Promise<{ ok: boolean; state: GoalState; reason?: string }> {
    const current = this.state(session);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      return {
        ok: false,
        state: current,
        reason: `revision 不匹配（当前 ${current.revision}，请求 ${expectedRevision}）`,
      };
    }
    const next: GoalState = {
      ...current,
      phase: action === 'complete' ? 'complete' : 'blocked',
      summary,
      activation: 'disarmed',
      revision: current.revision + 1,
    };
    this.states.set(session.id, next);
    this.activations.set(session.id, 'disarmed');
    await session.append({
      type: 'goal/change',
      phase: next.phase,
      goal: next.goal,
      summary,
      roundsStarted: next.roundsStarted,
      maxRounds: next.maxRounds,
      activation: 'disarmed',
    });
    return { ok: true, state: next };
  }

  /**
   * 空闲检查点：当前 Turn 正常结束后判断是否自动投递下一轮。
   */
  async afterTurn(session: Session): Promise<void> {
    const state = this.state(session);
    if (state.phase !== 'active') return;
    if (state.activation !== 'armed') return;
    if (state.roundsStarted >= state.maxRounds) return;
    if (this.options.hasPendingUserInput(session.id)) return;
    if (this.options.hasRunningSubagents(session.id)) return;

    const round = state.roundsStarted + 1;
    const next: GoalState = {
      ...state,
      roundsStarted: round,
      revision: state.revision + 1,
    };
    this.states.set(session.id, next);

    const prompt = `<goal_round round="${round}/${state.maxRounds}">继续推进目标：${state.goal}\n如果目标已经达成，请调用 goal_manage 传入 action='complete'；如果遇到无法自行解决的阻塞，请调用 goal_manage 传入 action='blocked' 并说明原因。</goal_round>`;
    await session.append({
      type: 'goal/round',
      round,
      maxRounds: state.maxRounds,
      prompt,
    });
    await this.options.runTurn(session.id, prompt, 'goal');
  }

  /** 从日志恢复 Goal 状态（重启后 activation 一律 disarmed）。 */
  restore(session: Session, goal: string, phase: GoalPhase, roundsStarted: number, maxRounds: number): void {
    this.states.set(session.id, {
      phase,
      goal,
      roundsStarted,
      maxRounds,
      activation: 'disarmed',
      revision: 1,
    });
    this.activations.set(session.id, 'disarmed');
  }

  /** 处理 /goal 命令。 */
  async handleCommand(session: Session, args: string): Promise<string> {
    const trimmed = args.trim();
    if (!trimmed) {
      const state = this.state(session);
      return [
        `Goal 状态：${state.phase}`,
        `目标：${state.goal || '（未设置）'}`,
        `轮次：${state.roundsStarted}/${state.maxRounds}`,
        `自动续跑：${state.activation === 'armed' ? '已开启' : '未开启'}`,
      ].join('\n');
    }
    const [verb, ...rest] = trimmed.split(/\s+/);
    const text = rest.join(' ');
    switch (verb) {
      case 'pause':
        await this.pause(session);
        return 'Goal 已暂停。';
      case 'resume':
        await this.resume(session);
        return 'Goal 已恢复，重启后需手动 resume 才会继续自动跑。';
      case 'clear':
        await this.clear(session);
        return 'Goal 已清除。';
      default: {
        await this.start(session, trimmed);
        return `Goal 已开启：${trimmed}（最多 ${this.state(session).maxRounds} 轮）`;
      }
    }
  }

  newGoalId(): string {
    return randomUUID();
  }
}
