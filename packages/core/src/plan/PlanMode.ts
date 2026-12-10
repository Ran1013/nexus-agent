import { randomUUID } from 'node:crypto';
import type { PlanPhase } from '@nexus/protocol';
import type { Session } from '../host/Session.js';

export interface PlanSubmission {
  title: string;
  markdownPlan: string;
}

interface PendingPlan {
  planId: string;
  sessionId: string;
  resolve: (decision: { decision: 'approve' | 'revise'; feedback?: string }) => void;
}

/**
 * /plan 规划模式状态机。
 *
 * - active：系统提示词注入只读约束，工具网关硬拦截一切写操作
 * - reviewing：模型已提交方案，挂起等待用户决策
 * - off：正常执行态
 */
export class PlanMode {
  private readonly pending = new Map<string, PendingPlan>();

  async activate(session: Session, goal?: string): Promise<void> {
    session.planMode = 'plan';
    await session.append({
      type: 'plan/change',
      phase: 'active',
      title: goal,
    });
  }

  async deactivate(session: Session): Promise<void> {
    session.planMode = 'execute';
    await session.append({ type: 'plan/change', phase: 'off' });
  }

  /** 提交方案并挂起等待用户决策。 */
  async submit(session: Session, submission: PlanSubmission): Promise<void> {
    await session.append({
      type: 'plan/change',
      phase: 'reviewing',
      title: submission.title,
      markdownPlan: submission.markdownPlan,
    });
  }

  /**
   * 先注册待决回调，再落盘 reviewing 事件，最后等待用户决策。
   * 顺序很重要：否则用户在事件落盘瞬间做出的决策会找不到等待中的 Promise。
   */
  async submitAndWait(
    session: Session,
    submission: PlanSubmission,
    signal?: AbortSignal,
  ): Promise<{ decision: 'approve' | 'revise'; feedback?: string }> {
    const planId = randomUUID();
    const decision = new Promise<{ decision: 'approve' | 'revise'; feedback?: string }>((resolve) => {
      this.pending.set(session.id, { planId, sessionId: session.id, resolve });
    });
    if (signal) {
      if (signal.aborted) {
        this.cancel(session.id);
      } else {
        signal.addEventListener('abort', () => this.cancel(session.id), { once: true });
      }
    }
    await this.submit(session, submission);
    return decision;
  }

  /**
   * 取消等待中的方案审阅（会话被停止 / 删除时调用）。
   * 移除 pending 并把等待中的 Promise 解开，避免 drain 队列永久死锁。
   */
  cancel(sessionId: string): boolean {
    const pending = this.pending.get(sessionId);
    if (!pending) return false;
    this.pending.delete(sessionId);
    pending.resolve({ decision: 'revise', feedback: 'Cancelled by user' });
    return true;
  }

  /**
   * 等待用户对当前待审方案做出决策（由 plan_submit 工具调用阻塞等待）。
   */
  waitForDecision(sessionId: string): Promise<{ decision: 'approve' | 'revise'; feedback?: string }> {
    const planId = randomUUID();
    return new Promise((resolve) => {
      this.pending.set(sessionId, { planId, sessionId, resolve });
    });
  }

  /** 用户决策：批准执行 / 打回修订。 */
  async decide(
    session: Session,
    decision: 'approve' | 'revise',
    feedback?: string,
  ): Promise<string> {
    const pending = this.pending.get(session.id);
    if (decision === 'approve') {
      session.planMode = 'execute';
      await session.append({ type: 'plan/change', phase: 'off' });
      pending?.resolve({ decision: 'approve', feedback });
      this.pending.delete(session.id);
      return '方案已批准，请立即按方案开始执行。';
    }
    session.planMode = 'plan';
    await session.append({ type: 'plan/change', phase: 'active', feedback });
    pending?.resolve({ decision: 'revise', feedback });
    this.pending.delete(session.id);
    return `用户提出修改意见，请修订方案后再次调用 plan_submit：${feedback ?? ''}`;
  }

  hasPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  state(session: Session): { phase: PlanPhase; title?: string; markdownPlan?: string } {
    const view = session.view();
    return { phase: view.plan.phase, title: view.plan.title, markdownPlan: view.plan.markdownPlan };
  }
}
