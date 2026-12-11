import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ModelDescriptor,
  ModelRole,
  UsageRecord,
  UsageSource,
  UsageSummaryResponse,
} from '@nexus/protocol';
import { estimateUsageCost } from './pricing.js';

/**
 * V5：Token / 费用账本。
 *
 * 存储布局：`<stateRoot>/usage/YYYY-MM.jsonl`（按月分片，单行一条 UsageRecord）。
 *
 * 铁律：
 * - 目录 `0700`、文件 `0600`；
 * - 账本内**绝不**写入 API Key、请求头或 Prompt 原文，只记录元数据与 Token / 费用估算；
 * - 损坏行容错跳过，绝不因为一行坏数据让整月账单不可读；
 * - 未命中单价的模型 `estimatedCostUsd` 记为 `null`（绝不瞎猜编造）。
 */

export interface UsageLedgerOptions {
  stateRoot: string;
  /** 读取模型描述符（用于用户自定义单价，优先级高于内置价表）。 */
  getModelDescriptor?: (providerId: string, modelId: string) => ModelDescriptor | undefined;
}

/** 会话用量汇总（与 `SessionBudgetSnapshot` 的用量部分一致）。 */
export interface SessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** 已知费用合计；存在未定价调用时为 null（无法估算）。 */
  estimatedCostUsd: number | null;
  /** 未命中单价的调用次数。 */
  unpricedCalls: number;
}

export class UsageLedger {
  readonly dir: string;
  private readonly getModelDescriptor?: (providerId: string, modelId: string) => ModelDescriptor | undefined;
  /** 账本内存缓存（首次读取时全量加载，之后增量追加）。 */
  private cache: UsageRecord[] | null = null;

  constructor(options: UsageLedgerOptions) {
    this.dir = path.join(options.stateRoot, 'usage');
    this.getModelDescriptor = options.getModelDescriptor;
  }

  /* --------------------------- 写入 --------------------------- */

  /**
   * 记录一次 LLM 调用的用量事件。
   *
   * `estimatedCostUsd` 缺省时按单价表自动估算；未定价模型保持 `null`。
   */
  async record(
    entry: Omit<UsageRecord, 'id' | 'date' | 'estimatedCostUsd'> & {
      estimatedCostUsd?: number | null;
    },
  ): Promise<UsageRecord> {
    const timestamp = entry.timestamp ?? new Date().toISOString();
    const date = formatLocalDate(timestamp);
    const totalTokens =
      entry.totalTokens ??
      entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;

    let estimatedCostUsd = entry.estimatedCostUsd;
    if (estimatedCostUsd === undefined) {
      const descriptor = this.getModelDescriptor?.(entry.providerId, entry.modelId);
      estimatedCostUsd = estimateUsageCost(
        entry.modelId,
        {
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
        },
        descriptor,
      );
    }

    const record: UsageRecord = {
      id: randomUUID(),
      timestamp,
      date,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      role: entry.role,
      source: entry.source,
      providerId: entry.providerId,
      modelId: entry.modelId,
      fallbackFrom: entry.fallbackFrom,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      totalTokens,
      estimatedCostUsd,
    };

    await this.appendRecord(record);
    if (this.cache) this.cache.push(record);
    return record;
  }

