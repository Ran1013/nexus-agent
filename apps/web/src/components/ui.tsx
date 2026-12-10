import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react';
import { cn } from '../lib/utils';

type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost';

export function Button({
  variant = 'default',
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      type="button"
      className={cn(
        'btn',
        variant === 'primary' && 'btn-primary',
        variant === 'danger' && 'btn-danger',
        variant === 'ghost' && 'btn-ghost',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('flex flex-col gap-1', className)}>
      <span className="text-[11px] font-medium uppercase tracking-wide muted">{label}</span>
      {children}
      {hint ? <span className="text-[11px] muted">{hint}</span> : null}
    </label>
  );
}

export function Panel({
  title,
  actions,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn('panel', className)}>
      {title || actions ? (
        <header className="flex items-center justify-between gap-3 border-b px-4 py-2.5" style={{ borderColor: 'var(--app-border)' }}>
          <div className="text-sm font-semibold">{title}</div>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      ) : null}
      <div className={cn('p-4', bodyClassName)}>{children}</div>
    </section>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center" style={{ borderColor: 'var(--app-border-strong)' }}>
      {icon ? <div className="muted">{icon}</div> : null}
      <div className="text-sm font-medium">{title}</div>
      {description ? <div className="max-w-md text-xs muted">{description}</div> : null}
      {action}
    </div>
  );
}

export function Badge({
  children,
  tone = 'default',
}: {
  children: ReactNode;
  tone?: 'default' | 'accent' | 'danger' | 'success' | 'warn';
}) {
  const tones: Record<string, CSSProperties> = {
    default: { borderColor: 'var(--app-border)', color: 'var(--app-muted)' },
    accent: { borderColor: 'var(--app-accent)', color: 'var(--app-accent)' },
    danger: { borderColor: 'var(--app-danger)', color: 'var(--app-danger)' },
    success: { borderColor: 'var(--app-success)', color: 'var(--app-success)' },
    warn: { borderColor: 'var(--app-warn)', color: 'var(--app-warn)' },
  };
  return (
    <span className="chip" style={tones[tone] ?? tones['default']}>
      {children}
    </span>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label ?? 'toggle'}
      onClick={() => onChange(!checked)}
      className="relative h-5 w-9 shrink-0 rounded-full border transition-colors"
      style={{
        borderColor: checked ? 'var(--app-accent)' : 'var(--app-border-strong)',
        background: checked ? 'var(--app-accent)' : 'var(--app-panel-2)',
      }}
    >
      <span
        className="absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-all"
        style={{ left: checked ? '1.15rem' : '0.15rem' }}
      />
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cn('spin inline-block h-3.5 w-3.5 rounded-full border-2', className)}
      style={{ borderColor: 'var(--app-border-strong)', borderTopColor: 'var(--app-accent)' }}
    />
  );
}
