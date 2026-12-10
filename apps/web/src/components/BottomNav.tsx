import { Boxes, MessageSquare, Settings, Timer } from 'lucide-react';
import { useAppStore, type NavKey } from '../store/appStore';
import { cn } from '../lib/utils';

const ITEMS: Array<{ key: NavKey; label: string; icon: typeof MessageSquare }> = [
  { key: 'chat', label: '对话', icon: MessageSquare },
  { key: 'cron', label: '定时任务', icon: Timer },
  { key: 'capabilities', label: '能力中心', icon: Boxes },
  { key: 'settings', label: '全局设置', icon: Settings },
];

export function BottomNav() {
  const nav = useAppStore((s) => s.nav);
  const navigate = useAppStore((s) => s.navigate);

  return (
    <nav
      className="flex shrink-0 items-center gap-1 border-t px-2 py-1.5"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
      aria-label="主导航"
    >
      {ITEMS.map((item) => {
        const Icon = item.icon;
        const active = nav === item.key;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => navigate(item.key)}
            className={cn(
              'flex flex-1 flex-col items-center gap-0.5 rounded-lg px-2 py-1.5 text-[11px] transition-colors',
              active ? 'font-semibold' : 'muted',
            )}
            style={
              active
                ? { background: 'var(--app-accent-soft)', color: 'var(--app-accent)' }
                : undefined
            }
          >
            <Icon size={16} />
            {item.label}
          </button>
        );
      })}
    </nav>
  );
}
