import type {
  BudgetConfig,
  BudgetDimension,
  SessionBudgetSnapshot,
  SessionEvent,
} from '@nexus/protocol';
import type { SessionUsageTotals } from './UsageLedger.js';

/**
 * V5：分级预算熔断器。
 *
 * - 80% 软告警：同一会话同一维度只提醒一次（防刷屏）；
 * - 100% 硬熔断：在**下一次 LLM 调用之前**阻断，优雅结束本轮（保留全部历史与工作区现场）；
 * - 会话级临时加额：`budget/extended` 事件持久化，重启后依然生效，
 *   且会话加额同时豁免当日全局上限的对应增量（避免「点了继续却立刻又被日限卡死」）。
 */

/** 会话级临时加额。 */
export interface BudgetExtensions {
  extraCostUsd: number;
  extraTokens: number;
}

/** 预算软告警（80%）。 */
export interface BudgetWarning {
  dimension: BudgetDimension;
  ratio: number;
  currentValue: number;
  limitValue: number;
  message: string;
}

/** 预算熔断（100%）。 */
export interface BudgetExceeded {
  dimension: BudgetDimension;
  ratio: number;
  currentValue: number;
  limitValue: number;
  message: string;
}

/** LLM 调用前的闸门结果。 */
export interface BudgetCallGate {
  allowed: boolean;
  warning?: BudgetWarning;
  exceeded?: BudgetExceeded;
}

export interface BudgetGuardOptions {
  /** 读取当前预算配置。 */
  getConfig: () => BudgetConfig;
}

export class BudgetGuard {
  private readonly options: BudgetGuardOptions;
  /** 已告警维度（`sessionId:dimension`），保证同一会话同一维度只提醒一次。 */
  private readonly warned = new Set<string>();

  constructor(options: BudgetGuardOptions) {
    this.options = options;
  }

  /** 清空告警记录（会话恢复或配置变更时调用）。 */
  resetWarnings(sessionId?: string): void {
    if (!sessionId) {
      this.warned.clear();
      return;
    }
    for (const key of [...this.warned]) {
      if (key.startsWith(`${sessionId}:`)) this.warned.delete(key);
    }
  }

