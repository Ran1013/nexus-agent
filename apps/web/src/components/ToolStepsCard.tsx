import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Loader2,
  Wrench,
} from 'lucide-react';
import type { ToolStepView } from '@nexus/protocol';
import { formatDuration, stringifyValue, truncate } from '../lib/utils';

function StatusIcon({ status }: { status: ToolStepView['status'] }) {
  if (status === 'running') {
    return <Loader2 size={13} className="spin" style={{ color: 'var(--app-accent)' }} />;
  }
  if (status === 'error') {
    return <AlertTriangle size={13} style={{ color: 'var(--app-danger)' }} />;
  }
  return <CheckCircle2 size={13} style={{ color: 'var(--app-success)' }} />;
}

function SubagentBlock({ step }: { step: ToolStepView }) {
  const sub = step.subagent;
  if (!sub) return null;
  const tone =
    sub.status === 'completed'
      ? 'var(--app-success)'
      : sub.status === 'failed'
        ? 'var(--app-danger)'
        : sub.status === 'running'
          ? 'var(--app-accent)'
          : 'var(--app-muted)';
  return (
    <div
      className="mt-2 rounded-lg border p-2.5 text-[11px]"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <GitBranch size={12} style={{ color: tone }} />
        <span className="font-semibold">子 Agent · {sub.role}</span>
        <span className="chip" style={{ color: tone, borderColor: tone }}>
          {sub.status}
        </span>
        {sub.worktreePath ? (
          <span className="chip font-mono" title={sub.worktreePath}>
            worktree: {truncate(sub.worktreePath, 40)}
          </span>
        ) : null}
        {sub.diffStat ? <span className="chip">{sub.diffStat}</span> : null}
      </div>
      {sub.summary ? (
        <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{sub.summary}</p>
      ) : null}
    </div>
  );
}

function ToolRow({ step }: { step: ToolStepView }) {
  const [open, setOpen] = useState(false);
  const hasArgs = Object.keys(step.args).length > 0;
  const isSubagent = step.name === 'spawn_subagent';

  return (
    <div
      className="rounded-lg border px-2.5 py-2 text-[12px]"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
        <StatusIcon status={step.status} />
        <Wrench size={12} className="muted" />
        <span className="font-mono font-medium">{step.name}</span>
        {step.isError ? (
          <span className="chip" style={{ color: 'var(--app-danger)', borderColor: 'var(--app-danger)' }}>
            错误
          </span>
        ) : null}
        <span className="flex-1" />
        <span className="muted">{formatDuration(step.durationMs)}</span>
      </button>

      {open ? (
        <div className="mt-2 space-y-2">
          {hasArgs ? (
            <div>
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide muted">入参</div>
              <pre
                className="scroll-thin overflow-x-auto rounded-md p-2 text-[11px] leading-relaxed"
                style={{ background: 'var(--app-panel)', border: '1px solid var(--app-border)' }}
              >
                {stringifyValue(step.args)}
              </pre>
            </div>
          ) : null}
          {step.content ? (
            <div>
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide muted">返回摘要</div>
              <pre
                className="scroll-thin max-h-64 overflow-auto whitespace-pre-wrap rounded-md p-2 text-[11px] leading-relaxed"
                style={{
                  background: 'var(--app-panel)',
                  border: '1px solid var(--app-border)',
                  color: step.isError ? 'var(--app-danger)' : undefined,
                }}
              >
                {step.content}
              </pre>
            </div>
          ) : null}
          {step.spillPath ? (
            <div className="text-[11px] muted">
              溢出文件：<span className="font-mono">{step.spillPath}</span>
            </div>
          ) : null}
          {isSubagent ? <SubagentBlock step={step} /> : null}
          {step.subagent && !isSubagent ? <SubagentBlock step={step} /> : null}
        </div>
      ) : null}
    </div>
  );
}

export function ToolStepsCard({ steps }: { steps: ToolStepView[] }) {
  const [open, setOpen] = useState(false);
  if (steps.length === 0) return null;

  const errorCount = steps.filter((step) => step.status === 'error' || step.isError).length;
  const runningCount = steps.filter((step) => step.status === 'running').length;

  return (
    <div
      className="mt-2 rounded-lg border text-[12px]"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? <ChevronDown size={13} className="muted" /> : <ChevronRight size={13} className="muted" />}
        <Wrench size={12} className="muted" />
        <span className="font-medium">已执行 {steps.length} 步工具调用</span>
        {runningCount > 0 ? (
          <span className="chip" style={{ color: 'var(--app-accent)', borderColor: 'var(--app-accent)' }}>
            {runningCount} 进行中
          </span>
        ) : null}
        {errorCount > 0 ? (
          <span className="chip" style={{ color: 'var(--app-danger)', borderColor: 'var(--app-danger)' }}>
            {errorCount} 失败
          </span>
        ) : null}
      </button>

      {open ? (
        <div className="flex flex-col gap-1.5 border-t p-2" style={{ borderColor: 'var(--app-border)' }}>
          {steps.map((step) => (
            <ToolRow key={step.callId} step={step} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
