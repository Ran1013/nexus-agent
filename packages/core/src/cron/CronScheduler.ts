import type { CronTask } from '@nexus/protocol';
import { randomUUID } from 'node:crypto';
import parser from 'cron-parser';
import type { ConfigStore } from '../config/ConfigStore.js';

export interface CronSchedulerOptions {
  config: ConfigStore;
  /** 触发一个定时任务。 */
  trigger: (task: CronTask) => Promise<void>;
  /** 扫描间隔（毫秒），默认 30 秒。 */
  intervalMs?: number;
  timezone?: string;
}

/** 新建/更新定时任务时的输入。 */
export type CronTaskInput = Partial<CronTask> &
  Pick<CronTask, 'name' | 'cronExpr' | 'prompt'>;

/** 内存态的最近运行摘要（持久化历史见 `CronRunStore`）。 */
export interface CronRunHistoryEntry {
  taskId: string;
  startedAt: string;
  durationMs: number;
  status: 'success' | 'failed';
  message?: string;
}

/**
 * Cron 定时调度器：持久化任务定义，到点触发 Agent 执行一轮 Turn。
 * 无人值守触发时审批策略由宿主固定为 never，避免永久挂死。
 */
export class CronScheduler {
  private readonly options: CronSchedulerOptions;
  private timer: NodeJS.Timeout | null = null;
  private readonly history: CronRunHistoryEntry[] = [];
  private running = false;

  constructor(options: CronSchedulerOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer) return;
    const interval = this.options.intervalMs ?? 30_000;
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  list(): CronTask[] {
    return this.options.config.readCronTasks();
  }

  async upsert(task: CronTaskInput): Promise<CronTask> {
    const existing = task.id ? this.list().find((t) => t.id === task.id) : undefined;
    const next: CronTask = {
      id: task.id ?? existing?.id ?? randomUUID(),
      name: task.name,
      cronExpr: task.cronExpr,
      prompt: task.prompt,
      workspacePath: task.workspacePath ?? null,
      sessionId: task.sessionId ?? null,
      permissionPreset: task.permissionPreset ?? 'workspace-write',
      enabled: task.enabled ?? true,
      createdAt: task.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
      lastRunAt: existing?.lastRunAt ?? null,
      lastStatus: existing?.lastStatus ?? null,
      lastDurationMs: existing?.lastDurationMs ?? null,
      lastMessage: existing?.lastMessage ?? null,
      maxRetries: task.maxRetries ?? existing?.maxRetries ?? 0,
      retryDelayMs: task.retryDelayMs ?? existing?.retryDelayMs ?? 5000,
      delivery: task.delivery ?? existing?.delivery ?? { mode: 'none' },
    };
    // 校验 Cron 表达式
    this.nextRun(next.cronExpr);
    this.options.config.upsertCronTask(next);
    return next;
  }

  remove(id: string): boolean {
    return this.options.config.removeCronTask(id);
  }

  /** 计算下一次触发时间。 */
  nextRun(cronExpr: string, from = new Date()): Date {
    const interval = parser.parseExpression(cronExpr, {
      currentDate: from,
      tz: this.options.timezone ?? 'Asia/Shanghai',
    });
    return interval.next().toDate();
  }

  /** 手动立即执行一次。 */
  async runNow(id: string): Promise<boolean> {
    const task = this.list().find((t) => t.id === id);
    if (!task) return false;
    await this.execute(task);
    return true;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      for (const task of this.list()) {
        if (!task.enabled) continue;
        // 基准时间必须是「上一次实际执行时间」或「任务创建时间」。
        // 早期实现用 now 作基准，而 nextRun(expr, now) 永远返回严格大于 now 的未来时间，
        // 导致新建任务永远不满足 next <= now —— 定时任务根本不会自动触发。
        const base = task.lastRunAt
          ? new Date(task.lastRunAt).getTime()
          : new Date(task.createdAt).getTime();
        if (!Number.isFinite(base)) continue;
        const next = this.nextRun(task.cronExpr, new Date(base)).getTime();
        if (next <= now) {
          await this.execute(task);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async execute(task: CronTask): Promise<void> {
    const startedAt = new Date().toISOString();
    const start = Date.now();
    let status: 'success' | 'failed' = 'success';
    let message: string | undefined;
    try {
      await this.options.trigger(task);
    } catch (err) {
      status = 'failed';
      message = (err as Error).message;
    }
    const durationMs = Date.now() - start;
    this.history.push({ taskId: task.id, startedAt, durationMs, status, message });
    if (this.history.length > 100) this.history.shift();

    this.options.config.upsertCronTask({
      ...task,
      lastRunAt: startedAt,
      lastStatus: status,
      lastDurationMs: durationMs,
      lastMessage: message ?? null,
    });
  }

  getHistory(): CronRunHistoryEntry[] {
    return [...this.history];
  }
}
