import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Eraser, Users, XCircle } from 'lucide-react';
import type { SubagentRecord } from '@nexus/protocol';
import { api } from '../api';
import { useAppStore } from '../store/appStore';
import { Badge, Button, EmptyState } from './ui';

/**
 * V9：「子任务协作看板」抽屉。
 *
 * 抽屉内容与容器分离，内容组件可被纯 SSR 测试直接渲染。
 */

/** 子任务状态 → 中文标签与色调。 */
const STATUS_LABEL: Record<SubagentRecord['status'], string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STATUS_TONE: Record<SubagentRecord['status'], 'default' | 'accent' | 'success' | 'warn' | 'danger'> = {
  running: 'accent',
  completed: 'success',
  failed: 'danger',
  cancelled: 'default',
};

/** 看板事件条目。 */
export interface SubagentEventView {
  type: string;
  step: number;
  toolName: string | null;
  message: string;
  status: string;
  timestamp: string;
}

export interface SubagentsDrawerContentProps {
  records: SubagentRecord[];
  events: Record<string, SubagentEventView[]>;
  expandedId: string | null;
  busy: boolean;
  message: string | null;
  onToggleExpand: (subSessionId: string) => void;
  onCancel: (subSessionId: string) => void;
  onCleanupWorktree: (subSessionId: string) => void;
}

function durationLabel(record: SubagentRecord): string {
  const started = Date.parse(record.createdAt);
  const ended = record.finishedAt ? Date.parse(record.finishedAt) : Date.now();
  if (!Number.isFinite(started)) return '—';
  const seconds = Math.max(0, Math.round((ended - started) / 1000));
  return `${seconds}s`;
}

export function SubagentsDrawerContent({
  records,
  events,
  expandedId,
  busy,
  message,
  onToggleExpand,
  onCancel,
  onCleanupWorktree,
}: SubagentsDrawerContentProps) {
  if (records.length === 0) {
    return (
      <EmptyState
        icon={<Users size={18} />}
        title="还没有子任务"
        description="让主 Agent 用 spawn_subagent（background=true）派发后台子任务后，这里会实时显示进度。"
      />
    );
  }
  return (
    <div className="flex flex-col">
      {records.map((record) => {
        const expanded = expandedId === record.subSessionId;
        const detail = events[record.subSessionId] ?? [];
        return (
          <div key={record.subSessionId} className="border-b" style={{ borderColor: 'var(--app-border)' }}>
            <div className="flex items-center gap-2 px-3 py-2">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                onClick={() => onToggleExpand(record.subSessionId)}
                aria-expanded={expanded}
              >
                {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span className="truncate text-xs font-medium">{record.role}</span>
                <Badge tone={STATUS_TONE[record.status]}>{STATUS_LABEL[record.status]}</Badge>
                {record.background ? <Badge>后台</Badge> : null}
                <span className="text-[11px] muted">{record.mode}</span>
                <span className="text-[11px] muted">耗时 {durationLabel(record)}</span>
              </button>
              {record.status === 'running' ? (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => onCancel(record.subSessionId)}
                  title="取消该子任务"
                >
                  <XCircle size={12} />
                  取消
                </Button>
              ) : null}
              {record.worktreePath ? (
                <Button
                  disabled={busy}
                  onClick={() => onCleanupWorktree(record.subSessionId)}
                  title="安全清理 worktree"
                >
                  <Eraser size={12} />
                  清理 Worktree
                </Button>
              ) : null}
            </div>
            <div className="px-3 pb-1 text-[11px] muted">
              最新步骤：{record.latestStep || '（无）'}
              {record.diffStat ? ` · 变更统计 ${record.diffStat.split('\n').length} 行` : ''}
            </div>
            {expanded ? (
              <div className="px-3 pb-2">
                {detail.length === 0 ? (
                  <div className="text-[11px] muted">（暂无事件日志）</div>
                ) : (
                  detail.map((event, index) => (
                    <div
                      key={`${event.timestamp}-${index}`}
                      className="border-l pl-2 text-[11px] leading-[1.6]"
                      style={{ borderColor: 'var(--app-border)' }}
                    >
                      <span className="muted">[{event.step}] </span>
                      {event.message}
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>
        );
      })}
      {message ? <div className="px-3 py-2 text-[11px] muted">{message}</div> : null}
    </div>
  );
}

/** 「子任务协作看板」抽屉容器。 */
export function SubagentsDrawer() {
  const sessionId = useAppStore((s) => s.activeSessionId);
  const records = useAppStore((s) => s.subagents);
  const events = useAppStore((s) => s.subagentEvents);
  const expandedId = useAppStore((s) => s.expandedSubagentId);
  const loadSubagents = useAppStore((s) => s.loadSubagents);
  const openSubagentEvents = useAppStore((s) => s.openSubagentEvents);
  const closeSubagentEvents = useAppStore((s) => s.closeSubagentEvents);
  const cancelSubagent = useAppStore((s) => s.cancelSubagent);
  const cleanupWorktree = useAppStore((s) => s.cleanupSubagentWorktree);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    void loadSubagents();
    const timer = setInterval(() => {
      void loadSubagents();
    }, 3000);
    return () => clearInterval(timer);
  }, [sessionId, loadSubagents]);

  const handleToggle = useCallback(
    (subSessionId: string) => {
      if (expandedId === subSessionId) {
        closeSubagentEvents();
        return;
      }
      void openSubagentEvents(subSessionId);
    },
    [expandedId, openSubagentEvents, closeSubagentEvents],
  );

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex items-center justify-between px-3 py-2 text-sm font-medium"
        style={{ borderBottom: '1px solid var(--app-border)' }}
      >
        <span className="inline-flex items-center gap-1.5">
          <Users size={14} />
          子任务看板
        </span>
        <span className="text-[11px] muted">{records.length} 个子任务</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <SubagentsDrawerContent
          records={records}
          events={events}
          expandedId={expandedId}
          busy={busy}
          message={message}
          onToggleExpand={handleToggle}
          onCancel={(id) => {
            setBusy(true);
            void cancelSubagent(id)
              .then((ok) => setMessage(ok ? '子任务已取消' : '未找到运行中的子任务'))
              .catch((err: Error) => setMessage(`取消失败：${err.message}`))
              .finally(() => setBusy(false));
          }}
          onCleanupWorktree={(id) => {
            setBusy(true);
            void cleanupWorktree(id)
              .then((result) => setMessage(result.message))
              .catch((err: Error) => setMessage(`清理失败：${err.message}`))
              .finally(() => setBusy(false));
          }}
        />
      </div>
    </div>
  );
}

/** 供外部复用：拉取子任务事件（工具栏展开时使用）。 */
export async function fetchSubagentEvents(
  sessionId: string,
  subSessionId: string,
): Promise<SubagentEventView[]> {
  const response = await api.subagentEvents(sessionId, subSessionId);
  return response.events;
}
