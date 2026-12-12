import { useState } from 'react';
import { Gauge, Minimize2 } from 'lucide-react';
import { useEffect } from 'react';
import type { ContextBudgetSnapshot, ContextCompactResult } from '@nexus/protocol';
import { api } from '../api';
import { useAppStore } from '../store/appStore';
import { Button } from './ui';

/**
 * V10：上下文水位条。
 *
 * 展示当前估算 Token / 上下文窗口的进度条（绿 / 黄 / 红三级预警）
 * 与已压缩次数，并提供「压缩上下文」按钮。
 *
 * 面板内容与容器分离，内容组件可被纯 SSR 测试直接渲染。
 */

export interface ContextMeterBarContentProps {
  snapshot: ContextBudgetSnapshot | null;
  busy?: boolean;
  /** 上一次压缩的结果（用于提示节省了多少 Token）。 */
  lastResult?: ContextCompactResult | null;
  onCompact: () => void;
}

/** 按预警级别给出进度条颜色。 */
export function contextMeterColor(level: ContextBudgetSnapshot['warningLevel']): string {
  if (level === 'critical') return 'var(--app-danger)';
  if (level === 'high') return 'var(--app-warn)';
  return 'var(--app-success)';
}

/** 预警级别对应的中文文案。 */
export function contextWarningLabel(level: ContextBudgetSnapshot['warningLevel']): string {
  if (level === 'critical') return '上下文接近上限';
  if (level === 'high') return '上下文偏高';
  return '上下文正常';
}

export function ContextMeterBarContent({
  snapshot,
  busy = false,
  lastResult = null,
  onCompact,
}: ContextMeterBarContentProps) {
  const [open, setOpen] = useState(false);

  if (!snapshot) {
    return (
      <div className="flex items-center gap-2 text-[11px] muted">
        <Gauge size={12} />
        <span>上下文水位未知</span>
      </div>
    );
  }

  const ratio = Math.min(1, snapshot.utilization);
  const percent = (snapshot.utilization * 100).toFixed(1);
  const color = contextMeterColor(snapshot.warningLevel);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] muted hover:opacity-80"
          aria-label="上下文水位详情"
        >
          <Gauge size={12} />
          <span>
            上下文 {snapshot.estimatedTokens} / {snapshot.contextWindow} Token（{percent}%）
          </span>
        </button>

        <div
          className="h-1.5 w-28 overflow-hidden rounded-full"
          style={{ background: 'var(--app-panel-2)' }}
          role="progressbar"
          aria-label="上下文占用比例"
          aria-valuenow={Math.round(ratio * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full rounded-full" style={{ width: `${ratio * 100}%`, background: color }} />
        </div>

        <span className="text-[11px]" style={{ color }}>
          {contextWarningLabel(snapshot.warningLevel)}
        </span>

        <span className="text-[11px] muted">已压缩 {snapshot.compactedCount} 次</span>

        <Button
          className="px-2 py-1 text-[11px]"
          disabled={busy}
          onClick={onCompact}
          title="压缩早期对话，保留最近关键轮次"
        >
          <Minimize2 size={12} />
          压缩上下文
        </Button>
      </div>

      {open ? (
        <div className="rounded-lg border px-2 py-1.5 text-[11px] muted" style={{ borderColor: 'var(--app-border)' }}>
          <div>消息条数：{snapshot.messageCount}</div>
          <div>压缩次数：{snapshot.compactedCount}</div>
          <div>上次压缩：{snapshot.lastCompactedAt ?? '从未压缩'}</div>
          {lastResult ? (
            <div style={{ color: 'var(--app-success)' }}>
              上次压缩节省 {lastResult.savedTokens} Token（{lastResult.beforeTokens} → {lastResult.afterTokens}）
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 容器组件：拉取当前会话的水位快照，并提供「压缩上下文」动作。
 */
export function ContextMeterBar() {
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const pushToast = useAppStore((s) => s.pushToast);
  const refreshCurrentView = useAppStore((s) => s.refreshCurrentView);

  const [snapshot, setSnapshot] = useState<ContextBudgetSnapshot | null>(null);
  const [lastResult, setLastResult] = useState<ContextCompactResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (sessionId: string) => {
    try {
      const body = await api.getSessionContext(sessionId);
      setSnapshot(body.snapshot);
    } catch {
      // 会话可能刚被删除：静默隐藏水位条，不打断主流程
      setSnapshot(null);
    }
  };

  useEffect(() => {
    if (!activeSessionId) {
      setSnapshot(null);
      return;
    }
    void load(activeSessionId);
  }, [activeSessionId]);

  const handleCompact = async () => {
    if (!activeSessionId) return;
    setBusy(true);
    try {
      const result = await api.compactSession(activeSessionId);
      setLastResult(result);
      await load(activeSessionId);
      await refreshCurrentView();
      if (!result.compacted) {
        pushToast('info', '当前没有可压缩的历史对话。');
      } else {
        pushToast('success', `上下文已压缩，节省 ${result.savedTokens} Token。`);
      }
    } catch (err) {
      pushToast('error', `压缩上下文失败：${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ContextMeterBarContent
      snapshot={snapshot}
      busy={busy}
      lastResult={lastResult}
      onCompact={() => void handleCompact()}
    />
  );
}
