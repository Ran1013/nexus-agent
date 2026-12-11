import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { BarChart3, RefreshCw } from 'lucide-react';
import type { UsageSummaryResponse } from '@nexus/protocol';
import { api } from '../api';
import { Button, Panel, Spinner } from './ui';

/**
 * V5「用量与费用看板」。
 *
 * 铁律：**纯 React + SVG/CSS**，零第三方图表库（严禁 echarts / chart.js / recharts）。
 */
export function UsageDashboardPanel() {
  const [days, setDays] = useState<7 | 30>(7);
  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (window: number): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setSummary(await api.usageSummary(window));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(days);
  }, [days]);

  const maxCost = useMemo(() => {
    if (!summary) return 0;
    return summary.byDay.reduce((max, day) => Math.max(max, day.costUsd), 0);
  }, [summary]);

  const cacheHitRate = useMemo(() => {
    if (!summary) return 0;
    const denom = summary.inputTokens + summary.cacheReadTokens;
    if (denom <= 0) return 0;
    return summary.cacheReadTokens / denom;
  }, [summary]);

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          <BarChart3 size={14} />
          用量与费用看板
        </span>
      }
      actions={
        <div className="flex items-center gap-2">
          <div className="flex overflow-hidden rounded-md border" style={{ borderColor: 'var(--app-border)' }}>
            {[7, 30].map((option) => (
              <button
                key={option}
                type="button"
                className="px-2 py-1 text-[11px]"
                style={{
                  background: days === option ? 'var(--app-accent)' : 'transparent',
                  color: days === option ? 'var(--app-bg)' : 'var(--app-muted)',
                }}
                onClick={() => setDays(option as 7 | 30)}
              >
                近 {option} 天
              </button>
            ))}
          </div>
          <Button variant="ghost" onClick={() => void load(days)}>
            <RefreshCw size={12} />
          </Button>
        </div>
      }
    >
      {loading && !summary ? (
        <div className="flex items-center justify-center gap-2 py-6 text-sm muted">
          <Spinner />
          正在统计用量…
        </div>
      ) : error ? (
        <div className="py-4 text-xs" style={{ color: 'var(--app-danger)' }}>
          {error}
        </div>
      ) : summary ? (
        <div className="flex flex-col gap-4">
          {/* KPI 卡片 */}
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <Kpi label="总费用" value={`$${summary.totalCostUsd.toFixed(4)}`} />
            <Kpi label="总 Token" value={String(summary.totalTokens)} />
            <Kpi label="调用次数" value={String(summary.totalCalls)} />
            <Kpi label="缓存命中率" value={`${(cacheHitRate * 100).toFixed(1)}%`} />
          </div>

          {summary.unpricedCalls > 0 ? (
            <div className="text-[11px] muted">
              有 {summary.unpricedCalls} 次调用未命中单价表，费用记为「未定价」（不计入总额）。
            </div>
          ) : null}

          {/* 按日费用柱状图（纯 SVG） */}
          <div>
            <div className="mb-1 text-[11px] font-medium uppercase tracking-wide muted">
              按日费用趋势
            </div>
            <DailyCostChart days={summary.byDay} maxCost={maxCost} />
          </div>

          {/* 按模型 / 按角色占比 */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <DistributionList
              title="按模型消耗"
              rows={summary.byModel.map((model) => ({
                key: `${model.providerId}/${model.modelId}`,
                calls: model.calls,
                tokens: model.totalTokens,
                costUsd: model.costUsd,
              }))}
              totalCostUsd={summary.totalCostUsd}
            />
            <DistributionList
              title="按角色消耗"
              rows={summary.byRole.map((role) => ({
                key: role.role,
                calls: role.calls,
                tokens: role.totalTokens,
                costUsd: role.costUsd,
              }))}
              totalCostUsd={summary.totalCostUsd}
            />
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

function Kpi({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div
      className="rounded-lg border px-3 py-2"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
    >
      <div className="text-[10px] uppercase tracking-wide muted">{label}</div>
      <div className="mt-0.5 font-mono text-sm font-semibold">{value}</div>
    </div>
  );
}

/** 按日费用柱状图（纯 SVG，零第三方图表库）。 */
function DailyCostChart({
  days,
  maxCost,
}: {
  days: { date: string; costUsd: number; calls: number }[];
  maxCost: number;
}): ReactElement {
  const width = 640;
  const height = 140;
  const padding = 6;
  const count = Math.max(1, days.length);
  const slot = (width - padding * 2) / count;
  const barWidth = Math.max(2, slot * 0.62);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full"
      style={{ height: 140 }}
      role="img"
      aria-label="按日费用趋势"
    >
      {days.map((day, index) => {
        const ratio = maxCost > 0 ? day.costUsd / maxCost : 0;
        const barHeight = Math.max(day.costUsd > 0 ? 2 : 0, ratio * (height - padding * 2));
        const x = padding + index * slot + (slot - barWidth) / 2;
        const y = height - padding - barHeight;
        return (
          <g key={day.date}>
            <title>{`${day.date}  $${day.costUsd.toFixed(4)}  调用 ${day.calls}`}</title>
            <rect
              x={x}
              y={y}
              width={barWidth}
              height={barHeight}
              rx={2}
              style={{ fill: day.costUsd > 0 ? 'var(--app-accent)' : 'var(--app-border)' }}
            />
          </g>
        );
      })}
    </svg>
  );
}

/** 消耗占比列表（纯 CSS 进度条）。 */
function DistributionList({
  title,
  rows,
  totalCostUsd,
}: {
  title: string;
  rows: { key: string; calls: number; tokens: number; costUsd: number }[];
  totalCostUsd: number;
}): ReactElement {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium uppercase tracking-wide muted">{title}</div>
      {rows.length === 0 ? (
        <div className="text-[11px] muted">暂无数据</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((row) => {
            const ratio = totalCostUsd > 0 ? row.costUsd / totalCostUsd : 0;
            return (
              <div key={row.key}>
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-mono">{row.key}</span>
                  <span className="muted">
                    ${row.costUsd.toFixed(4)} · {row.tokens} tok · {row.calls} 次
                  </span>
                </div>
                <div
                  className="mt-0.5 h-1.5 overflow-hidden rounded"
                  style={{ background: 'var(--app-panel-2)' }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.min(100, Math.round(ratio * 100))}%`,
                      background: 'var(--app-accent)',
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
