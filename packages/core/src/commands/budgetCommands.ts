import type { SlashCommand, SlashCommandContext } from './types.js';

/**
 * `/budget` 斜杠命令：CLI / Web / 飞书三端共用同一实现。
 *
 * - `/budget`：展示本会话累计 Token、估算费用、各维度上限与剩余额度，以及今日全局费用；
 * - `/budget +$0.5` / `/budget +0.5`：为当前会话临时追加 $0.50 费用预算；
 * - `/budget +50k` / `/budget +100000`：为当前会话临时追加 Token 预算（支持 k / m 后缀）。
 *
 * 判定规则（避免歧义）：
 * - 带 `$` 前缀 → 一律按**费用**解释；
 * - 带 `k` / `m` 后缀 → 一律按 **Token** 解释；
 * - 其余情况：小数按费用、整数按 Token。
 */

/** `/budget` 命令依赖。 */
export interface BudgetCommandDeps {
  /** 读取当前会话的预算快照。 */
  snapshot: (ctx: SlashCommandContext) => Promise<{
    totalTokens: number;
    estimatedCostUsd: number | null;
    unpricedCalls: number;
    effectiveSessionCostLimitUsd: number | null;
    effectiveSessionTokenLimit: number | null;
    dailyCostUsd: number;
    dailyCostLimitUsd: number | null;
    extraCostUsd: number;
    extraTokens: number;
    warningLevel: 'none' | 'warning' | 'exceeded';
    exceededDimension?: 'session_cost' | 'session_token' | 'daily_cost';
  }>;
  /** 追加预算额度（写入 `budget/extended` 事件）。 */
  extend: (
    ctx: SlashCommandContext,
    extra: { extraCostUsd?: number; extraTokens?: number },
  ) => Promise<void>;
}

/** 解析 `/budget` 的加额参数。 */
export function parseBudgetAmount(
  raw: string,
): { extraCostUsd?: number; extraTokens?: number } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('+')) {
    return { error: '加额参数必须以 + 开头，例如 /budget +$0.5 或 /budget +50k。' };
  }
  let body = trimmed.slice(1).trim();
  if (!body) {
    return { error: '请提供加额数值，例如 /budget +$0.5 或 /budget +50k。' };
  }

  let isCost = false;
  if (body.startsWith('$')) {
    isCost = true;
    body = body.slice(1).trim();
  }

  const suffixMatch = /^([0-9]*\.?[0-9]+)\s*([km])$/i.exec(body);
  if (suffixMatch) {
    const value = Number(suffixMatch[1]);
    if (!Number.isFinite(value) || value <= 0) {
      return { error: '加额数值必须是正数。' };
    }
    const multiplier = suffixMatch[2]?.toLowerCase() === 'm' ? 1_000_000 : 1_000;
    return { extraTokens: Math.round(value * multiplier) };
  }

  if (!/^[0-9]*\.?[0-9]+$/.test(body)) {
    return { error: '无法解析加额数值，支持 $0.5 / 0.5 / 50k / 100000 这类写法。' };
  }
  const value = Number(body);
  if (!Number.isFinite(value) || value <= 0) {
    return { error: '加额数值必须是正数。' };
  }
  // 小数默认按费用解释，整数默认按 Token 解释
  if (isCost || body.includes('.')) {
    return { extraCostUsd: value };
  }
  return { extraTokens: Math.round(value) };
}

export function registerBudgetCommand(
  commands: { register: (cmd: SlashCommand) => void },
  deps: BudgetCommandDeps,
): void {
  commands.register({
    name: 'budget',
    description: '查看本会话 Token / 费用预算，或临时追加额度后继续对话',
    usage: '/budget | /budget +$0.5 | /budget +50k',
    async execute(ctx: SlashCommandContext): Promise<{ message: string; handled: boolean }> {
      const args = ctx.args.trim();
      const snapshot = await deps.snapshot(ctx);

      if (args.length === 0) {
        const lines = [
          `本会话累计：${snapshot.totalTokens} tokens` +
            (snapshot.estimatedCostUsd === null
              ? `，费用暂无法估算（${snapshot.unpricedCalls} 次调用未命中单价表）`
              : `，估算费用 $${snapshot.estimatedCostUsd.toFixed(4)}`),
          `会话费用上限：${formatLimit(snapshot.effectiveSessionCostLimitUsd, 'usd')}`,
          `会话 Token 上限：${formatLimit(snapshot.effectiveSessionTokenLimit, 'token')}`,
          `今日全局费用：$${snapshot.dailyCostUsd.toFixed(4)}（上限 ${formatLimit(snapshot.dailyCostLimitUsd, 'usd')}）`,
        ];
        if (snapshot.extraCostUsd > 0 || snapshot.extraTokens > 0) {
          lines.push(
            `本会话临时加额：+$${snapshot.extraCostUsd.toFixed(4)} / +${snapshot.extraTokens} tokens`,
          );
        }
        if (snapshot.warningLevel === 'warning') {
          lines.push('⚠️ 已达 80% 预算预警线，请尽快追加额度。');
        }
        if (snapshot.warningLevel === 'exceeded') {
          lines.push(
            `⛔ 预算已用尽（维度：${snapshot.exceededDimension ?? 'unknown'}），本轮已暂停。`,
          );
        }
        lines.push('用法：/budget +$0.5 追加费用额度，/budget +50k 追加 Token 额度。');
        return { message: lines.join('\n'), handled: true };
      }

      const parsed = parseBudgetAmount(args);
      if ('error' in parsed) {
        return { message: `${parsed.error}\n用法：/budget | /budget +$0.5 | /budget +50k`, handled: true };
      }

      await deps.extend(ctx, parsed);
      const after = await deps.snapshot(ctx);
      const added = [
        parsed.extraCostUsd !== undefined ? `+$${parsed.extraCostUsd.toFixed(4)} 费用额度` : null,
        parsed.extraTokens !== undefined ? `+${parsed.extraTokens} tokens` : null,
      ]
        .filter((v): v is string => v !== null)
        .join(' 与 ');
      return {
        message: [
          `已为当前会话追加${added}。`,
          `当前会话累计：${after.totalTokens} tokens，估算费用 $${(after.estimatedCostUsd ?? 0).toFixed(4)}。`,
          '现在可以直接继续对话。',
        ].join('\n'),
        handled: true,
      };
    },
  });
}

/** 上限格式化（null → 不限制）。 */
function formatLimit(value: number | null, kind: 'usd' | 'token'): string {
  if (value === null) return '不限制';
  return kind === 'usd' ? `$${value.toFixed(4)}` : `${value} tokens`;
}
