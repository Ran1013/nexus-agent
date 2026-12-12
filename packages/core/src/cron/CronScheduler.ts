import type { CronDeliveryConfig, CronRunRecord, CronTask } from '@nexus/protocol';
import { randomUUID } from 'node:crypto';
import parser from 'cron-parser';
import type { ConfigStore } from '../config/ConfigStore.js';
import type { CronRunStore } from './CronRunStore.js';
import { sanitizeExportText } from '../session/SessionExporter.js';

export interface CronSchedulerOptions {
  config: ConfigStore;
  /** 触发一个定时任务。 */
  trigger: (task: CronTask) => Promise<CronTriggerOutcome>;
  /** 扫描间隔（毫秒），默认 30 秒。 */
  intervalMs?: number;
  timezone?: string;
  /** V10：运行历史持久化仓库（缺省则不落盘）。 */
  runStore?: CronRunStore;
  /** V10：执行完成后的推送适配器（缺省则不推送）。 */
  deliver?: CronDeliveryAdapter;
  /** V10：注入时钟（测试用，保证确定性）。 */
  now?: () => number;
  /** V10：重试等待的实现（测试可注入为立即返回）。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 一次触发返回的结果（供运行记录与推送使用）。 */
export interface CronTriggerOutcome {
  /** 本轮使用的会话 id。 */
  sessionId?: string | null;
  /** 本轮的执行摘要（推送正文来源）。 */
  summary?: string;
}

/** V10：推送适配器（由宿主注入真实实现，测试注入离线 Mock）。 */
export interface CronDeliveryAdapter {
  /** 推送到飞书群聊。 */
  sendChat(chatId: string, text: string): Promise<string>;
  /** 创建飞书云文档。 */
  createDoc(title: string, content: string): Promise<string>;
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

/** 摘要截断上限：2000 字。 */
export const CRON_SUMMARY_MAX_CHARS = 2000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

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
    await this.execute(task, 'manual');
    return true;
  }

  /**
   * 以 webhook 来源执行一次（供入站 Webhook 触发器复用同一套落盘与推送链路）。
   *
   * 失败时**不重试**：Webhook 触发节奏由外部系统控制，失败应立即暴露。
   */
  async runWebhook(task: CronTask, outcome: CronTriggerOutcome): Promise<CronRunRecord> {
    const startedAt = new Date().toISOString();
    const start = this.now();
    const record = buildRunRecord(task.id, 'webhook', startedAt, outcome.sessionId ?? null);
    const status: 'success' | 'failed' = 'success';
    record.finishedAt = new Date().toISOString();
    record.durationMs = Math.max(0, this.now() - start);
    record.status = status;
    record.summary = truncateSummary(sanitizeExportText(outcome.summary ?? ''));
    await this.pushDelivery(record, task.delivery);
    await this.persist(record);
    this.recordHistory(task.id, startedAt, record.durationMs, record.status, undefined);
    return record;
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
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
          await this.execute(task, 'schedule');
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * 执行一个定时任务：失败后按 `maxRetries` / `retryDelayMs` 重试，
   * 最终结果写入运行历史并按 `delivery` 配置推送。
   */
  private async execute(task: CronTask, source: CronRunRecord['triggerSource']): Promise<void> {
    const maxAttempts = Math.max(0, task.maxRetries ?? 0) + 1;
    const startedAt = new Date().toISOString();
    const start = this.now();

    let attempts = 0;
    let status: 'success' | 'failed' = 'success';
    let error: string | null = null;
    let summary = '';
    let sessionId: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      try {
        const outcome = await this.options.trigger(task);
        summary = outcome.summary ?? '';
        sessionId = outcome.sessionId ?? null;
        status = 'success';
        error = null;
        break;
      } catch (err) {
        status = 'failed';
        error = (err as Error).message;
        if (attempt < maxAttempts) {
          const delay = task.retryDelayMs ?? 5000;
          if (delay > 0) await (this.options.sleep ?? defaultSleep)(delay);
        }
      }
    }

    const record = buildRunRecord(task.id, source, startedAt, sessionId);
    record.finishedAt = new Date().toISOString();
    record.durationMs = Math.max(0, this.now() - start);
    record.status = status;
    record.attempts = attempts;
    record.summary = truncateSummary(sanitizeExportText(summary));
    record.error = error ? sanitizeExportText(error) : null;

    // 先推送、后落盘：推送结果（deliveredTo / deliveryRef）必须一并写进运行记录。
    await this.pushDelivery(record, task.delivery);
    await this.persist(record);

    this.options.config.upsertCronTask({
      ...task,
      lastRunAt: startedAt,
      lastStatus: status,
      lastDurationMs: record.durationMs,
      lastMessage: error ?? null,
    });
    this.recordHistory(task.id, startedAt, record.durationMs, status, error ?? undefined);
  }

