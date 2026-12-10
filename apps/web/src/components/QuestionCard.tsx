import { useState } from 'react';
import { HelpCircle } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { Button } from './ui';

export function QuestionCard() {
  const view = useAppStore((s) => s.view);
  const respondQuestion = useAppStore((s) => s.respondQuestion);
  const question = view?.pendingQuestion;
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);

  if (!question) return null;

  const options = question.options ?? [];
  const multiple = question.multiple;

  const toggle = (value: string) => {
    setSelected((prev) =>
      multiple ? (prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value]) : [value],
    );
  };

  const submit = async () => {
    const answer = multiple ? selected : (selected[0] ?? text.trim());
    if (!answer || (Array.isArray(answer) && answer.length === 0)) return;
    setPending(true);
    await respondQuestion(answer);
    setPending(false);
    setSelected([]);
    setText('');
  };

  return (
    <section className="panel mx-4 my-2" style={{ borderColor: 'var(--app-warn)' }}>
      <header
        className="flex items-center gap-2 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--app-border)' }}
      >
        <HelpCircle size={15} style={{ color: 'var(--app-warn)' }} />
        <h3 className="text-sm font-semibold">Agent 需要你的回答</h3>
        {multiple ? <span className="chip">可多选</span> : null}
      </header>

      <div className="px-4 py-3">
        <p className="text-sm leading-relaxed">{question.prompt}</p>

        {options.length > 0 ? (
          <div className="mt-3 flex flex-col gap-1.5">
            {options.map((option) => {
              const active = selected.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => toggle(option.value)}
                  className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[13px] transition-colors"
                  style={{
                    borderColor: active ? 'var(--app-accent)' : 'var(--app-border-strong)',
                    background: active ? 'var(--app-accent-soft)' : 'var(--app-panel)',
                    color: active ? 'var(--app-accent)' : 'var(--app-text)',
                  }}
                >
                  <span
                    className="flex h-3.5 w-3.5 shrink-0 items-center justify-center border"
                    style={{
                      borderRadius: multiple ? '0.25rem' : '999px',
                      borderColor: active ? 'var(--app-accent)' : 'var(--app-border-strong)',
                      background: active ? 'var(--app-accent)' : 'transparent',
                    }}
                  >
                    {active ? (
                      <span className="h-1.5 w-1.5 rounded-full bg-white" />
                    ) : null}
                  </span>
                  {option.label}
                </button>
              );
            })}
          </div>
        ) : null}

        <textarea
          className="textarea mt-3 min-h-[64px]"
          placeholder={multiple ? '补充说明（可选）' : '或直接输入你的回答…'}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />

        <div className="mt-2 flex justify-end">
          <Button variant="primary" disabled={pending} onClick={() => void submit()}>
            提交回答
          </Button>
        </div>
      </div>
    </section>
  );
}