  /**
   * 计算会话预算快照。
   *
   * @param sessionId 会话 id。
   * @param sessionUsage 会话累计用量。
   * @param sessionExtensions 会话级临时加额。
   * @param dailyCostUsd 今日全局费用。
   */
  evaluate(params: {
    sessionId: string;
    sessionUsage: SessionUsageTotals;
    sessionExtensions: BudgetExtensions;
    dailyCostUsd: number;
    config?: BudgetConfig;
  }): SessionBudgetSnapshot {
    const config = params.config ?? this.options.getConfig();
    const threshold = config.warningThreshold ?? 0.8;

    const effectiveSessionCostLimitUsd =
      config.sessionCostLimitUsd !== null && config.sessionCostLimitUsd !== undefined
        ? config.sessionCostLimitUsd + params.sessionExtensions.extraCostUsd
        : null;
    const effectiveSessionTokenLimit =
      config.sessionTokenLimit !== null && config.sessionTokenLimit !== undefined
        ? config.sessionTokenLimit + params.sessionExtensions.extraTokens
        : null;
    const effectiveDailyCostLimitUsd =
      config.dailyCostLimitUsd !== null && config.dailyCostLimitUsd !== undefined
        ? config.dailyCostLimitUsd + params.sessionExtensions.extraCostUsd
        : null;

    const sessionCostUsd = params.sessionUsage.estimatedCostUsd ?? 0;
    const dimensions: {
      dimension: BudgetDimension;
      current: number;
      limit: number | null;
    }[] = [
      {
        dimension: 'session_cost',
        current: sessionCostUsd,
        limit: effectiveSessionCostLimitUsd,
      },
      {
        dimension: 'session_token',
        current: params.sessionUsage.totalTokens,
        limit: effectiveSessionTokenLimit,
      },
      {
        dimension: 'daily_cost',
        current: params.dailyCostUsd,
        limit: effectiveDailyCostLimitUsd,
      },
    ];

    let warningLevel: SessionBudgetSnapshot['warningLevel'] = 'none';
    let exceededDimension: BudgetDimension | undefined;
    let warningRatio = 0;
    let warningCurrent = 0;
    let warningLimit = 0;

    for (const item of dimensions) {
      if (item.limit === null || item.limit <= 0) continue;
      const ratio = item.current / item.limit;
      if (ratio >= 1) {
        warningLevel = 'exceeded';
        exceededDimension = item.dimension;
        warningRatio = ratio;
        warningCurrent = item.current;
        warningLimit = item.limit;
        break;
      }
      if (ratio >= threshold && warningLevel === 'none') {
        warningLevel = 'warning';
        warningRatio = ratio;
        warningCurrent = item.current;
        warningLimit = item.limit;
      }
    }

    return {
      inputTokens: params.sessionUsage.inputTokens,
      outputTokens: params.sessionUsage.outputTokens,
      cacheReadTokens: params.sessionUsage.cacheReadTokens,
      cacheWriteTokens: params.sessionUsage.cacheWriteTokens,
      totalTokens: params.sessionUsage.totalTokens,
      estimatedCostUsd: params.sessionUsage.estimatedCostUsd,
      unpricedCalls: params.sessionUsage.unpricedCalls,
      effectiveSessionCostLimitUsd,
      effectiveSessionTokenLimit,
      dailyCostUsd: params.dailyCostUsd,
      dailyCostLimitUsd: effectiveDailyCostLimitUsd,
      extraCostUsd: params.sessionExtensions.extraCostUsd,
      extraTokens: params.sessionExtensions.extraTokens,
      warningLevel,
      exceededDimension,
    };
  }

