import { randomUUID } from 'node:crypto';
import type { ApprovalDecision, ApprovalPolicy } from '@nexus/protocol';

export interface ApprovalAskInput {
  toolName: string;
  title: string;
  detail?: string;
  reason: string;
  target?: string;
  params?: Record<string, unknown>;
}

export interface PendingApproval extends ApprovalAskInput {
  approvalId: string;
  createdAt: string;
}

export interface ApprovalServiceOptions {
  /** 等待用户响应的超时时间，默认 5 分钟；超时按拒绝处理（fail-closed）。 */
  timeoutMs?: number;
  policy?: ApprovalPolicy;
  /** 审批请求产生时的回调（宿主用于落盘 + SSE 广播）。 */
  onRequest?: (pending: PendingApproval) => void;
  onDecide?: (approvalId: string, decision: ApprovalDecision, note?: string) => void;
}

/**
 * 一次性提权审批服务。
 * - `ask`：挂起等待用户决定（allowed-once / rejected）
 * - `never`：子 Agent 专用，遇审批需求立即确定性拒绝，绝不阻塞用户
 * - `auto-allow`：直接放行（用于已被允许一次的上下文）
 */
export class ApprovalService {
  private readonly timeoutMs: number;
  private readonly policy: ApprovalPolicy;
  private readonly onRequest?: (pending: PendingApproval) => void;
  private readonly onDecide?: (approvalId: string, decision: ApprovalDecision, note?: string) => void;
  private readonly pending = new Map<
    string,
    { record: PendingApproval; resolve: (decision: ApprovalDecision) => void; timer: NodeJS.Timeout }
  >();

  constructor(options: ApprovalServiceOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.policy = options.policy ?? 'ask';
    this.onRequest = options.onRequest;
    this.onDecide = options.onDecide;
  }

  getPolicy(): ApprovalPolicy {
    return this.policy;
  }

  listPending(): PendingApproval[] {
    return [...this.pending.values()].map((p) => p.record);
  }

  /** 发起审批请求并等待用户决定。 */
  request(input: ApprovalAskInput): Promise<ApprovalDecision> {
    if (this.policy === 'never') {
      this.onDecide?.(`auto-${randomUUID()}`, 'rejected', '子 Agent 审批策略为 never');
      return Promise.resolve('rejected');
    }
    if (this.policy === 'auto-allow') return Promise.resolve('allowed-once');

    const approvalId = randomUUID();
    const record: PendingApproval = {
      ...input,
      approvalId,
      createdAt: new Date().toISOString(),
      params: input.params ?? {},
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(approvalId);
        this.onDecide?.(approvalId, 'unavailable', '审批超时未响应');
        resolve('unavailable');
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(approvalId, { record, resolve, timer });
      this.onRequest?.(record);
    });
  }

  /** 用户提交审批决定。 */
  decide(approvalId: string, decision: ApprovalDecision, note?: string): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(approvalId);
    this.onDecide?.(approvalId, decision, note);
    entry.resolve(decision);
    return true;
  }

  /** 取消所有挂起的审批（例如会话被停止）。 */
  cancelAll(): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.onDecide?.(id, 'cancelled', '会话已停止');
      entry.resolve('cancelled');
    }
    this.pending.clear();
  }
}