  /** 把运行记录写入持久化仓库（未配置仓库时静默跳过）。 */
  private async persist(record: CronRunRecord): Promise<void> {
    if (!this.options.runStore) return;
    await this.options.runStore.append(record);
  }

  /**
   * 按推送配置投递运行结果。
   *
   * 铁律：推送正文**必须先脱敏**（去除 sk- / Bearer / nx1: / PEM 私钥）。
   * 脱敏放在调度器这一层，保证任何推送适配器都拿不到未脱敏的原文。
   */
  private async pushDelivery(
    record: CronRunRecord,
    delivery: CronDeliveryConfig | undefined,
  ): Promise<void> {
    const adapter = this.options.deliver;
    const mode = delivery?.mode ?? 'none';
    if (!adapter || mode === 'none') return;
    const title = `定时任务 ${record.taskId} · ${record.status === 'success' ? '完成' : '失败'}`;
    const text = sanitizeExportText(buildDeliveryText(title, record));
    try {
      if (mode === 'feishu-chat') {
        const chatId = delivery?.chatId?.trim();
        if (!chatId) return;
        const ref = await adapter.sendChat(chatId, text);
        record.deliveredTo = 'feishu-chat';
        record.deliveryRef = ref;
      } else if (mode === 'feishu-doc') {
        const docTitle = `${delivery?.docTitlePrefix?.trim() || 'Nexus 定时任务'} · ${record.taskId}`;
        const ref = await adapter.createDoc(docTitle, text);
        record.deliveredTo = 'feishu-doc';
        record.deliveryRef = ref;
      }
    } catch {
      // 推送失败绝不影响任务本身的成败结论（记录仍已落盘）。
      record.deliveredTo = 'none';
      record.deliveryRef = null;
    }
  }

  private recordHistory(
    taskId: string,
    startedAt: string,
    durationMs: number,
    status: 'success' | 'failed',
    message?: string,
  ): void {
    this.history.push({ taskId, startedAt, durationMs, status, message });
    if (this.history.length > 100) this.history.shift();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  getHistory(): CronRunHistoryEntry[] {
    return [...this.history];
  }
}

/* ------------------------------ 辅助函数 ------------------------------ */

/** 构造一条运行记录骨架。 */
function buildRunRecord(
  taskId: string,
  source: CronRunRecord['triggerSource'],
  startedAt: string,
  sessionId: string | null,
): CronRunRecord {
  return {
    runId: randomUUID(),
    taskId,
    triggerSource: source,
    startedAt,
    finishedAt: startedAt,
    durationMs: 0,
    status: 'success',
    attempts: 1,
    sessionId,
    summary: '',
    deliveredTo: 'none',
    deliveryRef: null,
    error: null,
  };
}

/** 摘要截断到 2000 字。 */
export function truncateSummary(summary: string): string {
  return summary.length > CRON_SUMMARY_MAX_CHARS
    ? `${summary.slice(0, CRON_SUMMARY_MAX_CHARS)}…`
    : summary;
}

/** 组装推送正文。 */
export function buildDeliveryText(title: string, record: CronRunRecord): string {
  const lines = [
    title,
    `任务：${record.taskId}`,
    `状态：${record.status === 'success' ? '成功' : '失败'}`,
    `耗时：${record.durationMs} ms`,
    `尝试次数：${record.attempts}`,
    `触发来源：${record.triggerSource}`,
  ];
  if (record.error) lines.push(`错误：${record.error}`);
  if (record.summary) lines.push('', record.summary);
  return lines.join('\n');
}
