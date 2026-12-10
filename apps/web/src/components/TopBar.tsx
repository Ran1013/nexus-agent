import { useEffect, useState } from 'react';
import { LogOut, Moon, Sun } from 'lucide-react';
import { useAppStore } from '../store/appStore';

const THEME_KEY = 'nexus.theme';

function initialTheme(): 'light' | 'dark' {
  try {
    const stored = sessionStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    /* ignore */
  }
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

export function TopBar() {
  const daemonVersion = useAppStore((s) => s.daemonVersion);
  const signOut = useAppStore((s) => s.signOut);
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      sessionStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  return (
    <header
      className="flex shrink-0 items-center gap-3 border-b px-4 py-2"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
    >
      <div className="flex items-center gap-2">
        <span
          className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] font-bold text-white"
          style={{ background: 'var(--app-accent)' }}
        >
          N
        </span>
        <span className="text-sm font-semibold">Nexus Agent</span>
      </div>
      {daemonVersion ? (
        <span className="chip" title="守护进程版本">
          daemon v{daemonVersion}
        </span>
      ) : null}
      <div className="flex-1" />
      <button
        type="button"
        className="btn btn-ghost px-2"
        title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
        onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
      >
        {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
      </button>
      <button
        type="button"
        className="btn btn-ghost px-2"
        title="退出并清除令牌"
        onClick={() => signOut()}
      >
        <LogOut size={14} />
      </button>
    </header>
  );
}
