import { useState } from 'react';
import type { ReactElement } from 'react';
import { AlertTriangle, Coins, Plus } from 'lucide-react';
import type { SessionBudgetSnapshot } from '@nexus/protocol';
import { api } from '../api';
import { useAppStore } from '../store/appStore';
import { Button } from './ui';

/**
 * V5 会话顶部预算状态条。
 *
 * - 常驻展示本会话累计 Token 与估算费用；
 * - 达 80% 显示黄色预警；
 * - 达 100% 熔断时显示醒目操作条，可一键「+$0.50 继续」/「+50k Token 继续」，
 *   或自定义加额，点击后调用 `POST /api/sessions/:id/budget/extend`。
 */
export function BudgetStatusBar(): ReactElement | null {
  const view = useAppStore((s) => s.view);
  const pushToast = useAppStore((s) => s.pushToast);
  const [busy, setBusy] = useState(false);
  const [customCost, setCustomCost] = useState('');
  const [customTokens, setCustomTokens] = useState('');

  const usage: SessionBudgetSnapshot | undefined = view?.usageSummary;
  if (!view || !usage) return null;

  const extend = async (payload: {
    extraCostUsd?: number;
    extraTokens?: number;
  }): Promise<void> => {
    setBusy(true);
    try {
      await api.extendBudget(view.sessionId, payload);
      pushToast('success', '已追加预算，可继续对话。');
      setCustomCost('');
      setCustomTokens('');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BudgetStatusBarContent
      usage={usage}
      busy={busy}
      customCost={customCost}
      customTokens={customTokens}
      onCustomCostChange={setCustomCost}
      onCustomTokensChange={setCustomTokens}
      onExtend={extend}
    />
  );
}

/**
 * 纯展示层（与 store / api 解耦，便于单测与快照）。
 */
export function BudgetStatusBarContent({
  usage,
  busy,
  customCost,
  customTokens,
  onCustomCostChange,
  onCustomTokensChange,
  onExtend,
}: {
  usage: SessionBudgetSnapshot;
  busy: boolean;
  customCost: string;
  customTokens: string;
  onCustomCostChange: (value: string) => void;
  onCustomTokensChange: (value: string) => void;
  onExtend: (payload: { extraCostUsd?: number; extraTokens?: number }) => void;
}): ReactElement {
  const costText =
    usage.estimatedCostUsd === null ? '费用未定价' : `$${usage.estimatedCostUsd.toFixed(4)}`;

  const exceeded = usage.warningLevel === 'exceeded';
  const warning = usage.warningLevel === 'warning';

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5"
      style={{
        borderColor: 'var(--app-border)',
        background: 'var(--app-panel)',
        color: exceeded ? 'var(--app-danger)' : warning ? 'var(--app-warn)' : undefined,
      }}
    >
      <span className="chip" title="本会话累计 Token 与估算费用">
        <Coins size={12} />
        <span className="font-mono">
          {formatTokens(usage.totalTokens)} tok · {costText}
        </span>
      </span>

      {warning ? (
        <span className="chip" style={{ color: 'var(--app-warn)' }} title="预算已达 80%">
          <AlertTriangle size={12} />
          预算 80%
        </span>
      ) : null}

      {exceeded ? (
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <span className="chip" style={{ color: 'var(--app-danger)' }}>
            <AlertTriangle size={12} />
            预算已用尽（{usage.exceededDimension ?? 'unknown'}），本轮已暂停
          </span>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => onExtend({ extraCostUsd: 0.5 })}
          >
            <Plus size={12} />
            +$0.50 继续
          </Button>
          <Button
            variant="default"
            disabled={busy}
            onClick={() => onExtend({ extraTokens: 50_000 })}
          >
            <Plus size={12} />
            +50k Token 继续
          </Button>
          <input
            className="input"
            style={{ width: 110 }}
            type="number"
            min={0}
            step="0.05"
            placeholder="自定义 $"
            value={customCost}
            onChange={(event) => onCustomCostChange(event.target.value)}
          />
          <Button
            variant="ghost"
            disabled={busy || Number(customCost) <= 0}
            onClick={() => onExtend({ extraCostUsd: Number(customCost) })}
          >
            追加
          </Button>
          <input
            className="input"
            style={{ width: 110 }}
            type="number"
            min={0}
            step={1000}
            placeholder="自定义 tokens"
            value={customTokens}
            onChange={(event) => onCustomTokensChange(event.target.value)}
          />
          <Button
            variant="ghost"
            disabled={busy || Number(customTokens) <= 0}
            onClick={() => onExtend({ extraTokens: Math.round(Number(customTokens)) })}
          >
            追加
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Token 数紧凑显示（12.4k / 3.2M）。 */
function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}
