import { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { Markdown } from './Markdown';
import { Button } from './ui';

export function PlanCard() {
  const view = useAppStore((s) => s.view);
  const respondPlan = useAppStore((s) => s.respondPlan);
  const [feedback, setFeedback] = useState('');
  const [pending, setPending] = useState(false);

  const plan = view?.plan;
  if (!view || !plan || plan.phase !== 'reviewing') return null;

  const decide = async (decision: 'approve' | 'revise') => {
    setPending(true);
    await respondPlan(decision, decision === 'revise' ? feedback.trim() || undefined : undefined);
    setPending(false);
    if (decision === 'revise') setFeedback('');
  };

  return (
    <section className="panel mx-4 my-2" style={{ borderColor: 'var(--app-accent)' }}>
      <header
        className="flex items-center gap-2 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--app-border)' }}
      >
        <ClipboardCheck size={15} style={{ color: 'var(--app-accent)' }} />
        <h3 className="text-sm font-semibold">方案审阅{plan.title ? ` · ${plan.title}` : ''}</h3>
      </header>

      <div className="max-h-96 overflow-y-auto px-4 py-3">
        {plan.markdownPlan ? (
          <Markdown content={plan.markdownPlan} />
        ) : (
          <p className="text-xs muted">（规划尚未生成内容）</p>
        )}
      </div>

      <div className="flex flex-col gap-2 border-t px-4 py-3" style={{ borderColor: 'var(--app-border)' }}>
        <textarea
          className="textarea min-h-[60px]"
          placeholder="附上修改意见，让 Agent 继续规划…"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
        />
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={pending} onClick={() => void decide('approve')}>
            批准并开始执行
          </Button>
          <Button disabled={pending} onClick={() => void decide('revise')}>
            附上修改意见继续规划
          </Button>
        </div>
      </div>
    </section>
  );
}
