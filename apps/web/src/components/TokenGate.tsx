import { useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { openExternalUrl } from '../lib/desktop';
import { Button } from './ui';

export function TokenGate() {
  const signIn = useAppStore((s) => s.signIn);
  const bootError = useAppStore((s) => s.bootError);
  const daemonVersion = useAppStore((s) => s.daemonVersion);
  const desktopMode = useAppStore((s) => s.desktopMode);
  const [value, setValue] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const token = value.trim();
    if (!token) {
      setError('请输入访问令牌');
      return;
    }
    setPending(true);
    setError(null);
    const ok = await signIn(token);
    setPending(false);
    if (!ok) setError('令牌无效或守护进程未启动');
  };

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="panel w-full max-w-lg p-6">
        <div className="mb-4 flex items-center gap-3">
          <span
            className="flex h-10 w-10 items-center justify-center rounded-xl"
            style={{ background: 'var(--app-accent-soft)', color: 'var(--app-accent)' }}
          >
            <KeyRound size={20} />
          </span>
          <div>
            <h1 className="text-base font-semibold">连接 Nexus Agent 守护进程</h1>
            <p className="text-xs muted">
              请输入守护进程启动时打印的访问令牌，或用带令牌的链接打开本页面。
            </p>
          </div>
        </div>

        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <input
            className="input font-mono"
            placeholder="粘贴访问令牌（daemon.json 中的 token 字段）"
            value={value}
            autoFocus
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? <Loader2 size={14} className="spin" /> : null}
            {pending ? '正在验证…' : '连接守护进程'}
          </Button>
        </form>

        {error ? (
          <p className="mt-3 text-xs" style={{ color: 'var(--app-danger)' }}>
            {error}
          </p>
        ) : null}
        {bootError && !error ? (
          <p className="mt-3 text-xs" style={{ color: 'var(--app-danger)' }}>
            {bootError}
          </p>
        ) : null}

        <div className="mt-5 space-y-1.5 rounded-lg p-3 text-xs muted" style={{ background: 'var(--app-panel-2)' }}>
          <p className="font-medium">令牌获取方式</p>
          {desktopMode ? (
            <p>桌面客户端会自动连接本机引擎；若出现此页，说明本地引擎尚未就绪，请稍候重试。</p>
          ) : (
            <p>1. 终端运行 <code>nexus daemon start</code>，日志中会打印令牌。</p>
          )}
          <p>
            2. 或直接打开{' '}
            <code>http://127.0.0.1:3721/#token=&lt;token&gt;</code> 完成握手。
          </p>
          <p>3. 守护进程运行于 127.0.0.1:3721{daemonVersion ? `（版本 ${daemonVersion}）` : ''}。</p>
          <button
            type="button"
            className="text-xs underline"
            style={{ color: 'var(--app-accent)' }}
            onClick={() => {
              openExternalUrl(window.location.origin);
            }}
          >
            在浏览器中打开本机引擎
          </button>
        </div>
      </div>
    </div>
  );
}
