import type { AttachmentRef, MessageView } from '@nexus/protocol';
import { Bot, Camera, Clock, GitBranch, Mic, Send, User, Volume2, VolumeX } from 'lucide-react';
import { useState } from 'react';
import { formatClock } from '../lib/utils';
import { Markdown } from './Markdown';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolStepsCard } from './ToolStepsCard';
import { AttachmentImage, ImagePreview } from './AttachmentImage';
import { DocumentChip } from './DocumentChip';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';
import { speakText, stopSpeaking } from '../lib/voice';

const ROLE_META: Record<MessageView['role'], { label: string; icon: typeof User }> = {
  user: { label: '你', icon: User },
  assistant: { label: '助手', icon: Bot },
  system: { label: '系统', icon: Clock },
};

export function MessageItem({
  message,
  onRollback,
  onFork,
}: {
  message: MessageView;
  onRollback?: (checkpointId: string) => void;
  /** V7：从这条消息分叉出分支会话。 */
  onFork?: (eventSeq: number) => void;
}) {
  const meta = ROLE_META[message.role];
  const Icon = meta.icon;
  const isUser = message.role === 'user';
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const [docPreview, setDocPreview] = useState<AttachmentRef | null>(null);
  /** V8：朗读状态（助手消息）。 */
  const [speaking, setSpeaking] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const attachments = message.attachments ?? [];
  // 历史 V3 附件没有 kind 字段，一律按图片处理（100% 兼容）
  const imageAttachments = attachments.filter((a) => (a.kind ?? 'image') !== 'document');
  const documentAttachments = attachments.filter((a) => a.kind === 'document');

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
          {message.inputMode === 'voice' ? (
            <span
              className="chip inline-flex items-center gap-1"
              style={{ color: 'var(--app-accent)' }}
              title="这条消息由语音转写写入"
            >
              <Mic size={9} />
              语音
            </span>
          ) : null}
          {message.origin?.channel === 'feishu' ? (
            <span
              className="chip inline-flex items-center gap-1"
              style={{ color: 'var(--app-accent)' }}
              title="来自飞书"
            >
              <Send size={9} />
              飞书
            </span>
          ) : null}
          {onFork && message.eventSeq !== undefined ? (
            <button
              type="button"
              className="chip inline-flex items-center gap-1"
              style={{ color: 'var(--app-accent)' }}
              title="从这条消息分叉出新的分支会话"
              onClick={() => onFork(message.eventSeq as number)}
            >
              <GitBranch size={9} />
              从此分支
            </button>
          ) : null}
          {!isUser && message.content ? (
            <button
              type="button"
              className="chip inline-flex items-center gap-1"
              style={{ color: 'var(--app-accent)' }}
              title={speaking ? '停止朗读' : '朗读这条回复'}
              onClick={() => {
                if (speaking) {
                  stopSpeaking();
                  setSpeaking(false);
                  return;
                }
                setSpeaking(true);
                setVoiceError(null);
                void speakText(message.content)
                  .catch((err: Error) => setVoiceError(err.message))
                  .finally(() => setSpeaking(false));
              }}
            >
              {speaking ? <VolumeX size={9} /> : <Volume2 size={9} />}
              {speaking ? '停止' : '朗读'}
            </button>
          ) : null}
          {message.checkpointId && onRollback ? (
            <button
              type="button"
              className="chip inline-flex items-center gap-1"
              style={{ color: 'var(--app-warn)' }}
              title="查看本轮修改前的差异并回滚"
              onClick={() => onRollback(message.checkpointId as string)}
            >
              <Camera size={9} />
              回滚到此轮前
            </button>
          ) : null}
        </div>

        <div
          className="rounded-xl px-3 py-2"
          style={{
            background: isUser ? 'var(--app-accent-soft)' : 'var(--app-panel)',
            border: '1px solid var(--app-border)',
          }}
        >
          {attachments.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {imageAttachments.map((attachment) => (
                <AttachmentImage
                  key={attachment.id}
                  id={attachment.id}
                  name={attachment.name}
                  onPreview={(url, name) => setPreview({ url, name })}
                />
              ))}
              {documentAttachments.map((attachment) => (
                <DocumentChip
                  key={attachment.id}
                  attachment={attachment}
                  onPreview={(doc) => setDocPreview(doc)}
                />
              ))}
            </div>
          ) : null}
          {message.content ? (
            <Markdown content={message.content} />
          ) : attachments.length === 0 ? (
            <p className="text-xs muted">（无文本输出）</p>
          ) : null}
          {voiceError ? (
            <p className="mt-1 text-[11px]" style={{ color: 'var(--app-danger)' }}>
              {voiceError}
            </p>
          ) : null}
          <ReasoningBlock reasoning={message.reasoning ?? ''} />
          <ToolStepsCard steps={message.toolSteps} />
        </div>
      </div>

      {preview ? (
        <ImagePreview
          url={preview.url}
          name={preview.name}
          onClose={() => setPreview(null)}
        />
      ) : null}
      {docPreview ? (
        <AttachmentPreviewModal
          attachment={docPreview}
          onClose={() => setDocPreview(null)}
        />
      ) : null}
    </article>
  );
}
