import { useEffect, useMemo, useState } from 'react';
import { FolderPlus, MessageSquarePlus, Search, Server, Trash2, X } from 'lucide-react';
import type { SessionSummary } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { cn, groupSessions } from '../lib/utils';
import { Button } from './ui';

function StatusDot({ session }: { session: SessionSummary }) {
  if (session.status === 'running') {
    return (
      <span
        className="dot-running inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ background: 'var(--app-accent)' }}
        title="运行中"
      />
    );
  }
  if (session.status === 'error') {
    return (
      <span
        className="inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ background: 'var(--app-danger)' }}
        title="出错"
      />
    );
  }
  if (
    session.status === 'waiting-approval' ||
    session.status === 'waiting-question' ||
    session.status === 'waiting-plan'
  ) {
    return (
      <span
        className="inline-block h-2 w-2 shrink-0 rounded-full"
        style={{ background: 'var(--app-warn)' }}
        title="等待你的响应"
      />
    );
  }
  return null;
}

function SessionRow({ session }: { session: SessionSummary }) {
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const openSession = useAppStore((s) => s.openSession);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const [confirming, setConfirming] = useState(false);

  const active = session.sessionId === activeSessionId;

  return (
    <div
      className={cn(
        'group flex items-center gap-2 rounded-lg px-2 py-1.5 cursor-pointer transition-colors',
        active ? 'bg-[var(--app-accent-soft)]' : 'hover:bg-[var(--app-panel-2)]',
      )}
      onClick={() => {
        if (confirming) return;
        void openSession(session.sessionId);
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter') void openSession(session.sessionId);
      }}
    >
      <StatusDot session={session} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium">
          {session.environment?.kind === 'ssh' ? (
            <span className="mr-1" style={{ color: 'var(--app-accent)' }} title="远程 SSH 会话">
              [SSH]
            </span>
          ) : null}
          {session.forkedFromSessionId ? (
            <span className="mr-1" style={{ color: 'var(--app-accent)' }} title="分支会话">
              [分支]
            </span>
          ) : null}
          {session.title || '未命名会话'}
        </div>
        <div className="truncate text-[11px] muted">
          {session.mode === 'build' ? 'Build' : 'Chat'} · {session.messageCount} 条消息
          {session.workspacePath ? ` · ${session.workspacePath}` : ''}
        </div>
      </div>

      {session.hasPendingApproval ? (
        <span
          className="flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white"
          style={{ background: 'var(--app-danger)' }}
          title="有待处理的审批"
        >
          !
        </span>
      ) : null}

      {confirming ? (
        <span className="flex items-center gap-1">
          <Button
            variant="danger"
            className="px-1.5 py-0 text-[11px]"
            onClick={(event) => {
              event.stopPropagation();
              void deleteSession(session.sessionId);
            }}
          >
            确认
          </Button>
          <Button
            variant="ghost"
            className="px-1 py-0 text-[11px]"
            onClick={(event) => {
              event.stopPropagation();
              setConfirming(false);
            }}
          >
            取消
          </Button>
        </span>
      ) : (
        <button
          type="button"
          className="rounded p-1 muted opacity-0 transition-opacity group-hover:opacity-100"
          style={{ color: 'var(--app-muted)' }}
          title="删除会话"
          onClick={(event) => {
            event.stopPropagation();
            setConfirming(true);
          }}
        >
          <Trash2 size={13} />
        </button>
      )}
    </div>
  );
}

