import { useEffect } from 'react';
import { Loader2 } from 'lucide-react';
import { useAppStore } from './store/appStore';
import { BottomNav } from './components/BottomNav';
import { Sidebar } from './components/Sidebar';
import { Toasts } from './components/Toasts';
import { TokenGate } from './components/TokenGate';
import { TopBar } from './components/TopBar';
import { CapabilitiesView } from './views/CapabilitiesView';
import { ChatView } from './views/ChatView';
import { MemoryView } from './views/MemoryView';
import { CronView } from './views/CronView';
import { SettingsView } from './views/SettingsView';
import { OnboardingWizard } from './components/OnboardingWizard';

export function App() {
  const boot = useAppStore((s) => s.boot);
  const nav = useAppStore((s) => s.nav);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const providers = useAppStore((s) => s.providers);
  const onboardingVisible = useAppStore((s) => s.onboardingVisible);
  const completeOnboarding = useAppStore((s) => s.completeOnboarding);
  const closeOnboarding = useAppStore((s) => s.closeOnboarding);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (boot === 'booting') {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm muted">
        <Loader2 size={16} className="spin" />
        正在连接守护进程…
      </div>
    );
  }

  if (boot === 'need-token') {
    return (
      <div className="h-full">
        <TokenGate />
        <Toasts />
      </div>
    );
  }

  if (onboardingVisible) {
    return (
      <div className="h-full overflow-y-auto p-6" style={{ background: 'var(--app-bg)' }}>
        <div className="mx-auto max-w-2xl">
          <OnboardingWizard
            providers={providers}
            onComplete={completeOnboarding}
            onSkip={closeOnboarding}
          />
        </div>
        <Toasts />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ background: 'var(--app-bg)' }}>
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <main className="flex min-h-0 flex-1 flex-col">
          {nav === 'chat' ? <ChatView /> : null}
          {nav === 'memory' ? <MemoryView /> : null}
          {nav === 'cron' ? <CronView /> : null}
          {nav === 'capabilities' ? <CapabilitiesView /> : null}
          {nav === 'settings' ? <SettingsView /> : null}
        </main>
        <BottomNav />
      </div>
      <Toasts />
    </div>
  );
}
