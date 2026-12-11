import { useCallback, useEffect, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  RotateCcw,
  Server,
  X,
} from 'lucide-react';
import type { CheckpointSummary } from '@nexus/protocol';
import { api, ApiError } from '../api';
import { useAppStore } from '../store/appStore';
import { cn } from '../lib/utils';
import { Button, EmptyState } from './ui';

interface DiffLine {
  type: 'context' | 'add' | 'del';
  text: string;
}

interface DiffEntry {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  binary?: boolean;
  diffLines: DiffLine[];
}

interface WorkspaceDiff {
  basis: 'git-head' | 'baseline-checkpoint' | 'empty';
  branch?: string | null;
  changes: DiffEntry[];
  totalAdditions: number;
  totalDeletions: number;
}

const STATUS_LABEL: Record<DiffEntry['status'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
};

const STATUS_COLOR: Record<DiffEntry['status'], string> = {
  added: 'var(--app-success)',
  modified: 'var(--app-warn)',
  deleted: 'var(--app-danger)',
};

/** 单文件红绿 Diff 视图。 */
function DiffView({ entry }: { entry: DiffEntry }) {
  if (entry.binary) {
    return (
      <div className="px-3 py-2 text-[11px] muted">二进制文件，已跳过逐行对比。</div>
    );
  }
  if (entry.diffLines.length === 0) {
    return <div className="px-3 py-2 text-[11px] muted">（无逐行差异）</div>;
  }
  return (
    <pre
      className="scroll-thin max-h-[420px] overflow-auto px-0 py-2 font-mono text-[11px] leading-[1.6]"
      style={{ background: 'var(--app-panel-2)' }}
    >
      {entry.diffLines.map((line, index) => {
        const color =
          line.type === 'add'
            ? 'var(--app-success)'
            : line.type === 'del'
              ? 'var(--app-danger)'
              : 'var(--app-muted)';
        const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
        return (
          <div key={index} style={{ color }}>
            <span style={{ opacity: 0.6 }}>{prefix} </span>
            {line.text}
          </div>
        );
      })}
    </pre>
  );
}

/** 可勾选的文件条目（只读视图不传 onToggle，此时不渲染复选框）。 */
export function ChangeRow({
  entry,
  selected,
  onToggle,
  expanded,
  onExpand,
}: {
  entry: DiffEntry;
  selected: boolean;
  onToggle?: () => void;
  expanded: boolean;
  onExpand: () => void;
}) {
  return (
    <div className="border-b" style={{ borderColor: 'var(--app-border)' }}>
      <div className="flex items-center gap-2 px-3 py-1.5">
        {onToggle ? (
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggle}
            className="h-3 w-3"
            aria-label={`选择 ${entry.path}`}
          />
        ) : null}
        <button
          type="button"
          onClick={onExpand}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span
            className="font-mono text-[11px] font-semibold"
            style={{ color: STATUS_COLOR[entry.status] }}
          >
            {STATUS_LABEL[entry.status]}
          </span>
          <span className="truncate font-mono text-[11px]">{entry.path}</span>
        </button>
        <span className="shrink-0 font-mono text-[11px]">
          <span style={{ color: 'var(--app-success)' }}>+{entry.additions}</span>{' '}
          <span style={{ color: 'var(--app-danger)' }}>-{entry.deletions}</span>
        </span>
      </div>
      {expanded ? <DiffView entry={entry} /> : null}
    </div>
  );
}

/**
 * 「变更与快照」侧边抽屉。
 *
 * - Tab 1「当前变更」：当前工作区未提交变更（Git HEAD / 会话基线快照）；
 * - Tab 2「检查点历史」：按轮次列出检查点，可预览回滚 Diff 并支持整轮 / 单文件回滚。
 */