export function Sidebar() {
  const sessions = useAppStore((s) => s.sessions);
  const createSession = useAppStore((s) => s.createSession);
  const busy = useAppStore((s) => s.busy);
  const searchHits = useAppStore((s) => s.searchHits);
  const searchSessions = useAppStore((s) => s.searchSessions);
  const openSession = useAppStore((s) => s.openSession);
  const [query, setQuery] = useState('');
  const sshProfiles = useAppStore((s) => s.sshProfiles);
  const loadSshProfiles = useAppStore((s) => s.loadSshProfiles);
  const [showBuild, setShowBuild] = useState(false);
  const [workspacePath, setWorkspacePath] = useState('');
  const [showSsh, setShowSsh] = useState(false);
  const [sshProfileId, setSshProfileId] = useState('');
  const [sshWorkspacePath, setSshWorkspacePath] = useState('');

  // 搜索防抖 250ms：本地过滤标题的同时，向后端请求对话正文检索
  useEffect(() => {
    const keyword = query.trim();
    if (!keyword) {
      void searchSessions('');
      return;
    }
    const timer = window.setTimeout(() => void searchSessions(keyword), 250);
    return () => window.clearTimeout(timer);
  }, [query, searchSessions]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return sessions;
    return sessions.filter(
      (session) =>
        session.title.toLowerCase().includes(keyword) ||
        session.workspacePath.toLowerCase().includes(keyword),
    );
  }, [sessions, query]);

  const groups = useMemo(() => groupSessions(filtered), [filtered]);

  // SSH 主机档案列表（侧边栏新建远程会话时需要）
  useEffect(() => {
    void loadSshProfiles();
  }, [loadSshProfiles]);

  const selectedSshProfile = sshProfiles.find((profile) => profile.id === sshProfileId);

  return (
    <aside
      className="flex h-full w-64 shrink-0 flex-col border-r"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
    >
      <div className="flex flex-col gap-2 border-b p-3" style={{ borderColor: 'var(--app-border)' }}>
        <Button
          variant="primary"
          className="w-full"
          disabled={busy}
          onClick={() => void createSession('chat')}
        >
          <MessageSquarePlus size={14} />
          新建普通对话（Chat）
        </Button>
        <Button className="w-full" disabled={busy} onClick={() => setShowBuild((prev) => !prev)}>
          <FolderPlus size={14} />
          绑定本地目录（Build）
          {showBuild ? <X size={12} className="ml-auto" /> : null}
        </Button>
        {showBuild ? (
          <div className="flex flex-col gap-2 rounded-lg p-2" style={{ background: 'var(--app-panel-2)' }}>
            <input
              className="input font-mono text-[12px]"
              placeholder="/Users/you/your-project"
              value={workspacePath}
              onChange={(event) => setWorkspacePath(event.target.value)}
            />
            <Button
              variant="primary"
              disabled={busy || !workspacePath.trim()}
              onClick={() => {
                void createSession('build', workspacePath.trim());
                setWorkspacePath('');
                setShowBuild(false);
              }}
            >
              创建 Build 会话
            </Button>
          </div>
        ) : null}
        <Button className="w-full" disabled={busy} onClick={() => setShowSsh((prev) => !prev)}>
          <Server size={14} />
          远程 SSH 主机（Build）
          {showSsh ? <X size={12} className="ml-auto" /> : null}
        </Button>
        {showSsh ? (
          <div className="flex flex-col gap-2 rounded-lg p-2" style={{ background: 'var(--app-panel-2)' }}>
            {sshProfiles.length === 0 ? (
              <p className="px-1 text-[11px] muted">
                尚未配置 SSH 主机，请到「设置 → 远程 SSH 主机」添加。
              </p>
            ) : (
              <>
                <select
                  className="select"
                  value={sshProfileId}
                  onChange={(event) => {
                    const nextId = event.target.value;
                    setSshProfileId(nextId);
                    const profile = sshProfiles.find((item) => item.id === nextId);
                    setSshWorkspacePath(profile?.defaultWorkspacePath ?? '~');
                  }}
                >
                  <option value="">选择 SSH 主机…</option>
                  {sshProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}（{profile.username ? `${profile.username}@` : ''}
                      {profile.host}:{profile.port}）
                    </option>
                  ))}
                </select>
                <input
                  className="input font-mono text-[12px]"
                  placeholder="远端工作目录（如 ~/app）"
                  value={sshWorkspacePath}
                  onChange={(event) => setSshWorkspacePath(event.target.value)}
                />
                <Button
                  variant="primary"
                  disabled={busy || !sshProfileId}
                  onClick={() => {
                    if (!sshProfileId) return;
                    void createSession(
                      'build',
                      sshWorkspacePath.trim() || selectedSshProfile?.defaultWorkspacePath,
                      { kind: 'ssh', profileId: sshProfileId },
                    );
                    setShowSsh(false);
                  }}
                >
                  创建远程会话
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="px-3 py-2">
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 muted" />
          <input
            className="input pl-7"
            placeholder="搜索会话标题或对话内容…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        {query.trim() && searchHits.length > 0 ? (
          <div className="mb-2">
            <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-wide muted">
              对话正文命中 {searchHits.length} 条
            </div>
            <div className="flex flex-col gap-0.5">
              {searchHits.map((hit, index) => (
                <button
                  key={`${hit.sessionId}-${hit.timestamp}-${index}`}
                  type="button"
                  className="rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--app-panel-2)]"
                  onClick={() => void openSession(hit.sessionId)}
                  title="跳转到该会话"
                >
                  <div className="truncate text-[12px] font-medium">{hit.title || hit.sessionId}</div>
                  <div className="line-clamp-2 text-[11px] muted">{hit.snippet}</div>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {filtered.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs muted">
            {query ? '没有匹配的会话' : '还没有会话，点击上方按钮开始。'}
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.label} className="mb-2">
              <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-wide muted">
                {group.label}
              </div>
              <div className="flex flex-col gap-0.5">
                {group.items.map((session) => (
                  <SessionRow key={session.sessionId} session={session} />
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
