import { randomUUID } from 'node:crypto';
import type { ApprovalDecision } from '@nexus/protocol';

export interface QuestionOptions {
  label: string;
  value: string;
}

export interface QuestionAskInput {
  prompt: string;
  options?: QuestionOptions[];
  multiple?: boolean;
  toolCallId?: string;
}

export interface PendingQuestion extends QuestionAskInput {
  questionId: string;
  createdAt: string;
}

export interface QuestionServiceOptions {
  timeoutMs?: number;
  onRequest?: (pending: PendingQuestion) => void;
  onAnswer?: (questionId: string, answer: string | string[]) => void;
}

/** ask_user 提问服务：挂起工具调用直至用户作答。 */
export class QuestionService {
  private readonly timeoutMs: number;
  private readonly onRequest?: (pending: PendingQuestion) => void;
  private readonly onAnswer?: (questionId: string, answer: string | string[]) => void;
  private readonly pending = new Map<
    string,
    { record: PendingQuestion; resolve: (answer: string | string[]) => void; timer: NodeJS.Timeout }
  >();

  constructor(options: QuestionServiceOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.onRequest = options.onRequest;
    this.onAnswer = options.onAnswer;
  }

  listPending(): PendingQuestion[] {
    return [...this.pending.values()].map((p) => p.record);
  }

  request(input: QuestionAskInput): Promise<string | string[]> {
    const questionId = `q-${randomUUID()}`;
    const record: PendingQuestion = {
      ...input,
      options: input.options ?? [],
      multiple: input.multiple ?? false,
      questionId,
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(questionId);
        resolve('');
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(questionId, { record, resolve, timer });
      this.onRequest?.(record);
    });
  }

  answer(questionId: string, answer: string | string[]): boolean {
    const entry = this.pending.get(questionId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(questionId);
    this.onAnswer?.(questionId, answer);
    entry.resolve(answer);
    return true;
  }

  cancelAll(): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve('');
    }
    this.pending.clear();
  }
}

export type { ApprovalDecision };
