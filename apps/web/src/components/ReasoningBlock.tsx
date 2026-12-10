import { useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';

export function ReasoningBlock({ reasoning }: { reasoning: string }) {
  const [open, setOpen] = useState(false);
  if (!reasoning.trim()) return null;

  return (
    <div
      className="mt-2 rounded-lg border text-[12px]"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel-2)' }}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left muted"
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Brain size={12} />
        <span>思考过程</span>
      </button>
      {open ? (
        <div
          className="scroll-thin max-h-72 overflow-auto whitespace-pre-wrap border-t px-2.5 py-2 text-[12px] leading-relaxed muted"
          style={{ borderColor: 'var(--app-border)' }}
        >
          {reasoning}
        </div>
      ) : null}
    </div>
  );
}
