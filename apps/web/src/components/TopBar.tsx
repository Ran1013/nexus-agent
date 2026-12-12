import { useEffect, useState } from 'react';
import { Download, GitBranch, LogOut, Moon, Sun, Users } from 'lucide-react';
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
  const view = useAppStore((s) => s.view);
  const exportCurrentSession = useAppStore((s) => s.exportCurrentSession);
  const subagents = useAppStore((s) => s.subagents);
  const openSubagentsDrawer = useAppStore((s) => s.openSubagentsDrawer);
  const runningSubagents = subagents.filter((item) => item.status === 'running').length;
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
      {view?.forkedFromSessionId ? (
        <span
          className="chip inline-flex items-center gap-1"
          style={{ color: 'var(--app-accent)' }}
          title={`分支自 ${view.forkedFromSessionId}`}
        >
          <GitBranch size={9} />
          分支
        </span>
      ) : null}
      <div className="flex-1" />
      <button
        type="button"
        className="btn btn-ghost inline-flex items-center gap-1 px-2"
        title="打开子任务协作看板"
        onClick={() => openSubagentsDrawer()}
      >
        <Users size={14} />
        {subagents.length > 0 ? (
          <span
            className={runningSubagents > 0 ? 'animate-pulse' : undefined}
            style={{ color: runningSubagents > 0 ? 'var(--app-accent)' : 'var(--app-muted)' }}
          >
            {runningSubagents > 0 ? `${runningSubagents} 运行中` : `${subagents.length}`}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="btn btn-ghost px-2"
        title="导出当前会话为脱敏 Markdown"
        onClick={() => void exportCurrentSession()}
      >
        <Download size={14} />
      </button>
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
