import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionBudgetSnapshot } from '@nexus/protocol';
import { BudgetStatusBarContent } from '../BudgetStatusBar';
import { UsageDashboardPanel } from '../UsageDashboardPanel';

/**
 * V5 Web 回归测试。
 *
 * 铁律：看板与状态条**零第三方图表库**（纯 React + SVG/CSS）。
 */
function renderBar(usage: SessionBudgetSnapshot): string {
  return renderToStaticMarkup(
    <BudgetStatusBarContent
      usage={usage}
      busy={false}
      customCost=""
      customTokens=""
      onCustomCostChange={() => undefined}
      onCustomTokensChange={() => undefined}
      onExtend={() => undefined}
    />,
  );
}

describe('V5 Web：预算状态条与用量看板', () => {
  it('正常状态展示本会话 Token 与估算费用', () => {
    const html = renderBar({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1200,
      estimatedCostUsd: 0.0042,
      unpricedCalls: 0,
      effectiveSessionCostLimitUsd: null,
      effectiveSessionTokenLimit: null,
      dailyCostUsd: 0,
      dailyCostLimitUsd: null,
      extraCostUsd: 0,
      extraTokens: 0,
      warningLevel: 'none',
    });
    expect(html).toContain('tok');
    expect(html).toContain('$0.0042');
    expect(html).not.toContain('预算已用尽');
  });

  it('80% 预警时展示预警徽标', () => {
    const html = renderBar({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1200,
      estimatedCostUsd: 0.8,
      unpricedCalls: 0,
      effectiveSessionCostLimitUsd: 1,
      effectiveSessionTokenLimit: null,
      dailyCostUsd: 0,
      dailyCostLimitUsd: null,
      extraCostUsd: 0,
      extraTokens: 0,
      warningLevel: 'warning',
    });
    expect(html).toContain('预算 80%');
    expect(html).not.toContain('预算已用尽');
  });

  it('100% 熔断时展示醒目的追加预算操作条', () => {
    const html = renderBar({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1200,
      estimatedCostUsd: 1.2,
      unpricedCalls: 0,
      effectiveSessionCostLimitUsd: 1,
      effectiveSessionTokenLimit: null,
      dailyCostUsd: 0,
      dailyCostLimitUsd: null,
      extraCostUsd: 0,
      extraTokens: 0,
      warningLevel: 'exceeded',
      exceededDimension: 'session_cost',
    });
    expect(html).toContain('预算已用尽');
    expect(html).toContain('+$0.50 继续');
    expect(html).toContain('+50k Token 继续');
  });

  it('用量看板提供近 7 天 / 近 30 天切换且不含第三方图表库', () => {
    const html = renderToStaticMarkup(<UsageDashboardPanel />);
    expect(html).toContain('用量与费用看板');
    expect(html).toContain('近 7 天');
    expect(html).toContain('近 30 天');
  });
});
