import { Camera, FolderOpen, Loader2, Server } from 'lucide-react';
import type { PermissionPreset } from '@nexus/protocol';
import { useAppStore } from '../store/appStore';
import { cn } from '../lib/utils';

const PRESETS: Array<{ value: PermissionPreset; label: string; tone: string }> = [
  { value: 'read-only', label: '只读', tone: 'var(--app-success)' },
  { value: 'workspace-write', label: '工作区可写', tone: 'var(--app-accent)' },
  { value: 'danger-full-access', label: '完全访问', tone: 'var(--app-danger)' },
];

export function EnvironmentBar() {
  const view = useAppStore((s) => s.view);
  const providers = useAppStore((s) => s.providers);
  const switchModel = useAppStore((s) => s.switchModel);
  const switchPermission = useAppStore((s) => s.switchPermission);
  const connected = useAppStore((s) => s.connected);
  const sseError = useAppStore((s) => s.sseError);
  const openChanges = useAppStore((s) => s.openChangesDrawer);
  const changesOpen = useAppStore((s) => s.changesDrawerOpen);

  if (!view) return null;

  const modelValue = view.providerId && view.modelId ? `${view.providerId}/${view.modelId}` : '';

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2"
      style={{ borderColor: 'var(--app-border)', background: 'var(--app-panel)' }}
    >
      {view.environment?.kind === 'ssh' ? (
        <span
          className="chip"
          style={{ color: 'var(--app-accent)' }}
          title={`远程 SSH 主机：${view.environment.profileId}`}
        >
          <Server size={12} />
          <span className="font-mono">
            SSH · {view.environment.profileId}
          </span>
          <span className="max-w-[22ch] truncate font-mono opacity-70">
            {view.workspacePath}
          </span>
        </span>
      ) : (
        <span className="chip" title={view.workspacePath}>
          <FolderOpen size={12} />
          <span className="max-w-[26ch] truncate font-mono">
            {view.workspacePath || '未绑定目录'}
          </span>
        </span>
      )}

      {view.mode === 'build' ? (
        <button
          type="button"
          className="chip"
          style={changesOpen ? { color: 'var(--app-accent)' } : undefined}
          title="查看当前工作区变更与检查点历史"
          onClick={() => openChanges()}
        >
          <Camera size={12} />
          变更与快照
          {view.checkpoints && view.checkpoints.length > 0 ? (
            <span className="rounded-full px-1.5 text-[10px]" style={{ background: 'var(--app-panel-2)' }}>
              {view.checkpoints.length}
            </span>
          ) : null}
        </button>
      ) : null}

      <select
        className="select w-auto min-w-[14rem]"
        value={modelValue}
        onChange={(event) => {
          const raw = event.target.value;
          if (!raw) return;
          const [providerId, modelId] = raw.split('/');
          if (providerId && modelId) void switchModel(providerId, modelId);
        }}
      >
        <option value="">选择模型…</option>
        {providers.map((provider) =>
          provider.models.map((model) => (
            <option key={`${provider.id}/${model.id}`} value={`${provider.id}/${model.id}`}>
              {provider.name} / {model.name ?? model.id}
            </option>
          )),
        )}
      </select>

      <div className="flex items-center gap-1 rounded-lg p-0.5" style={{ background: 'var(--app-panel-2)' }}>
        {PRESETS.map((preset) => {
          const active = view.permissionPreset === preset.value;
          return (
            <button
              key={preset.value}
              type="button"
              onClick={() => void switchPermission(preset.value)}
              className={cn('rounded-md px-2 py-1 text-[11px] transition-colors')}
              style={
                active
                  ? { background: 'var(--app-panel)', color: preset.tone, fontWeight: 600 }
                  : { color: 'var(--app-muted)' }
              }
              title={`切换权限预设：${preset.label}`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      <div className="flex-1" />

      {connected ? (
        <span className="chip" style={{ color: 'var(--app-success)' }}>
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--app-success)' }} />
          事件流已连接
        </span>
      ) : (
        <span className="chip" style={{ color: 'var(--app-warn)' }}>
          {sseError ? (
            <>
              <Loader2 size={11} className="spin" />
              重连中
            </>
          ) : (
            '事件流未连接'
          )}
        </span>
      )}
    </div>
  );
}