export function WorkspaceChangesDrawer({ onClose }: { onClose: () => void }) {
  const view = useAppStore((s) => s.view);
  const pushToast = useAppStore((s) => s.pushToast);
  const refreshView = useAppStore((s) => s.refreshCurrentView);

  const [tab, setTab] = useState<'changes' | 'checkpoints'>('changes');
  const [diff, setDiff] = useState<WorkspaceDiff | null>(null);
  const [checkpoints, setCheckpoints] = useState<CheckpointSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<{
    checkpoint: CheckpointSummary;
    changes: DiffEntry[];
  } | null>(null);
  const [rolling, setRolling] = useState(false);

  const sessionId = view?.sessionId ?? null;
  const initialCheckpointId = useAppStore((s) => s.changesDrawerCheckpointId);

  const loadDiff = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    try {
      const result = await api.getWorkspaceDiff(sessionId);
      setDiff(result);
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [sessionId, pushToast]);

  const loadCheckpoints = useCallback(async () => {
    if (!sessionId) return;
    try {
      const result = await api.listCheckpoints(sessionId);
      setCheckpoints(result.checkpoints);
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    }
  }, [sessionId, pushToast]);

  useEffect(() => {
    void loadDiff();
    void loadCheckpoints();
  }, [loadDiff, loadCheckpoints]);

  // 从消息气泡「回滚到此轮前」进入时，直接定位到对应检查点的差异预览
  useEffect(() => {
    if (!initialCheckpointId) return;
    const checkpoint = checkpoints.find((c) => c.id === initialCheckpointId);
    if (!checkpoint) return;
    setTab('checkpoints');
    void openPreview(checkpoint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCheckpointId, checkpoints]);

  const toggleSelected = (path: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const openPreview = async (checkpoint: CheckpointSummary): Promise<void> => {
    if (!sessionId) return;
    setLoading(true);
    try {
      const result = await api.previewCheckpoint(sessionId, checkpoint.id);
      setPreview({ checkpoint: result.checkpoint, changes: result.changes });
      setSelected(new Set());
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const doRollback = async (checkpointId: string, paths?: string[]): Promise<void> => {
    if (!sessionId) return;
    setRolling(true);
    try {
      const result = await api.rollbackCheckpoint(sessionId, checkpointId, paths);
      pushToast(
        'success',
        `已回滚：还原 ${result.restoredPaths.length} 个文件，移除 ${result.deletedPaths.length} 个新建文件。`,
      );
      setPreview(null);
      setSelected(new Set());
      await loadDiff();
      await loadCheckpoints();
      await refreshView();
    } catch (err) {
      pushToast('error', err instanceof ApiError ? err.message : String(err));
    } finally {
      setRolling(false);
    }
  };

  return (
    <aside
      className="flex h-full w-full flex-col border-l"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
    >
      <header
        className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--app-border)' }}
      >
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Camera size={14} />
          变更与快照
          {checkpoints.length > 0 ? (
            <span className="chip" title="本会话检查点数">
              {checkpoints.length}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className="btn btn-ghost px-2" title="刷新" onClick={() => void loadDiff()}>
            {loading ? <Loader2 size={13} className="spin" /> : '刷新'}
          </button>
          <button type="button" className="btn btn-ghost px-2" title="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </header>

      <div
        className="flex shrink-0 gap-1 border-b px-3 py-2"
        style={{ borderColor: 'var(--app-border)' }}
      >
        <button
          type="button"
          className={cn('rounded-md px-2.5 py-1 text-[11px]')}
          style={
            tab === 'changes'
              ? { background: 'var(--app-panel-2)', fontWeight: 600 }
              : { color: 'var(--app-muted)' }
          }
          onClick={() => setTab('changes')}
        >
          当前变更
        </button>
        <button
          type="button"
          className={cn('rounded-md px-2.5 py-1 text-[11px]')}
          style={
            tab === 'checkpoints'
              ? { background: 'var(--app-panel-2)', fontWeight: 600 }
              : { color: 'var(--app-muted)' }
          }
          onClick={() => setTab('checkpoints')}
        >
          检查点历史
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {tab === 'changes' ? (
          diff === null ? (
            <div className="p-4 text-[11px] muted">加载中…</div>
          ) : diff.changes.length === 0 ? (
            <EmptyState
              icon={<Server size={20} />}
              title="暂无变更"
              description={
                diff.basis === 'git-head'
                  ? '当前工作区与 Git HEAD 一致。'
                  : '本会话尚未发生任何修改（或还没有基线快照）。'
              }
            />
          ) : (
            <>
              <div
                className="flex items-center justify-between px-3 py-2 text-[11px] muted"
                style={{ borderColor: 'var(--app-border)' }}
              >
                <span>
                  对比基准：
                  {diff.basis === 'git-head'
                    ? `Git HEAD${diff.branch ? `（${diff.branch}）` : ''}`
                    : '会话基线快照'}
                </span>
                <span className="font-mono">
                  <span style={{ color: 'var(--app-success)' }}>+{diff.totalAdditions}</span>{' '}
                  <span style={{ color: 'var(--app-danger)' }}>-{diff.totalDeletions}</span>
                </span>
              </div>
              {diff.changes.map((entry) => (
                <ChangeRow
                  key={entry.path}
                  entry={entry}
                  selected={false}
                  expanded={expanded === entry.path}
                  onExpand={() => setExpanded(expanded === entry.path ? null : entry.path)}
                />
              ))}
            </>
          )
        ) : checkpoints.length === 0 ? (
          <EmptyState
            icon={<History size={20} />}
            title="还没有检查点"
            description="每个轮次在首次修改文件前会自动拍一份零侵入快照（纯只读轮次不产生快照）。"
          />
        ) : (
          <div>
            {checkpoints.map((checkpoint) => (
              <div
                key={checkpoint.id}
                className="flex items-center gap-2 border-b px-3 py-2"
                style={{ borderColor: 'var(--app-border)' }}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-[11px]">
                    {checkpoint.id.slice(0, 8)}
                  </div>
                  <div className="text-[10px] muted">
                    {new Date(checkpoint.createdAt).toLocaleString()} · 触发={checkpoint.triggerTool} ·
                    文件数={checkpoint.fileCount}
                    {checkpoint.scope === 'pre-rollback' ? ' · 兜底快照' : ''}
                  </div>
                </div>
                <Button variant="ghost" className="px-2 py-1 text-[11px]" onClick={() => void openPreview(checkpoint)}>
                  查看差异
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {preview ? (
        <div
          className="shrink-0 border-t"
          style={{ borderColor: 'var(--app-border)', maxHeight: '60%' }}
        >
          <div
            className="flex items-center justify-between px-3 py-2 text-[11px]"
            style={{ borderColor: 'var(--app-border)' }}
          >
            <span className="font-medium">
              回滚预览 · {preview.checkpoint.id.slice(0, 8)}（{preview.changes.length} 个文件）
            </span>
            <button type="button" className="btn btn-ghost px-2" onClick={() => setPreview(null)}>
              <X size={12} />
            </button>
          </div>
          <div className="scroll-thin max-h-[38vh] overflow-y-auto">
            {preview.changes.length === 0 ? (
              <div className="px-3 py-2 text-[11px] muted">该检查点与当前工作区没有差异。</div>
            ) : (
              preview.changes.map((entry) => (
                <ChangeRow
                  key={entry.path}
                  entry={entry}
                  selected={selected.has(entry.path)}
                  onToggle={() => toggleSelected(entry.path)}
                  expanded={expanded === `preview-${entry.path}`}
                  onExpand={() =>
                    setExpanded(expanded === `preview-${entry.path}` ? null : `preview-${entry.path}`)
                  }
                />
              ))
            )}
          </div>
          <div
            className="flex items-center justify-end gap-2 border-t px-3 py-2"
            style={{ borderColor: 'var(--app-border)' }}
          >
            <span className="mr-auto text-[10px] muted">
              {selected.size > 0 ? `已选择 ${selected.size} 个文件` : '未选择文件时执行整轮还原'}
            </span>
            <Button
              variant="danger"
              className="px-2 py-1 text-[11px]"
              disabled={rolling}
              onClick={() =>
                void doRollback(
                  preview.checkpoint.id,
                  selected.size > 0 ? [...selected] : undefined,
                )
              }
            >
              {rolling ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
              {selected.size > 0 ? '回滚所选文件' : '确认整轮还原'}
            </Button>
          </div>
        </div>
      ) : null}

      {tab === 'changes' && diff && diff.changes.length > 0 ? (
        <div
          className="shrink-0 border-t px-3 py-2 text-[10px] muted"
          style={{ borderColor: 'var(--app-border)' }}
        >
          <Check size={11} className="mr-1 inline" />
          变更仅用于审查；回滚请切换到「检查点历史」。
        </div>
      ) : null}
    </aside>
  );
}
