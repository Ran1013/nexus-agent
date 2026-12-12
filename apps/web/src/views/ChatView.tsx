import { useEffect, useRef } from 'react';
import { MessageCircle, PlugZap } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { ApprovalCard } from '../components/ApprovalCard';
import { Composer } from '../components/Composer';
import { EnvironmentBar } from '../components/EnvironmentBar';
import { BudgetStatusBar } from '../components/BudgetStatusBar';
import { ContextMeterBar } from '../components/ContextMeterBar';
import { GoalBanner } from '../components/GoalBanner';
import { MessageItem } from '../components/MessageItem';
import { PlanCard } from '../components/PlanCard';
import { QuestionCard } from '../components/QuestionCard';
import { DraftCard } from '../components/DraftCard';
import { WorkspaceChangesDrawer } from '../components/WorkspaceChangesDrawer';
import { SubagentsDrawer } from '../components/SubagentsDrawer';
import { EmptyState } from '../components/ui';

export function ChatView() {
  const view = useAppStore((s) => s.view);
  const stream = useAppStore((s) => s.stream);
  const sseError = useAppStore((s) => s.sseError);
  const drafts = useAppStore((s) => s.drafts);
  const loadDrafts = useAppStore((s) => s.loadDrafts);
  const changesOpen = useAppStore((s) => s.changesDrawerOpen);
  const closeChanges = useAppStore((s) => s.closeChangesDrawer);
  const subagentsOpen = useAppStore((s) => s.subagentsDrawerOpen);
  const openChanges = useAppStore((s) => s.openChangesDrawer);
  const forkFromMessage = useAppStore((s) => s.forkFromMessage);

  /** 从消息气泡的「回滚到此轮前」入口打开抽屉并直接定位到该检查点的差异预览。 */
  const openChangesForCheckpoint = (checkpointId: string): void => {
    openChanges(checkpointId);
  };
  const bottomRef = useRef<HTMLDivElement>(null);

  const lastText = stream?.text ?? '';
  const lastReasoning = stream?.reasoning ?? '';
  const toolCount = stream?.tools.length ?? 0;

  // 当前会话关联的待审草稿（内联草稿卡）
  const inlineDrafts = drafts.filter(
    (draft) => draft.status === 'pending' && (!view || !draft.sessionId || draft.sessionId === view.sessionId),
  );

  useEffect(() => {
    void loadDrafts('pending');
  }, [loadDrafts, view?.sessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [view?.messages.length, lastText, lastReasoning, toolCount]);

  if (!view) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<MessageCircle size={22} />}
          title="还没有打开会话"
          description="在左侧新建一个普通对话，或绑定本地目录创建一个 Build 会话。"
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <EnvironmentBar />
      <BudgetStatusBar />
      <ContextMeterBar />
      <GoalBanner />

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {view.messages.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6">
            <EmptyState
              icon={<MessageCircle size={22} />}
              title="对话还是空的"
              description="在下方输入你的需求，或使用 / 唤起斜杠命令与技能。"
            />
          </div>
        ) : (
          <div className="flex flex-col divide-y" style={{ borderColor: 'var(--app-border)' }}>
            {view.messages.map((message) => (
              <MessageItem
                key={message.id}
                message={message}
                onRollback={openChangesForCheckpoint}
                onFork={forkFromMessage}
              />
            ))}
          </div>
        )}

        {stream && (stream.text || stream.reasoning || stream.tools.length > 0) ? (
          <MessageItem
            message={{
              id: 'streaming-assistant',
              role: 'assistant',
              content: stream.text,
              reasoning: stream.reasoning,
              toolSteps: stream.tools,
              attachments: [],
              timestamp: new Date().toISOString(),
            }}
          />
        ) : null}

        <ApprovalCard />
        <PlanCard />
        <QuestionCard />

        {inlineDrafts.map((draft) => (
          <DraftCard key={draft.id} draft={draft} />
        ))}

        {sseError ? (
          <div
            className="mx-4 my-2 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
            style={{ borderColor: 'var(--app-warn)', color: 'var(--app-warn)' }}
          >
            <PlugZap size={13} />
            {sseError}
          </div>
        ) : null}

        <div ref={bottomRef} />
      </div>

      <Composer />
      </div>
      {changesOpen ? (
        <div className="w-[26rem] shrink-0" style={{ maxWidth: '42vw' }}>
          <WorkspaceChangesDrawer onClose={closeChanges} />
        </div>
      ) : null}
      {subagentsOpen ? (
        <div className="w-[24rem] shrink-0" style={{ maxWidth: '38vw' }}>
          <SubagentsDrawer />
        </div>
      ) : null}
    </div>
  );
}
