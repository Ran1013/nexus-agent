import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { useAppStore } from '../store/appStore';

export function Toasts() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
      {toasts.map((toast) => {
        const tone =
          toast.kind === 'error'
            ? { color: 'var(--app-danger)', bg: 'var(--app-danger-soft)' }
            : toast.kind === 'success'
              ? { color: 'var(--app-success)', bg: 'var(--app-panel-2)' }
              : { color: 'var(--app-accent)', bg: 'var(--app-panel-2)' };
        const Icon =
          toast.kind === 'error' ? AlertCircle : toast.kind === 'success' ? CheckCircle2 : Info;
        return (
          <div
            key={toast.id}
            className="panel pointer-events-auto flex items-start gap-2 p-2.5 text-xs shadow-lg"
            style={{ borderColor: tone.color, background: tone.bg }}
            role="status"
          >
            <Icon size={14} style={{ color: tone.color }} className="mt-0.5 shrink-0" />
            <div className="flex-1 leading-relaxed">{toast.text}</div>
            <button type="button" onClick={() => dismiss(toast.id)} className="muted shrink-0">
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
