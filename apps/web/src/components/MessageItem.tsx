import type { MessageView } from '@nexus/protocol';
import { Bot, Clock, User } from 'lucide-react';
import { formatClock } from '../lib/utils';
import { Markdown } from './Markdown';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolStepsCard } from './ToolStepsCard';

const ROLE_META: Record<MessageView['role'], { label: string; icon: typeof User }> = {
  user: { label: '你', icon: User },
  assistant: { label: '助手', icon: Bot },
  system: { label: '系统', icon: Clock },
};

export function MessageItem({ message }: { message: MessageView }) {
  const meta = ROLE_META[message.role];
  const Icon = meta.icon;
  const isUser = message.role === 'user';

  return (
    <article className="flex gap-3 px-4 py-3">
      <span
        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[11px]"
        style={{
          background: isUser ? 'var(--app-accent-soft)' : 'var(--app-panel-2)',
          color: isUser ? 'var(--app-accent)' : 'var(--app-muted)',
        }}
      >
        <Icon size={14} />
      </span>

      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2 text-[11px] muted">
          <span className="font-medium">{meta.label}</span>
          <span>{formatClock(message.timestamp)}</span>
          {message.source && message.source !== 'user' ? (
            <span className="chip">{message.source}</span>
          ) : null}
        </div>

        <div
          className="rounded-xl px-3 py-2"
          style={{
            background: isUser ? 'var(--app-accent-soft)' : 'var(--app-panel)',
            border: '1px solid var(--app-border)',
          }}
        >
          {message.content ? (
            <Markdown content={message.content} />
          ) : (
            <p className="text-xs muted">（无文本输出）</p>
          )}
          <ReasoningBlock reasoning={message.reasoning ?? ''} />
          <ToolStepsCard steps={message.toolSteps} />
        </div>
      </div>
    </article>
  );
}
