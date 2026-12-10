import { Pause, Play, Target, Trash2 } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { Button } from './ui';

export function GoalBanner() {
  const view = useAppStore((s) => s.view);
  const submit = useAppStore((s) => s.submit);

  if (!view || view.goal.phase !== 'active') return null;

  const { goal, roundsStarted, maxRounds, activation } = view.goal;

  return (
    <div
      className="flex flex-wrap items-center gap-2 border-b px-4 py-2"
      style={{
        borderColor: 'var(--app-accent)',
        background: 'var(--app-accent-soft)',
        color: 'var(--app-accent)',
      }}
      role="status"
    >
      <Target size={14} />
      <span className="text-xs font-semibold">
        轮次 {roundsStarted}/{maxRounds} · 运行中
      </span>
      {goal ? <span className="text-xs opacity-80">目标：{goal}</span> : null}
      {activation === 'disarmed' ? (
        <span className="chip" style={{ color: 'var(--app-warn)', borderColor: 'var(--app-warn)' }}>
          已解除武装，需 /goal resume
        </span>
      ) : null}
      <div className="flex-1" />
      <Button className="px-2 py-1 text-[11px]" onClick={() => void submit('/goal pause')}>
        <Pause size={12} />
        暂停
      </Button>
      <Button className="px-2 py-1 text-[11px]" onClick={() => void submit('/goal resume')}>
        <Play size={12} />
        恢复
      </Button>
      <Button
        variant="danger"
        className="px-2 py-1 text-[11px]"
        onClick={() => void submit('/goal clear')}
      >
        <Trash2 size={12} />
        清除
      </Button>
    </div>
  );
}
