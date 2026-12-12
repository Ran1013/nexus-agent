import { useState } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import type { DraftDetail } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { Badge, Button } from './ui';

const SCOPE_LABEL: Record<string, string> = {
  user: '用户档案',
  global: '全局记忆',
  project: '项目记忆',
};

/** 草稿卡：类型徽标 + 提炼理由 + 红绿行级 Diff + 编辑 / 采纳 / 丢弃。 */
export function DraftCard({ draft }: { draft: DraftDetail }) {
  const acceptDraft = useAppStore((s) => s.acceptDraft);
  const discardDraft = useAppStore((s) => s.discardDraft);
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState('');
  const [targetScope, setTargetScope] = useState<'user' | 'project'>(
    draft.kind === 'skill' ? draft.targetScope : 'user',
  );

  const initialContent =
    draft.kind === 'memory'
      ? draft.operation === 'replace'
        ? (draft.proposedContent ?? '')
        : draft.proposedBlock
      : draft.proposedMarkdown;

  // 追加型记忆草稿的编辑框只编辑「待追加的新片段」，
  // 服务端会把它与磁盘上的既有记忆拼接后落盘，绝不会覆盖清空历史记忆。
  const isAppendMemory = draft.kind === 'memory' && draft.operation === 'append';

  const startEdit = (): void => {
    setContent(initialContent);
    setEditing(true);
  };

  const badge =
    draft.kind === 'memory'
      ? `记忆 · ${SCOPE_LABEL[draft.scope] ?? draft.scope}`
      : `技能 · ${draft.isUpdate ? '改进' : '新建'} ${draft.skillName}`;

  return (
    <div
      className="mx-4 my-3 flex flex-col gap-2 rounded-xl border px-3 py-3"
      style={{ borderColor: 'var(--app-border-strong)', background: 'var(--app-panel-2)' }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={draft.kind === 'memory' ? 'accent' : 'success'}>{badge}</Badge>
        <span className="text-[11px] muted">草稿 {draft.id.slice(0, 8)}</span>
      </div>

      {draft.reason ? <div className="text-xs muted">提炼理由：{draft.reason}</div> : null}

      {/* V10：记忆冲突 / 重复告警条（逐条对比「已有记忆」与「新提议」） */}
      {draft.conflicts && draft.conflicts.length > 0 ? (
        <div
          className="flex flex-col gap-1.5 rounded-lg border px-2 py-2"
          style={{
            borderColor: draft.conflicts.some((c) => c.kind === 'contradiction')
              ? 'var(--app-danger)'
              : 'var(--app-warn)',
          }}
          role="alert"
        >
          <div
            className="text-[11px] font-medium"
            style={{
              color: draft.conflicts.some((c) => c.kind === 'contradiction')
                ? 'var(--app-danger)'
                : 'var(--app-warn)',
            }}
          >
            {draft.conflicts.some((c) => c.kind === 'contradiction')
              ? `⚠ 与既有记忆存在 ${draft.conflicts.length} 处冲突，采纳前请确认`
              : `⚠ 与既有记忆高度重复（${draft.conflicts.length} 处），采纳前请确认`}
          </div>
          {draft.conflicts.map((conflict, index) => (
            <div key={`${conflict.kind}-${index}`} className="flex flex-col gap-0.5 text-[11px]">
              <div style={{ color: 'var(--app-warn)' }}>
                {conflict.kind === 'contradiction' ? '矛盾' : '重复'}：{conflict.reason}
              </div>
              <div className="muted">
                已有记忆：<span style={{ color: 'var(--app-muted)' }}>{conflict.existingLine}</span>
              </div>
              <div className="muted">
                新提议：<span style={{ color: 'var(--app-accent)' }}>{conflict.proposedLine}</span>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {draft.targetPath ? (
        <div className="truncate font-mono text-[11px] muted">落盘位置：{draft.targetPath}</div>
      ) : null}

      {editing ? (
        <>
          {isAppendMemory ? (
            <div className="text-[11px] muted">
              本次只编辑「待追加的新片段」，保存后会追加到既有记忆末尾，不会覆盖已有内容。
            </div>
          ) : null}
          <textarea
            className="input h-40 w-full font-mono text-[12px]"
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
        </>
      ) : (
        <div className="scroll-thin max-h-72 overflow-y-auto rounded-lg border p-2 font-mono text-[12px] leading-5" style={{ borderColor: 'var(--app-border)' }}>
          {draft.diff.length === 0 ? (
            <div className="muted">（没有内容差异）</div>
          ) : (
            draft.diff.map((line, index) => (
              <div
                key={`${line.type}-${index}`}
                style={{
                  color:
                    line.type === 'add'
                      ? 'var(--app-success)'
                      : line.type === 'del'
                        ? 'var(--app-danger)'
                        : 'var(--app-muted)',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '} {line.text}
              </div>
            ))
          )}
        </div>
      )}

      {draft.kind === 'skill' ? (
        <div className="flex items-center gap-2 text-[11px]">
          <span className="muted">落盘位置：</span>
          <select
            className="select h-7 w-auto py-0 text-[11px]"
            value={targetScope}
            onChange={(event) => setTargetScope(event.target.value as 'user' | 'project')}
          >
            <option value="user">全局 ~/.nexus-agent/skills</option>
            <option value="project">当前项目 .nexus/skills</option>
          </select>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {editing ? (
          <>
            <Button
              variant="primary"
              onClick={() => {
                void acceptDraft(draft.id, {
                  content,
                  ...(draft.kind === 'skill' ? { targetScope } : {}),
                });
                setEditing(false);
              }}
            >
              <Check size={13} />
              保存并落盘
            </Button>
            <Button variant="ghost" onClick={() => setEditing(false)}>
              <X size={13} />
              取消编辑
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              onClick={() =>
                void acceptDraft(
                  draft.id,
                  draft.kind === 'skill' ? { targetScope } : {},
                )
              }
            >
              <Check size={13} />
              采纳落盘
            </Button>
            <Button variant="ghost" onClick={startEdit}>
              <Pencil size={13} />
              编辑草稿
            </Button>
          </>
        )}
        <Button variant="danger" onClick={() => void discardDraft(draft.id)}>
          <Trash2 size={13} />
          丢弃
        </Button>
      </div>
    </div>
  );
}