  /** 追加一行到当月分片文件（0600，原子行写）。 */
  private async appendRecord(record: UsageRecord): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, `${record.date.slice(0, 7)}.jsonl`);
    const line = `${JSON.stringify(record)}\n`;
    await fsp.appendFile(file, line, { mode: 0o600 });
    // 目录 / 文件权限兜底：历史文件或 umask 变化时也要保证 0600
    try {
      await fsp.chmod(file, 0o600);
    } catch {
      /* 权限收紧失败不阻塞记账 */
    }
    try {
      await fsp.chmod(this.dir, 0o700);
    } catch {
      /* 忽略 */
    }
  }

  /* --------------------------- 读取 --------------------------- */

  /** 读取指定月份分片里的全部有效记录（损坏行跳过）。 */
  async readMonth(month: string): Promise<UsageRecord[]> {
    const file = path.join(this.dir, `${month}.jsonl`);
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch {
      return [];
    }
    const out: UsageRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as UsageRecord;
        if (typeof parsed.date === 'string' && typeof parsed.sessionId === 'string') {
          out.push(parsed);
        }
      } catch {
        /* 损坏行容错跳过 */
      }
    }
    return out;
  }

  /** 读取覆盖指定日期区间的全部记录（只扫涉及的月份分片）。 */
  async readRange(fromDate: string, toDate: string): Promise<UsageRecord[]> {
    const months = monthsBetween(fromDate, toDate);
    const out: UsageRecord[] = [];
    for (const month of months) {
      const records = await this.readMonth(month);
      for (const record of records) {
        if (record.date < fromDate || record.date > toDate) continue;
        out.push(record);
      }
    }
    return out;
  }

  /** 汇总查询：近 N 天的按日 / 按模型 / 按角色分布。 */
  async querySummary(params: { days?: number; now?: Date } = {}): Promise<UsageSummaryResponse> {
    const days = Math.max(1, Math.min(365, Math.trunc(params.days ?? 7)));
    const now = params.now ?? new Date();
    const dates = dateRange(days, now);
    const fromDate = dates[0] ?? formatLocalDate(now.toISOString());
    const toDate = dates[dates.length - 1] ?? fromDate;
    const all = await this.ensureCache();
    const records = all.filter((r) => r.date >= fromDate && r.date <= toDate);

    const byDay = new Map<string, { calls: number; totalTokens: number; costUsd: number }>();
    for (const date of dates) byDay.set(date, { calls: 0, totalTokens: 0, costUsd: 0 });
    const byModel = new Map<
      string,
      { providerId: string; modelId: string; calls: number; totalTokens: number; costUsd: number }
    >();
    const byRole = new Map<
      string,
      { role: ModelRole; calls: number; totalTokens: number; costUsd: number }
    >();

    let totalCalls = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let totalCostUsd = 0;
    let unpricedCalls = 0;

    for (const record of records) {
      totalCalls += 1;
      totalTokens += record.totalTokens ?? 0;
      inputTokens += record.inputTokens ?? 0;
      outputTokens += record.outputTokens ?? 0;
      cacheReadTokens += record.cacheReadTokens ?? 0;
      const cost = record.estimatedCostUsd ?? null;

      const day = byDay.get(record.date) ?? { calls: 0, totalTokens: 0, costUsd: 0 };
      day.calls += 1;
      day.totalTokens += record.totalTokens ?? 0;
      if (cost !== null) day.costUsd += cost;
      byDay.set(record.date, day);

      const modelKey = `${record.providerId}::${record.modelId}`;
      const model = byModel.get(modelKey) ?? {
        providerId: record.providerId,
        modelId: record.modelId,
        calls: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      model.calls += 1;
      model.totalTokens += record.totalTokens ?? 0;
      if (cost !== null) model.costUsd += cost;
      byModel.set(modelKey, model);

      const roleKey = record.role ?? 'primary';
      const role = byRole.get(roleKey) ?? {
        role: roleKey,
        calls: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      role.calls += 1;
      role.totalTokens += record.totalTokens ?? 0;
      if (cost !== null) role.costUsd += cost;
      byRole.set(roleKey, role);

      if (cost === null) {
        unpricedCalls += 1;
      } else {
        totalCostUsd += cost;
      }
    }

    const models = [...byModel.values()].sort(
      (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens,
    );
    const roles = [...byRole.values()].sort(
      (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens,
    );

    return {
      days,
      totalCalls,
      totalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalCostUsd: roundUsd(totalCostUsd),
      unpricedCalls,
      byDay: dates.map((date) => {
        const day = byDay.get(date) ?? { calls: 0, totalTokens: 0, costUsd: 0 };
        return {
          date,
          calls: day.calls,
          totalTokens: day.totalTokens,
          costUsd: roundUsd(day.costUsd),
        };
      }),
      byModel: models.map((m) => ({
        providerId: m.providerId,
        modelId: m.modelId,
        calls: m.calls,
        totalTokens: m.totalTokens,
        costUsd: roundUsd(m.costUsd),
      })),
      byRole: roles.map((r) => ({
        role: r.role,
        calls: r.calls,
        totalTokens: r.totalTokens,
        costUsd: roundUsd(r.costUsd),
      })),
    };
  }

  /** 指定日期（默认今日）的全局费用合计（USD）。 */
  async getDailyCostUsd(date?: string): Promise<number> {
    const target = date ?? formatLocalDate(new Date().toISOString());
    const records = await this.readRange(target, target);
    let total = 0;
    for (const record of records) {
      if (record.estimatedCostUsd !== null && record.estimatedCostUsd !== undefined) {
        total += record.estimatedCostUsd;
      }
    }
    return roundUsd(total);
  }

  /** 汇总指定会话的全部调用（可附带子 Agent 会话 id）。 */
  async getSessionUsage(
    sessionId: string,
    options: { childSessionIds?: string[] } = {},
  ): Promise<SessionUsageTotals> {
    const ids = new Set<string>([sessionId, ...(options.childSessionIds ?? [])]);
    const records = await this.ensureCache();
    const totals: SessionUsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      unpricedCalls: 0,
    };
    let hasUnpriced = false;
    for (const record of records) {
      if (!ids.has(record.sessionId)) continue;
      totals.inputTokens += record.inputTokens ?? 0;
      totals.outputTokens += record.outputTokens ?? 0;
      totals.cacheReadTokens += record.cacheReadTokens ?? 0;
      totals.cacheWriteTokens += record.cacheWriteTokens ?? 0;
      totals.totalTokens += record.totalTokens ?? 0;
      if (record.estimatedCostUsd === null || record.estimatedCostUsd === undefined) {
        totals.unpricedCalls += 1;
        hasUnpriced = true;
      } else {
        totals.estimatedCostUsd = (totals.estimatedCostUsd ?? 0) + record.estimatedCostUsd;
      }
    }
    totals.estimatedCostUsd = roundUsd(totals.estimatedCostUsd ?? 0);
    if (hasUnpriced) {
      // 存在未定价调用时总额不可信 → 记为 null，绝不给出「看似精确」的假数字。
      totals.estimatedCostUsd = null;
    }
    return totals;
  }

  /** 读取某个会话的全部明细（按时间正序）。 */
  async listSessionRecords(sessionId: string): Promise<UsageRecord[]> {
    const records = await this.ensureCache();
    return records
      .filter((record) => record.sessionId === sessionId)
      .sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
  }

  /** 读取全部账本记录（跨月份分片），并缓存到内存。 */
  private async ensureCache(): Promise<UsageRecord[]> {
    if (!this.cache) this.cache = await this.readAll();
    return this.cache;
  }

  /** 读取全部账本记录（跨月份分片）。 */
  async readAll(): Promise<UsageRecord[]> {
    let months: string[];
    try {
      months = (await fsp.readdir(this.dir)).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, 7));
    } catch {
      return [];
    }
    const out: UsageRecord[] = [];
    for (const month of months.sort()) {
      out.push(...(await this.readMonth(month)));
    }
    return out;
  }

  /** 一键清空账本（仅测试与显式运维操作使用）。 */
  async clear(): Promise<void> {
    await fsp.rm(this.dir, { recursive: true, force: true });
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.cache = [];
  }
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

/** 把时间戳格式化为本地日历日 `YYYY-MM-DD`。 */
export function formatLocalDate(timestamp: string | Date = new Date()): string {
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 生成最近 N 天的日历日列表（含今天，按时间正序）。 */
export function dateRange(days: number, now: Date = new Date()): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    out.push(formatLocalDate(d));
  }
  return out;
}

/** 计算两个日历日之间涉及的月份分片（升序）。 */
export function monthsBetween(fromDate: string, toDate: string): string[] {
  const months = new Set<string>();
  const start = new Date(`${fromDate.slice(0, 7)}-01T00:00:00`);
  const end = new Date(`${toDate.slice(0, 7)}-01T00:00:00`);
  const cursor = new Date(start);
  let guard = 0;
  while (cursor <= end && guard < 64) {
    months.add(formatLocalDate(cursor).slice(0, 7));
    cursor.setMonth(cursor.getMonth() + 1);
    guard += 1;
  }
  return [...months].sort();
}

/** 金额四舍五入到 6 位小数。 */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** 账本文件是否存在（测试与自检使用）。 */
export function usageFileExists(stateRoot: string, month: string): boolean {
  return fs.existsSync(path.join(stateRoot, 'usage', `${month}.jsonl`));
}

/** 用量来源的合法枚举（供上层做兜底归一）。 */
export const USAGE_SOURCES: UsageSource[] = [
  'chat',
  'plan',
  'subagent',
  'compaction',
  'distill',
  'cron',
  'goal',
];