  /**
   * LLM 调用前的闸门判定。
   *
   * - 超限 → `allowed: false`（调用方必须优雅结束本轮，绝不抛未捕获异常）；
   * - 达到软告警线且本会话该维度尚未提醒过 → `warning`（并记录，保证不刷屏）。
   */
  checkBeforeCall(params: {
    sessionId: string;
    sessionUsage: SessionUsageTotals;
    sessionExtensions: BudgetExtensions;
    dailyCostUsd: number;
    config?: BudgetConfig;
  }): BudgetCallGate {
    const snapshot = this.evaluate(params);
    const config = params.config ?? this.options.getConfig();
    const threshold = config.warningThreshold ?? 0.8;

    if (snapshot.warningLevel === 'exceeded') {
      const dimension = snapshot.exceededDimension ?? 'session_cost';
      const current = this.currentValue(dimension, params, snapshot);
      const limit = this.limitValue(dimension, snapshot);
      return {
        allowed: false,
        exceeded: {
          dimension,
          ratio: limit > 0 ? current / limit : 1,
          currentValue: current,
          limitValue: limit,
          message: buildExceededMessage(dimension, current, limit),
        },
      };
    }

    if (snapshot.warningLevel === 'warning') {
      const dimension = this.warningDimension(params, snapshot, threshold);
      const key = `${params.sessionId}:${dimension}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        const current = this.currentValue(dimension, params, snapshot);
        const limit = this.limitValue(dimension, snapshot);
        return {
          allowed: true,
          warning: {
            dimension,
            ratio: limit > 0 ? current / limit : 0,
            currentValue: current,
            limitValue: limit,
            message: buildWarningMessage(dimension, current, limit, threshold),
          },
        };
      }
    }

    return { allowed: true };
  }

  private currentValue(
    dimension: BudgetDimension,
    params: {
      sessionUsage: SessionUsageTotals;
      dailyCostUsd: number;
    },
    snapshot: SessionBudgetSnapshot,
  ): number {
    if (dimension === 'session_cost') return snapshot.estimatedCostUsd ?? 0;
    if (dimension === 'session_token') return params.sessionUsage.totalTokens;
    return params.dailyCostUsd;
  }

  private limitValue(dimension: BudgetDimension, snapshot: SessionBudgetSnapshot): number {
    if (dimension === 'session_cost') return snapshot.effectiveSessionCostLimitUsd ?? 0;
    if (dimension === 'session_token') return snapshot.effectiveSessionTokenLimit ?? 0;
    return snapshot.dailyCostLimitUsd ?? 0;
  }

  /** 找出最先达到软告警线的维度。 */
  private warningDimension(
    params: {
      sessionUsage: SessionUsageTotals;
      dailyCostUsd: number;
    },
    snapshot: SessionBudgetSnapshot,
    threshold: number,
  ): BudgetDimension {
    const candidates: { dimension: BudgetDimension; ratio: number }[] = [];
    const sessionCost = snapshot.estimatedCostUsd ?? 0;
    if (snapshot.effectiveSessionCostLimitUsd && snapshot.effectiveSessionCostLimitUsd > 0) {
      candidates.push({
        dimension: 'session_cost',
        ratio: sessionCost / snapshot.effectiveSessionCostLimitUsd,
      });
    }
    if (snapshot.effectiveSessionTokenLimit && snapshot.effectiveSessionTokenLimit > 0) {
      candidates.push({
        dimension: 'session_token',
        ratio: params.sessionUsage.totalTokens / snapshot.effectiveSessionTokenLimit,
      });
    }
    if (snapshot.dailyCostLimitUsd && snapshot.dailyCostLimitUsd > 0) {
      candidates.push({
        dimension: 'daily_cost',
        ratio: params.dailyCostUsd / snapshot.dailyCostLimitUsd,
      });
    }
    candidates.sort((a, b) => b.ratio - a.ratio);
    const best = candidates[0];
    return best && best.ratio >= threshold ? best.dimension : 'session_cost';
  }
}

/**
 * 汇总会话的临时加额（来自 `budget/extended` 事件，重启后依然生效）。
 */
export function sumBudgetExtensions(events: SessionEvent[]): BudgetExtensions {
  let extraCostUsd = 0;
  let extraTokens = 0;
  for (const event of events) {
    if (event.type !== 'budget/extended') continue;
    extraCostUsd += event.extraCostUsd ?? 0;
    extraTokens += event.extraTokens ?? 0;
  }
  return { extraCostUsd, extraTokens };
}

/** 80% 软告警文案。 */
function buildWarningMessage(
  dimension: BudgetDimension,
  current: number,
  limit: number,
  threshold: number,
): string {
  const percent = Math.round(threshold * 100);
  if (dimension === 'session_token') {
    return `本会话 Token 用量已达上限的 ${percent}%（${current} / ${limit} tokens）。`;
  }
  if (dimension === 'daily_cost') {
    return `今日全局费用已达上限的 ${percent}%（$${current.toFixed(4)} / $${limit.toFixed(4)}）。`;
  }
  return `本会话费用已达上限的 ${percent}%（$${current.toFixed(4)} / $${limit.toFixed(4)}）。`;
}

/** 100% 熔断文案。 */
function buildExceededMessage(
  dimension: BudgetDimension,
  current: number,
  limit: number,
): string {
  if (dimension === 'session_token') {
    return `本会话 Token 预算已用尽（${current} / ${limit} tokens），本轮已暂停。可用 /budget +50k 追加额度后继续。`;
  }
  if (dimension === 'daily_cost') {
    return `今日全局费用预算已用尽（$${current.toFixed(4)} / $${limit.toFixed(4)}），本轮已暂停。可用 /budget +$0.50 追加额度后继续。`;
  }
  return `本会话费用预算已用尽（$${current.toFixed(4)} / $${limit.toFixed(4)}），本轮已暂停。可用 /budget +$0.50 追加额度后继续。`;
}
